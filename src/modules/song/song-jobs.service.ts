import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { SongCatalogService } from './song-catalog.service';
import { SongProcessorService } from './song-processor.service';
import { SongStreamService } from './song-stream.service';
import { Song, toSongDto } from './dto/play-response.dto';
import { normalizeString } from '../../shared/utils/string.utils';
import { DOWNLOAD_FAILED_GENERAL } from './song-job.constants';

export interface ProcessJobData {
  youtubeId: string;
  songId?: string;
  trackName: string;
  artistName: string;
  youtubeTitle: string;
  image?: string | null;
  externalId?: string;
  trackKey?: string;
  albumName?: string;
  sourceDuration?: number;
  matchSource?: 'ytm_hint' | 'ytm_search' | 'data_api' | 'user_correction';
  normalizedTrackName: string;
  normalizedArtistName: string;
  /**
   * Set for user-correction replace jobs: the processor downloads `youtubeId`
   * and swaps it into the EXISTING row with this id (keeping playlists and
   * history), instead of creating a new row. Carried on the job data
   * unchanged.
   */
  replaceSongId?: string;
}

@Injectable()
export class SongJobsService {
  private readonly logger = new Logger(SongJobsService.name);

  constructor(
    private readonly songProcessorService: SongProcessorService,
    private readonly songCatalogService: SongCatalogService,
    private readonly songStreamService: SongStreamService,
  ) { }

  /**
   * Queue a download, merging with an already-queued job for the same video.
   * The processor runs directly in this process: one download at a time, the
   * job timeout counted from when the job starts. Throws 400 when the video
   * previously failed: status polling never retries, while play paths clear
   * the failure first.
   */
  async createProcessJob(data: ProcessJobData) {
    const existing = this.songProcessorService.getQueueStatus(data.youtubeId);
    if (existing.status === 'failed') {
      throw new HttpException(
        `This video previously failed processing: ${data.youtubeId}`,
        HttpStatus.BAD_REQUEST,
      );
    }
    if (existing.status === 'active' || existing.status === 'waiting') {
      return { youtubeId: data.youtubeId };
    }

    await this.songProcessorService.handle(data);
    return { youtubeId: data.youtubeId };
  }

  /**
   * Clears a previous failure so a new play request or playlist load can
   * retry. Only touches failed jobs: a healthy queued entry is left alone so
   * replays and reloads never re-queue it. Never called from job-status
   * polling.
   */
  clearFailure(youtubeId: string): void {
    this.songProcessorService.clearFailure(youtubeId);
  }

  /**
   * Ids whose download proved to be the wrong audio. The resolver excludes
   * these so a retry picks a different video instead of the same mismatch.
   */
  getMismatchedIds(): Set<string> {
    return this.songProcessorService.getMismatchedIds();
  }

  /**
   * True when the id is currently downloading (active or waiting). Read-only:
   * it never changes job state. Used by the admin delete guard so a file
   * being written is never removed.
   */
  isDownloading(youtubeId: string): boolean {
    const status = this.songProcessorService.getQueueStatus(youtubeId).status;
    return status === 'active' || status === 'waiting';
  }

  /**
   * Checks if there is a cached waiting job for the given track and artist names.
   * Allows reusing previously resolved YouTube metadata to save API search quota.
   */
  getBusyJobByNames(track: string, artist: string): ProcessJobData | null {
    const targetKey = this.getJobKey(track, artist);
    for (const data of this.songProcessorService.getWaitingJobsData()) {
      const jobKey = this.getJobKey(
        data.normalizedTrackName,
        data.normalizedArtistName,
      );
      if (jobKey === targetKey) {
        return data;
      }
    }
    return null;
  }

  /**
   * Returns the current status of a job.
   * Queued and failed jobs are served from in-memory state with no DB queries.
   * DB is only queried for ids the queue no longer tracks.
   * `apiBaseUrl` is the per-request API base used for local-mode stream URLs;
   * it is ignored in r2 mode.
   */
  async getJobStatus(youtubeId: string, apiBaseUrl?: string) {
    // ── 1. Check the live queue state (instant, memory-only) ────────────────
    const queued = this.songProcessorService.getQueueStatus(youtubeId);
    if (queued.status === 'waiting') {
      return {
        status: 'busy',
        retryAfter: queued.retryAfter,
        song: null,
      };
    }
    if (queued.status === 'active') {
      return { status: 'active', song: null };
    }
    if (queued.status === 'failed') {
      return {
        status: 'failed',
        song: null,
        message: queued.message,
      };
    }

    // ── 2. Not in memory: job was completed (queue entry removed) or this is
    //       an unknown ID. A DB row alone never means ready: the storage file
    //       must exist, otherwise a new download is started. ──
    const song = await this.songCatalogService.findByYoutubeId(youtubeId);
    if (song?.r2Key) {
      let exists: boolean;
      try {
        exists = await this.songStreamService.songFileExists(song.r2Key);
      } catch (err) {
        this.logger.error(
          `Storage check failed for youtubeId=${youtubeId}`,
          err instanceof Error ? err.message : err,
        );
        throw new HttpException(
          'Storage is temporarily unavailable. Please try again later.',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      if (exists) {
        return { status: 'completed', song: toSongDto(song, apiBaseUrl) };
      }
      // The row exists but the file is gone: start a new download instead
      // of returning a broken URL. Polling never clears failures: if this
      // video previously failed, createProcessJob throws and we stay failed.
      this.logger.log(
        `Storage file missing for youtubeId=${youtubeId}; starting a new download.`,
      );
      try {
        await this.createProcessJob(this.rebuildJobData(song));
      } catch (error) {
        if (error instanceof HttpException) {
          return {
            status: 'failed',
            song: null,
            message: this.getFailureMessage(youtubeId),
          };
        }
        throw error;
      }
      return { status: 'active', song: null };
    }

    return { status: 'not_found', song: null };
  }

  /** Rebuild job data from a stored song row for re-downloads. */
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
   * Queue a user-correction replace job: download `newYoutubeId` and swap it
   * into the existing row. Clears any previous failure for the new id (the
   * user explicitly retried it). Returns the existing job id when the same
   * replace is already queued instead of re-queueing it.
   * Rejects with 409 when a DIFFERENT operation (a normal download or a
   * replace for another song) already holds the id: sharing that job would
   * report success without ever applying this correction.
   */
  async createReplaceJob(song: Song, newYoutubeId: string) {
    const inFlight =
      this.songProcessorService.getQueuedJobData(newYoutubeId);
    if (inFlight && (inFlight.replaceSongId ?? null) !== song.id) {
      throw new HttpException(
        { message: 'This video is already being downloaded by another job.' },
        HttpStatus.CONFLICT,
      );
    }
    const data: ProcessJobData = {
      ...this.rebuildJobData(song),
      youtubeId: newYoutubeId,
      youtubeTitle: song.trackName,
      matchSource: 'user_correction',
      replaceSongId: song.id,
    };
    this.clearFailure(newYoutubeId);
    return this.createProcessJob(data);
  }

  private getFailureMessage(youtubeId: string): string {
    const queued = this.songProcessorService.getQueueStatus(youtubeId);
    return queued.status === 'failed' && queued.message
      ? queued.message
      : DOWNLOAD_FAILED_GENERAL;
  }

  private getJobKey(track: string, artist: string) {
    return `${track}::${artist}`;
  }
}
