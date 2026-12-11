import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { PlaySongDto } from './dto/song.dto';
import { PlayResponseDto, ResolvedPlayableSong, Song, toSongDto } from './dto/play-response.dto';
import { SongCatalogService } from './song-catalog.service';
import { ProcessJobData, SongJobsService } from './song-jobs.service';
import { WorkerCallbackDto } from './dto/song.dto';
import { SongStreamService } from './song-stream.service';
import { YoutubeResolverService } from '../youtube/youtube-resolver.service';
import { normalizeString } from '../../shared/utils/string.utils';
import { ArtistService } from './artist.service';
import { LyricsService } from './lyrics.service';
import { splitArtists } from '../../shared/utils/artist.utils';
import { extractYoutubeId } from '../../shared/utils/youtube-url.util';

@Injectable()
export class SongsService {
  private readonly logger = new Logger(SongsService.name);

  constructor(
    private readonly songCatalogService: SongCatalogService,
    private readonly songJobsService: SongJobsService,
    private readonly songStreamService: SongStreamService,
    private readonly youtubeResolverService: YoutubeResolverService,
    private readonly artistService: ArtistService,
    private readonly lyricsService: LyricsService,
  ) { }


  async streamAudio(id: string): Promise<{ url: string }> {
    const { streamUrl } = await this.songStreamService.getStreamUrlBySongId(id);
    return { url: streamUrl };
  }

  /**
   * Resolve a play request. `apiBaseUrl` is the per-request API base used for
   * local-mode stream URLs; it is ignored in r2 mode.
   */
  async play(dto: PlaySongDto, apiBaseUrl?: string): Promise<PlayResponseDto> {
    const resolved = await this.resolvePlayableSong(dto);

    // ── CASE 1: Direct by songId ─────────────────────────────────────────────
    if (resolved.type === 'songId') {
      const song = await this.songCatalogService.findById(resolved.songId);
      if (!song) {
        throw new HttpException('Song not found', HttpStatus.NOT_FOUND);
      }
      return this.toReadyOrReDownload(song, apiBaseUrl);
    }

    // ── CASE 2: Found in DB ──────────────────────────────────────────────────
    if (resolved.type === 'existing') {
      const song = resolved.song;
      return this.toReadyOrReDownload(song, apiBaseUrl);
    }

    // ── CASE 3: Newly resolved from YouTube ─────────────────────────────────
    if (resolved.type === 'resolved') {
      // A new play request always retries: clear any old failure first.
      this.songJobsService.clearFailure(resolved.data.youtubeId);
      const job = await this.songJobsService.createProcessJob(resolved.data);
      return { type: 'job', jobId: job.youtubeId };
    }

    throw new Error('Invalid play state');
  }

  async getJobStatus(jobId: string, apiBaseUrl?: string) {
    return this.songJobsService.getJobStatus(jobId, apiBaseUrl);
  }

  handleWorkerCallback(dto: WorkerCallbackDto): void {
    this.songJobsService.handleWorkerCallback(dto);
  }

  /**
   * User correction: "this is the wrong song, use this YouTube link". The
   * SAME row keeps its id (playlists/history intact); the worker downloads
   * the new video and swaps youtube_id/r2_key/duration/match_source on it.
   */
  async correctSong(
    songId: string,
    url: string,
  ): Promise<
    { changed: false } | { changed: true; type: 'job'; jobId: string }
  > {
    const youtubeId = extractYoutubeId(url);
    if (!youtubeId) {
      throw new HttpException(
        "That doesn't look like a YouTube link.",
        HttpStatus.BAD_REQUEST,
      );
    }

    const song = await this.songCatalogService.findById(songId);
    if (!song) {
      throw new HttpException('Song not found', HttpStatus.NOT_FOUND);
    }

    if (song.youtubeId === youtubeId) {
      return { changed: false };
    }

    const other = await this.songCatalogService.findByYoutubeId(youtubeId);
    if (other) {
      throw new HttpException(
        {
          message: 'Another song already uses this video.',
          existingSongId: other.id,
        },
        HttpStatus.CONFLICT,
      );
    }

    const job = await this.songJobsService.createReplaceJob(song, youtubeId);
    await this.lyricsService.deleteForSong(songId);
    return { changed: true, type: 'job', jobId: job.youtubeId };
  }

  // ─── Private helpers ─────────────────────────────────────────────────────

