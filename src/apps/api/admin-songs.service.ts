import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { asc, inArray, max } from 'drizzle-orm';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { lstatSync, readdirSync } from 'fs';
import { join } from 'path';
import { DRIZZLE_PROVIDER } from '../../infrastructure/database/database.module';
import * as schema from '../../infrastructure/database/schema';
import { R2Service } from '../../infrastructure/r2/r2.service';
import {
  assertMusicDirCurrent,
  buildLocalR2Key,
  closeValidatedMusicDir,
  isMusicDirCurrent,
  isValidYoutubeId,
  openValidatedMusicDir,
  parseLocalR2Key,
  unlinkInMusicDir,
  UnsafeMusicDirError,
  type ValidatedMusicDir,
} from '../../infrastructure/storage/local-storage';
import { SongJobsService } from '../../modules/song/song-jobs.service';

const SONGS_PREFIX = 'songs/';
const DB_BATCH_SIZE = 500;

const STORAGE_UNAVAILABLE_MESSAGE =
  'Storage is temporarily unavailable. Please try again later.';
const DB_UNAVAILABLE_MESSAGE =
  'Database is temporarily unavailable. Please try again later.';
const DOWNLOADING_MESSAGE = 'This song is downloading. Try again shortly.';

export interface AdminSongEntry {
  youtubeId: string;
  songId: string | null;
  title: string | null;
  artists: string[];
  image: string | null;
  sizeBytes: number;
  lastPlayedAt: string | null;
}

export interface AdminSongsList {
  mode: 'local' | 'r2';
  totalCount: number;
  totalBytes: number;
  songs: AdminSongEntry[];
}

interface StoredFile {
  youtubeId: string;
  key: string;
  sizeBytes: number;
}

/**
 * Admin storage inventory: which song files use disk/R2 space, and deletion
 * to free it. Lists the current storage mode only (same mode check as
 * SongStreamService), enriches with song rows and last-played timestamps, and
 * deletes files without touching any database row so the next play
 * re-downloads through the existing flow.
 */
@Injectable()
export class AdminSongsService {
  private readonly logger = new Logger(AdminSongsService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly r2Service: R2Service,
    private readonly songJobsService: SongJobsService,
    @Inject(DRIZZLE_PROVIDER)
    private readonly db: NeonHttpDatabase<typeof schema>,
  ) {}

  private isLocalMode(): boolean {
    return this.configService.get<string>('STORAGE_MODE') === 'local';
  }

