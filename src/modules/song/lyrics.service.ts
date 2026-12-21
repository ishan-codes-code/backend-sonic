import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { eq, InferInsertModel, InferSelectModel } from 'drizzle-orm';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { DRIZZLE_PROVIDER } from '../../infrastructure/database/database.module';
import * as schema from '../../infrastructure/database/schema';
import { SongCatalogService } from './song-catalog.service';
import { Song } from './dto/play-response.dto';
import { LyricsResponseDto } from './dto/lyrics.dto';
import { derivePlainText, parseLrc } from './lrc-parser';
import {
  LrclibClientService,
  LrclibTransientError,
} from './lrclib-client.service';
import {
  matchLyrics,
  LyricsMatchInput,
  LyricsMatchResult,
} from './lyrics-matcher';

type LyricsRow = InferSelectModel<typeof schema.lyrics>;
type LyricsInsert = InferInsertModel<typeof schema.lyrics>;

const NONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Stamp of the exact matcher inputs a cached row was fetched for. */
export function buildMatchKey(input: {
  title: string;
  artist: string;
  album?: string | null;
  durationSec: number;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.title,
        input.artist,
        input.album ?? '',
        input.durationSec,
      ]),
    )
    .digest('hex');
}

@Injectable()
export class LyricsService {
  private readonly logger = new Logger(LyricsService.name);
  private readonly inflight = new Map<string, Promise<LyricsResponseDto>>();

  constructor(
    @Inject(DRIZZLE_PROVIDER)
    private readonly db: NeonHttpDatabase<typeof schema>,
    private readonly songCatalogService: SongCatalogService,
    private readonly lrclibClient: LrclibClientService,
  ) {}

  async getLyrics(songId: string): Promise<LyricsResponseDto> {
    const song = await this.songCatalogService.findById(songId);
    if (!song) {
      throw new NotFoundException('Song not found');
    }

    const input: LyricsMatchInput & { durationSec: number } = {
      title: song.trackName,
      artist: (song.artists ?? []).map((a) => a.name).join(', '),
      album: song.albumName ?? undefined,
      durationSec: song.duration,
    };
    const matchKey = buildMatchKey(input);

    const cached = await this.findRow(songId);
    if (
      cached &&
      cached.matchKey === matchKey &&
      this.isUsable(cached, new Date())
    ) {
      return toResponse(cached);
    }

    const inflightKey = `${songId}:${matchKey}`;
    const pending = this.inflight.get(inflightKey);
    if (pending) return pending;

    const tracked = this.fetchAndStore(song, input, matchKey).finally(() => {
      if (this.inflight.get(inflightKey) === tracked) {
        this.inflight.delete(inflightKey);
      }
    });
    this.inflight.set(inflightKey, tracked);
    return tracked;
  }

  private isUsable(row: LyricsRow, now: Date): boolean {
    if (row.status !== 'none') return true;
    return row.expiresAt !== null && row.expiresAt.getTime() > now.getTime();
  }

  private async findRow(songId: string): Promise<LyricsRow | null> {
    const row = await this.db.query.lyrics.findFirst({
      where: eq(schema.lyrics.songId, songId),
    });
    return row ?? null;
  }

  private async fetchAndStore(
    song: Song,
    input: LyricsMatchInput,
    matchKey: string,
  ): Promise<LyricsResponseDto> {
    let result: LyricsMatchResult;
    try {
      result = await matchLyrics(this.lrclibClient, input);
    } catch (error) {
      if (error instanceof LrclibTransientError) {
        this.logger.warn(
          `LRCLIB fetch failed for songId=${song.id}: ${error.message}`,
        );
        throw new ServiceUnavailableException(
          'Lyrics are temporarily unavailable. Please try again later.',
        );
      }
      throw error;
    }

    const row = toInsertModel(song, matchKey, result, new Date());
    await this.db.insert(schema.lyrics).values(row).onConflictDoUpdate({
      target: schema.lyrics.songId,
      set: row,
    });
    return toResponse(row);
  }
}

function toInsertModel(
  song: Song,
  matchKey: string,
  result: LyricsMatchResult,
  now: Date,
): LyricsInsert {
  const songId = song.id;
  const track = result.track;
  if (result.status === 'none' || !track) {
    return {
      songId,
      status: 'none',
      syncedLines: null,
      plain: null,
      matchKey,
      source: null,
      lrclibId: null,
      fetchedAt: now,
      expiresAt: new Date(now.getTime() + NONE_TTL_MS),
    };
  }

  if (track.instrumental) {
    return {
      songId,
      status: 'instrumental',
      syncedLines: null,
      plain: null,
      matchKey,
      source: 'lrclib',
      lrclibId: track.id,
      fetchedAt: now,
      expiresAt: null,
    };
  }

  const syncedLines = track.syncedLyrics ? parseLrc(track.syncedLyrics) : [];
  const plainFromSource = track.plainLyrics?.trim() ? track.plainLyrics : null;
  const plain =
    plainFromSource ??
    (syncedLines.length > 0 ? derivePlainText(syncedLines) : null);

  if (syncedLines.length > 0) {
    return {
      songId,
      status: 'synced',
      syncedLines,
      plain,
      matchKey,
      source: 'lrclib',
      lrclibId: track.id,
      fetchedAt: now,
      expiresAt: null,
    };
  }

  if (plainFromSource) {
    return {
      songId,
      status: 'plain',
      syncedLines: null,
      plain: plainFromSource,
      matchKey,
      source: 'lrclib',
      lrclibId: track.id,
      fetchedAt: now,
      expiresAt: null,
    };
  }

  return {
    songId,
    status: 'none',
    syncedLines: null,
    plain: null,
    matchKey,
    source: 'lrclib',
    lrclibId: track.id,
    fetchedAt: now,
    expiresAt: new Date(now.getTime() + NONE_TTL_MS),
  };
}

function toResponse(row: LyricsRow | LyricsInsert): LyricsResponseDto {
  return {
    status: row.status,
    synced: row.syncedLines ?? null,
    plain: row.plain ?? null,
    source: row.source === 'lrclib' ? 'lrclib' : null,
  };
}