  /**
   * A database row alone never means ready: the storage file must exist
   * (~/songs file in local mode, R2 object otherwise), otherwise a new
   * download is started and a job is returned. A storage check failure
   * becomes a 503 and starts no download.
   */
  private async toReadyOrReDownload(
    song: Song,
    apiBaseUrl?: string,
  ): Promise<PlayResponseDto> {
    let exists: boolean;
    try {
      exists = await this.songStreamService.songFileExists(song.r2Key);
    } catch (err) {
      this.logger.error(
        `Storage check failed for youtubeId=${song.youtubeId}`,
        err instanceof Error ? err.message : err,
      );
      throw new HttpException(
        'Storage is temporarily unavailable. Please try again later.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    if (exists) {
      return { type: 'ready', song: toSongDto(song, apiBaseUrl) };
    }

    this.logger.log(
      `Storage file missing for youtubeId=${song.youtubeId}; starting a new download.`,
    );
    // A new play request always retries: clear any old failure first.
    this.songJobsService.clearFailure(song.youtubeId);
    const job = await this.songJobsService.createProcessJob(
      this.rebuildJobData(song),
    );
    return { type: 'job', jobId: job.youtubeId };
  }

  /** Rebuild worker job data from a stored song row for re-downloads. */
  private rebuildJobData(song: Song): ProcessJobData {
    const artistName = (song.artists ?? []).map((a) => a.name).join(', ');
    return {
      youtubeId: song.youtubeId,
      trackName: song.trackName,
      artistName,
      normalizedTrackName: song.normalizedTrackName,
      normalizedArtistName: normalizeString(artistName),
      youtubeTitle: song.youtubeTitle ?? song.trackName,
      image: song.image ?? null,
      externalId: song.externalId ?? undefined,
      trackKey: song.trackKey ?? undefined,
      albumName: song.albumName ?? undefined,
    };
  }

  /**
   * Synchronizes metadata (IDs, images, names, artists) for an existing song record.
   * Trust is given to externalId sources for updating names and artist relations.
   */
  private async syncSongMetadata(
    existing: Song,
    dto: PlaySongDto,
    normalizedTrackName: string,
  ): Promise<Song> {
    const updateData: Partial<Song> = {};

    // 1. Sync IDs if missing in DB but present in DTO
    if (!existing.externalId && dto.externalId) {
      updateData.externalId = dto.externalId;
    }
    if (!existing.trackKey && dto.trackKey) {
      updateData.trackKey = dto.trackKey;
    }

    // 2. Sync Image if missing or mismatch
    if (dto.image && existing.image !== dto.image) {
      updateData.image = dto.image;
    }

    // 3. Sync Track Name if external source (e.g. Spotify) provides it
    let identityChanged = false;
    if (
      dto.externalId &&
      dto.trackName &&
      existing.trackName !== dto.trackName
    ) {
      updateData.trackName = dto.trackName;
      updateData.normalizedTrackName = normalizedTrackName;
      identityChanged = true;
    }

    if (Object.keys(updateData).length > 0) {
      const updated = await this.songCatalogService.updateSong(
        existing.id,
        updateData,
      );
      Object.assign(existing, updated);
    }

    // 4. Sync Artists if external source is trusted
    if (dto.externalId && dto.artistName) {
      const currentNames = existing.artists?.map((a) => a.name) || [];
      const incomingNames = splitArtists(dto.artistName);

      const hasArtistMismatch =
        currentNames.length !== incomingNames.length ||
        currentNames.some((name, i) => name !== incomingNames[i]);

      if (hasArtistMismatch) {
        await this.artistService.syncSongArtists(existing.id, dto.artistName);
        identityChanged = true;
        const refreshed = await this.songCatalogService.findById(existing.id);
        if (refreshed) {
          Object.assign(existing, refreshed);
        }
      }
    }

    // A renamed or re-attributed song must re-fetch its lyrics.
    if (identityChanged) {
      await this.lyricsService.deleteForSong(existing.id);
    }

    return existing;
  }

  private async resolvePlayableSong(
    dto: PlaySongDto,
  ): Promise<ResolvedPlayableSong> {
    // Path A: direct songId lookup
    if (dto.songId) {
      return { type: 'songId', songId: dto.songId };
    }

    const normalizedTrackName = normalizeString(dto.trackName!);
    const normalizedArtistName = normalizeString(dto.artistName!);
    const incomingNames = splitArtists(dto.artistName!);
    const normalizedPrimaryArtistName = normalizeString(incomingNames[0]);

    // Path A2: youtubeId hint — direct lookup unless the id previously
    // downloaded the wrong audio (then the hint is ignored below). A hit
    // returns the stored row as is; hint metadata is never synced into it.
    if (
      dto.youtubeId &&
      !this.songJobsService.getMismatchedIds().has(dto.youtubeId)
    ) {
      const existingByYoutubeId = await this.songCatalogService.findByYoutubeId(
        dto.youtubeId,
      );
      if (existingByYoutubeId) {
        return { type: 'existing', song: existingByYoutubeId };
      }
    }

    // Path B: external ID dedup lookup
    const existingByExternalId =
      await this.songCatalogService.findByExternalOrTrackKey(
        dto.externalId,
        dto.trackKey,
      );

    if (existingByExternalId) {
      await this.syncSongMetadata(existingByExternalId, dto, normalizedTrackName);
      return { type: 'existing', song: existingByExternalId };
    }


    // Path C: normalized dedup lookup (skipped when either key is empty —
    // an empty key would match unrelated rows).
    if (normalizedTrackName && normalizedPrimaryArtistName) {
      const existing =
        await this.songCatalogService.findByNormalizedTrackArtist(
          normalizedTrackName,
          normalizedPrimaryArtistName,
        );

      if (existing) {
        await this.syncSongMetadata(existing, dto, normalizedTrackName);
        return { type: 'existing', song: existing };
      }
    }

    // 🛡️ Shield: Check if we have the resolved YouTube metadata cached in a busy job (saves 100 quota units)
    const cachedBusyJob = this.songJobsService.getBusyJobByNames(
      normalizedTrackName,
      normalizedPrimaryArtistName,
    );
    if (cachedBusyJob) {
      return {
        type: 'resolved',
        data: cachedBusyJob,
      };
    }

    // Path D: resolve via YouTube, then insert stub record
    const saneDuration = toSaneDuration(dto.duration);
    const mismatchedIds = this.songJobsService.getMismatchedIds();

    // A usable youtubeId hint skips the resolver entirely.
    if (dto.youtubeId && !mismatchedIds.has(dto.youtubeId)) {
      return {
        type: 'resolved',
        data: {
          youtubeId: dto.youtubeId,
          trackName: dto.trackName!,
          artistName: dto.artistName!,
          normalizedTrackName,
          normalizedArtistName,
          youtubeTitle: dto.trackName!,
          image: dto.image ?? null,
          externalId: dto.externalId,
          trackKey: dto.trackKey,
          albumName: dto.albumName ?? undefined,
          sourceDuration: saneDuration,
          matchSource: 'ytm_hint',
        },
      };
    }

    const ytSong = await this.youtubeResolverService.resolveFromTrackAndArtist(
      dto.trackName!,
      dto.artistName!,
      {
        expectedDurationSec: saneDuration,
        albumName: dto.albumName,
        excludeYoutubeIds: mismatchedIds,
      },
    );

    // Dedup by youtubeId before inserting
    const existingByYtId = await this.songCatalogService.findByYoutubeId(
      ytSong.youtubeId,
    );
    if (existingByYtId) {
      await this.syncSongMetadata(existingByYtId, dto, normalizedTrackName);
      return { type: 'existing', song: existingByYtId };
    }

    return {
      type: 'resolved',
      data: {
        youtubeId: ytSong.youtubeId,
        trackName: dto.trackName!,
        artistName: dto.artistName!,
        normalizedTrackName,
        normalizedArtistName,
        youtubeTitle: ytSong.youtubeTitle,
        image: dto.image ?? null,
        externalId: dto.externalId,
        trackKey: dto.trackKey,
        albumName: dto.albumName ?? ytSong.albumName ?? undefined,
        sourceDuration: saneDuration ?? toWholeSeconds(ytSong.duration),
        matchSource: ytSong.matchSource,
      },
    };
  }
}

/**
 * The app currently sends bad durations; only a plausible song length is
 * trusted as the expected duration for matching and safety checks.
 * Always whole seconds: the value is the in-memory expected length carried
 * on the job for the post-download duration check.
 */
function toSaneDuration(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 30 &&
    value <= 1200
    ? Math.round(value)
    : undefined;
}

/** Whole seconds or undefined; guards non-YTM/truncated duration sources. */
function toWholeSeconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value)
    : undefined;
}