  async listSongs(): Promise<AdminSongsList> {
    const mode: 'local' | 'r2' = this.isLocalMode() ? 'local' : 'r2';

    let files: StoredFile[];
    try {
      files = mode === 'local' ? this.listLocalFiles() : await this.listR2Files();
    } catch (err) {
      this.logger.error(
        `Admin songs storage listing failed: ${errorMessage(err)}`,
      );
      throw new HttpException(
        STORAGE_UNAVAILABLE_MESSAGE,
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    if (files.length === 0) {
      return { mode, totalCount: 0, totalBytes: 0, songs: [] };
    }

    let songsByKey: Map<string, any>;
    let lastPlayedBySongId: Map<string, unknown>;
    try {
      songsByKey = await this.fetchSongsByKeys(files.map((f) => f.key));
      const songIds = [...songsByKey.values()].map((row) => row.id as string);
      lastPlayedBySongId =
        songIds.length === 0
          ? new Map()
          : await this.fetchLastPlayed(songIds);
    } catch (err) {
      this.logger.error(
        `Admin songs database lookup failed: ${errorMessage(err)}`,
      );
      throw new HttpException(
        DB_UNAVAILABLE_MESSAGE,
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const songs: AdminSongEntry[] = files.map((file) => {
      const row = songsByKey.get(file.key);
      if (!row) {
        return {
          youtubeId: file.youtubeId,
          songId: null,
          title: null,
          artists: [],
          image: null,
          sizeBytes: file.sizeBytes,
          lastPlayedAt: null,
        };
      }
      const artists = Array.isArray(row.artists)
        ? row.artists.map((sa: any) => sa?.artist?.name).filter((n: any) => typeof n === 'string')
        : [];
      return {
        youtubeId: file.youtubeId,
        songId: row.id ?? null,
        title: row.trackName ?? null,
        artists,
        image: row.image ?? null,
        sizeBytes: file.sizeBytes,
        lastPlayedAt: toIsoUtc(lastPlayedBySongId.get(row.id)),
      };
    });

    songs.sort(
      (a, b) =>
        b.sizeBytes - a.sizeBytes ||
        (a.youtubeId < b.youtubeId ? -1 : a.youtubeId > b.youtubeId ? 1 : 0),
    );

    const totalBytes = songs.reduce((sum, s) => sum + s.sizeBytes, 0);
    return { mode, totalCount: songs.length, totalBytes, songs };
  }

  async deleteSong(
    youtubeId: string,
  ): Promise<{ deleted: true; youtubeId: string }> {
    if (!isValidYoutubeId(youtubeId)) {
      throw new BadRequestException('Invalid song id.');
    }
    const key = buildLocalR2Key(youtubeId);
    if (!key) {
      throw new BadRequestException('Invalid song id.');
    }

    if (this.songJobsService.isDownloading(youtubeId)) {
      throw new ConflictException(DOWNLOADING_MESSAGE);
    }

    const local = this.isLocalMode();
    try {
      if (local) {
        this.deleteLocalFile(youtubeId);
      } else {
        await this.r2Service.deleteFile(key);
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.error(
        `Admin songs delete failed: ${errorMessage(err)}`,
      );
      throw new HttpException(
        STORAGE_UNAVAILABLE_MESSAGE,
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    return { deleted: true, youtubeId };
  }

  private async listR2Files(): Promise<StoredFile[]> {
    const entries = await this.r2Service.listKeysWithSizes(SONGS_PREFIX);
    const files: StoredFile[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const youtubeId = parseLocalR2Key(entry.key);
      if (!youtubeId) continue;
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      files.push({ youtubeId, key: entry.key, sizeBytes: entry.size });
    }
    return files;
  }

  private listLocalFiles(): StoredFile[] {
    const handle: ValidatedMusicDir = openValidatedMusicDir();
    try {
      assertMusicDirCurrent(handle);
      let names: string[];
      try {
        names = readdirSync(handle.dir);
      } catch (err) {
        throw err;
      }
      const files: StoredFile[] = [];
      for (const name of names) {
        const key = `${SONGS_PREFIX}${name}`;
        const youtubeId = parseLocalR2Key(key);
        if (!youtubeId) continue;
        let stats: ReturnType<typeof lstatSync>;
        try {
          stats = lstatSync(join(handle.dir, name));
        } catch {
          continue;
        }
        if (!stats.isFile() || stats.isSymbolicLink()) continue;
        if (!isMusicDirCurrent(handle)) {
          throw new UnsafeMusicDirError(
            `Local music folder at ${handle.dir} changed during listing.`,
          );
        }
        files.push({ youtubeId, key, sizeBytes: stats.size });
      }
      assertMusicDirCurrent(handle);
      return files;
    } finally {
      closeValidatedMusicDir(handle);
    }
  }

  private async fetchSongsByKeys(keys: string[]): Promise<Map<string, any>> {
    const byKey = new Map<string, any>();
    for (const batch of chunk(keys, DB_BATCH_SIZE)) {
      const rows = await this.db.query.songs.findMany({
        where: inArray(schema.songs.r2Key, batch),
        with: {
          artists: {
            with: { artist: true },
            orderBy: [asc(schema.songArtists.position)],
          },
        },
      });
      for (const row of rows) byKey.set(row.r2Key, row);
    }
    return byKey;
  }

  private async fetchLastPlayed(
    songIds: string[],
  ): Promise<Map<string, unknown>> {
    const bySongId = new Map<string, unknown>();
    for (const batch of chunk(songIds, DB_BATCH_SIZE)) {
      const rows = await this.db
        .select({
          songId: schema.listeningEvents.songId,
          lastPlayed: max(schema.listeningEvents.playedAt),
        })
        .from(schema.listeningEvents)
        .where(inArray(schema.listeningEvents.songId, batch))
        .groupBy(schema.listeningEvents.songId);
      for (const row of rows) {
        if (row.lastPlayed != null) bySongId.set(row.songId, row.lastPlayed);
      }
    }
    return bySongId;
  }

  private deleteLocalFile(youtubeId: string): void {
    const leaf = `${youtubeId}.m4a`;
    const handle: ValidatedMusicDir = openValidatedMusicDir();
    try {
      let stats: ReturnType<typeof lstatSync>;
      try {
        stats = lstatSync(join(handle.dir, leaf));
      } catch (err: any) {
        if (err?.code === 'ENOENT') return;
        throw err;
      }
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new Error(`Refusing to delete non-regular file: ${leaf}`);
      }
      try {
        unlinkInMusicDir(handle, leaf);
      } catch (err: any) {
        if (err?.code === 'ENOENT') return;
        throw err;
      }
    } finally {
      closeValidatedMusicDir(handle);
    }
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return 'unknown error';
}

/**
 * ISO 8601 UTC string for a drizzle-read played_at value, or null. Date
 * values use toISOString directly (as the listening history does), so the
 * server's local timezone can't shift them. Zone-less strings are interpreted
 * as UTC for the same reason.
 */
function toIsoUtc(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(trimmed);
    const normalized = hasZone
      ? trimmed
      : `${trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T')}Z`;
    const date = new Date(normalized);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString();
  }
  return null;
}
