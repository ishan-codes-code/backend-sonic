import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { lastValueFrom } from 'rxjs';
import { SongCatalogService } from '../../../modules/song/song-catalog.service';
import { SongFilesService } from '../../../modules/song/song-files.service';
import { SongStreamService } from '../../../modules/song/song-stream.service';
import { ProcessJobData } from '../../../modules/song/song-jobs.service';
import { ArtistService } from '../../../modules/song/artist.service';
import { splitArtists } from '../../../shared/utils/artist.utils';
import {
  DOWNLOAD_FAILED_GENERAL,
  DOWNLOAD_FAILED_TIMEOUT,
  ESTIMATE_ACTIVE_JOB_MS,
  ESTIMATE_WAITING_JOB_MS,
  JOB_TIMEOUT_MS,
  classifyDownloadError,
} from '../../../modules/song/song-job.constants';

export interface QueueItem {
  data: ProcessJobData;
  status: 'active' | 'waiting';
  startedAt?: number;
}

/**
 * True when the error is a unique violation, whether raised directly by the
 * driver or wrapped (drizzle-orm raises DrizzleQueryError with the driver
 * error in `cause`, so checking only the outer message misses it). Walks
 * the cause chain for code 23505 or the Postgres duplicate-key message.
 * Never throws; anything else is not a unique violation.
 */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const record = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (record.code === '23505') return true;
    if (
      typeof record.message === 'string' &&
      record.message.includes('duplicate key value')
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

@Injectable()
export class SongProcessorService {
  private readonly logger = new Logger(SongProcessorService.name);
  private readonly queue: QueueItem[] = [];
  private readonly failedJobs = new Set<string>();
  private readonly failedMessages = new Map<string, string>();
  private readonly JOB_TIMEOUT_MS = JOB_TIMEOUT_MS;

  constructor(
    private readonly songFilesService: SongFilesService,
    private readonly songCatalogService: SongCatalogService,
    private readonly songStreamService: SongStreamService,
    private readonly artistService: ArtistService,
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) { }

  getRetryAfterForJob(youtubeId: string): number {
    const index = this.queue.findIndex((item) => item.data.youtubeId === youtubeId);
    if (index === -1) return 15;

    const activeItem = this.queue.find((item) => item.status === 'active');
    let remainingActiveMs = ESTIMATE_ACTIVE_JOB_MS;
    if (activeItem && activeItem.startedAt) {
      remainingActiveMs = Math.max(
        0,
        ESTIMATE_ACTIVE_JOB_MS - (Date.now() - activeItem.startedAt),
      );
    }

    // Positions index: active is index 0. If this job is at index > 0, there are (index - 1) waiting jobs in front of it.
    const waitingInFront = Math.max(0, index - 1);
    const queuedJobsTimeMs = waitingInFront * ESTIMATE_WAITING_JOB_MS;
    const totalRemainingSec = Math.ceil(
      (remainingActiveMs + queuedJobsTimeMs) / 1000,
    );
    return Math.max(5, Math.min(600, totalRemainingSec));
  }

  /** Clears a previous failure (and its message) so a new POST /process can retry. */
  clearFailure(youtubeId: string): void {
    this.failedJobs.delete(youtubeId);
    this.failedMessages.delete(youtubeId);
  }

  async handle(data: ProcessJobData): Promise<{ status: 'active' | 'waiting'; retryAfter?: number }> {
    this.logger.log(`Received handle request for youtubeId=${data.youtubeId}`);

    // A new POST /process always retries: clear any old failure first.
    // GET /status still reports failed until this point.
    this.clearFailure(data.youtubeId);

    const existing = this.queue.find((item) => item.data.youtubeId === data.youtubeId);
    if (existing) {
      this.logger.log(
        `Already in queue with status=${existing.status} for youtubeId=${data.youtubeId}`,
      );
      if (existing.status === 'waiting') {
        return {
          status: 'waiting',
          retryAfter: this.getRetryAfterForJob(data.youtubeId),
        };
      }
      return { status: 'active' };
    }

    const activeItem = this.queue.find((item) => item.status === 'active');
    if (!activeItem) {
      // Queue is empty: start processing immediately!
      const item: QueueItem = {
        data,
        status: 'active',
        startedAt: Date.now(),
      };
      this.queue.push(item);
      
      // Execute asynchronously so the HTTP POST response returns immediately
      void this.executeJobWithTimeout(data);
      return { status: 'active' };
    } else {
      // An active job is running: append as waiting
      const item: QueueItem = {
        data,
        status: 'waiting',
      };
      this.queue.push(item);

      const retryAfter = this.getRetryAfterForJob(data.youtubeId);
      this.logger.log(
        `Queued youtubeId=${data.youtubeId} with status 'waiting'. retryAfter=${retryAfter} seconds`,
      );
      return { status: 'waiting', retryAfter };
    }
  }

  /**
   * Run one job with a real timeout: the timer aborts the job's
   * AbortController, the download stops its processes, and this awaits the
   * stopped job before freeing the queue slot for the next job. No
   * Promise.race: the slot is released only after the job actually stopped.
   */
  private async executeJobWithTimeout(data: ProcessJobData): Promise<void> {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.JOB_TIMEOUT_MS);

    try {
      await this.processJob(data, controller.signal);

      // A timeout always ends as failed, never completed — even if the abort
      // landed after the file was fully stored (the file is left in place so
      // a retry can find it).
      if (timedOut || controller.signal.aborted) {
        timedOut = true;
        throw new Error('Job timed out');
      }

      this.logger.log(`Processing completed youtubeId=${data.youtubeId}`);

      if (data.webhookUrl) {
        const workerSecret = this.configService.get<string>('WORKER_SECRET');
        void lastValueFrom(
          this.httpService.post(
            data.webhookUrl,
            {
              youtubeId: data.youtubeId,
              status: 'completed',
            },
            {
              headers: {
                'x-worker-secret': workerSecret,
              },
            },
          ),
        ).catch((err) => {
          this.logger.error(
            `Failed to send success webhook to ${data.webhookUrl}`,
            err?.response?.data || err?.message,
          );
        });
      }
    } catch (error) {
      if (timedOut || controller.signal.aborted) {
        timedOut = true;
        this.logger.error(
          `Processing timed out for youtubeId=${data.youtubeId}`,
        );
      }

      // Only the safe message leaves the worker; the full error stays here.
      const message = timedOut
        ? DOWNLOAD_FAILED_TIMEOUT
        : classifyDownloadError(error);
      this.failedJobs.add(data.youtubeId);
      this.failedMessages.set(data.youtubeId, message);
      this.logger.error(`Processing failed youtubeId=${data.youtubeId}`, error);

      if (data.webhookUrl) {
        const workerSecret = this.configService.get<string>('WORKER_SECRET');
        void lastValueFrom(
          this.httpService.post(
            data.webhookUrl,
            {
              youtubeId: data.youtubeId,
              status: 'failed',
              error: message,
            },
            {
              headers: {
                'x-worker-secret': workerSecret,
              },
            },
          ),
        ).catch((err) => {
          this.logger.error(
            `Failed to send failure webhook to ${data.webhookUrl}`,
            err?.response?.data || err?.message,
          );
        });
      }
    } finally {
      clearTimeout(timeoutHandle);

      // Remove completed/failed job from the queue
      const idx = this.queue.findIndex((i) => i.data.youtubeId === data.youtubeId);
      if (idx !== -1) {
        this.queue.splice(idx, 1);
      }

      // Automatically pick up next waiting job in the queue
      const nextItem = this.queue.find((i) => i.status === 'waiting');
      if (nextItem) {
        nextItem.status = 'active';
        nextItem.startedAt = Date.now();
        void this.executeJobWithTimeout(nextItem.data);
      }
    }
  }

  getQueueStatus(youtubeId: string): { status: 'active' | 'waiting' | 'failed' | 'not_found'; retryAfter?: number; message?: string } {
    if (this.failedJobs.has(youtubeId)) {
      return {
        status: 'failed',
        message:
          this.failedMessages.get(youtubeId) ?? DOWNLOAD_FAILED_GENERAL,
      };
    }

    const item = this.queue.find((i) => i.data.youtubeId === youtubeId);
    if (item) {
      if (item.status === 'active') {
        return { status: 'active' };
      } else {
        return {
          status: 'waiting',
          retryAfter: this.getRetryAfterForJob(youtubeId),
        };
      }
    }

    return { status: 'not_found' };
  }

  private async processJob(
    data: ProcessJobData,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const { youtubeId } = data;

    // Step 1: A DB row alone never means ready. Only skip when the file
    // actually exists in storage. A storage-check failure throws and starts
    // no download.
    let song = await this.songCatalogService.findByYoutubeId(youtubeId);

    if (song?.r2Key) {
      const exists = await this.songFileExistsOrThrow(song.r2Key);
      if (exists) {
        this.logger.log(`Song already available for youtubeId=${youtubeId}`);
        return;
      }
      this.logger.log(
        `Storage file missing for youtubeId=${youtubeId}; downloading again.`,
      );
    }

    // Step 2: Download audio and upload to R2
    this.logger.log(`Downloading audio for youtubeId=${youtubeId}`);
    const result = await this.songFilesService.downloadAudio(youtubeId, {
      signal,
      expectedDuration: data.sourceDuration,
    });

    // An aborted job saves nothing: no DB write below may run after an abort.
    signal?.throwIfAborted();

    // Step 3: Create or update DB record. When the row already exists (e.g.
    // its content went missing and is being re-downloaded), refresh only
    // r2Key/duration and keep its metadata and artist links.
    if (song) {
      song = await this.songCatalogService.updateR2Key(
        youtubeId,
        result.r2Key,
        result.duration,
      );
    } else {
      try {
        song = await this.songCatalogService.create({
          youtubeId,
          trackName: data.trackName,
          normalizedTrackName: data.normalizedTrackName,
          youtubeTitle: data.youtubeTitle,
          image: data.image ?? null,
          externalId: data.externalId ?? null,
          trackKey: data.trackKey ?? null,
          albumName: data.albumName ?? null,
          sourceDuration:
            typeof data.sourceDuration === 'number' &&
            Number.isFinite(data.sourceDuration)
              ? Math.round(data.sourceDuration)
              : null,
          matchSource: data.matchSource ?? null,
          r2Key: result.r2Key,
          duration: result.duration,
        });
      } catch (err: any) {
        if (isUniqueViolation(err)) {
          // Lost a concurrent insert race: the row now exists.
          signal?.throwIfAborted();
          song = await this.songCatalogService.updateR2Key(
            youtubeId,
            result.r2Key,
            result.duration,
          );
        } else {
          throw err;
        }
      }
    }

    // Phase 4 Dual-Write: Link artists to the song in the new relational tables
    if (song) {
      signal?.throwIfAborted();
      const names = splitArtists(data.artistName);
      await this.artistService.linkArtistsToSong(song.id, names);
    }

    if (!song) {
      throw new Error(
        `Song record not found after processing (youtubeId=${youtubeId})`,
      );
    }

    const exists = await this.songFileExistsOrThrow(song.r2Key!);

    if (!exists) {
      throw new Error(`Storage file missing after upload for r2Key=${song.r2Key}`);
    }

    this.logger.log(
      `Song processing finished for youtubeId=${youtubeId} | songId=${song.id}`,
    );
  }

  /**
   * Storage-existence check that marks its own failures so the error
   * classifier reports storage trouble instead of a generic download failure.
   * The original error is preserved as the cause for the worker log.
   */
  private async songFileExistsOrThrow(r2Key: string): Promise<boolean> {
    try {
      return await this.songStreamService.songFileExists(r2Key);
    } catch (err) {
      throw new Error(
        `Storage check failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
}
