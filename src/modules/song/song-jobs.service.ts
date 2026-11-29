import { HttpService } from '@nestjs/axios';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { lastValueFrom } from 'rxjs';
import { SongCatalogService } from './song-catalog.service';
import { SongStreamService } from './song-stream.service';
import { Song, toSongDto } from './dto/play-response.dto';
import { WorkerCallbackDto } from './dto/song.dto';
import { normalizeString } from '../../shared/utils/string.utils';

export interface ProcessJobData {
  youtubeId: string;
  songId?: string;
  trackName: string;
  artistName: string;
  youtubeTitle: string;
  image?: string | null;
  externalId?: string;
  lastfmId?: string;
  normalizedTrackName: string;
  normalizedArtistName: string;
  /** Injected by the API — the worker POSTs a callback to this URL on job completion or failure. */
  webhookUrl?: string;
}


@Injectable()
export class SongJobsService {
  private readonly logger = new Logger(SongJobsService.name);
  private readonly failedJobsById = new Set<string>();
  private readonly pendingJobs = new Map<string, ProcessJobData>();
  private readonly busyJobs = new Map<
    string,
    {
      data: ProcessJobData;
      retryAfter: number;
      expiresAt: number;
      workerFetchStatus: boolean;
    }
  >();

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    private readonly songCatalogService: SongCatalogService,
    private readonly songStreamService: SongStreamService,
  ) { }

  async createProcessJob(data: ProcessJobData) {
    if (
      this.pendingJobs.has(data.youtubeId) ||
      this.busyJobs.has(data.youtubeId)
    ) {
      return { youtubeId: data.youtubeId };
    }

    return this.triggerWorker(data);
  }

  async triggerWorker(data: ProcessJobData) {
    const workerUrl = this.configService.get<string>('WORKER_URL');
    const workerSecret = this.configService.get<string>('WORKER_SECRET');

    if (!workerUrl || !workerSecret) {
      throw new Error('WORKER_URL and WORKER_SECRET must be configured');
    }

    if (this.failedJobsById.has(data.youtubeId)) {
      throw new HttpException(
        `This video previously failed processing: ${data.youtubeId}`,
        HttpStatus.BAD_REQUEST,
      );
    }

    if (
      this.pendingJobs.has(data.youtubeId) ||
      this.busyJobs.has(data.youtubeId)
    ) {
      return { youtubeId: data.youtubeId };
    }

    this.pendingJobs.set(data.youtubeId, data);

    // Resolve the callback URL so the worker can notify the API when the job is done.
    const callbackUrl =
      this.configService.get<string>('API_CALLBACK_URL') ??
      'http://localhost:3000/song/worker-callback';

    const payload: ProcessJobData = { ...data, webhookUrl: callbackUrl };
    const requestUrl = `${workerUrl.replace(/\/$/, '')}/process`;

    void lastValueFrom(
      this.httpService.post(requestUrl, payload, {
        headers: {
          'content-type': 'application/json',
          'x-worker-secret': workerSecret,
        },
      }),
    )
      .then((response) => {
        if (response.status < 200 || response.status >= 300) {
          this.logger.error(
            `Worker POST /process returned ${response.status} for youtubeId=${data.youtubeId}`,
          );
        }
      })
      .catch((error) => {
        this.logger.error(
          `Failed to send worker request for youtubeId=${data.youtubeId}`,
          error?.message,
          error?.response?.data,
        );
        if (error?.response?.status === 429) {
          const retryAfter = error.response?.data?.retryAfter || 15;
          this.logger.warn(
            `Worker is busy. Retry after ${retryAfter} seconds for youtubeId=${data.youtubeId}`,
          );
          this.busyJobs.set(data.youtubeId, {
            data,
            retryAfter,
            expiresAt: Date.now() + retryAfter * 1000,
            workerFetchStatus: false, // throttled immediately for the initial wait duration
          });
          this.pendingJobs.delete(data.youtubeId);
        } else {
          // If we couldn't even reach the worker or hit a hard error, clean up so the client doesn't wait forever.
          this.markFailedJob(data.youtubeId);
        }
      });

    return { youtubeId: data.youtubeId };
  }

  /**
   * Clears a previous failure so a new play request or playlist load can
   * retry. Only touches failed jobs: a healthy busy (waiting) entry is left
   * alone so replays and reloads never re-POST it to the worker. A busy
   * entry for a failed job is stale by definition and is dropped with it.
   * Never called from job-status polling.
   */
  clearFailure(youtubeId: string): void {
    if (this.failedJobsById.has(youtubeId)) {
      this.failedJobsById.delete(youtubeId);
      this.busyJobs.delete(youtubeId);
    }
  }

  /**
   * True when the id is currently downloading (pending or busy). Read-only:
   * it never changes job state, expiry, or worker-fetch flags. Used by the
   * admin delete guard so a file being written is never removed.
   */
  isDownloading(youtubeId: string): boolean {
    return this.pendingJobs.has(youtubeId) || this.busyJobs.has(youtubeId);
  }

  /**
   * Checks if there is a cached busy job for the given track and artist names.
   * Allows reusing previously resolved YouTube metadata to save API search quota.
   */
  getBusyJobByNames(track: string, artist: string): ProcessJobData | null {
    const targetKey = this.getJobKey(track, artist);
    for (const [youtubeId, busyInfo] of this.busyJobs.entries()) {
      const jobKey = this.getJobKey(
        busyInfo.data.normalizedTrackName,
        busyInfo.data.normalizedArtistName,
      );
      if (jobKey === targetKey) {
        return busyInfo.data;
      }
    }
    return null;
  }

  /**
   * Handles an incoming webhook callback from the worker.
   * Updates in-memory tracking state so subsequent getJobStatus() calls
   * are served instantly without any outbound HTTP or DB queries.
   */
  handleWorkerCallback(dto: WorkerCallbackDto): void {
    const { youtubeId, status, error } = dto;

    const wasPending = this.pendingJobs.has(youtubeId);
    const wasBusy = this.busyJobs.has(youtubeId);

    // Safety cleanup: delete from busyJobs if the webhook successfully arrived early
    this.busyJobs.delete(youtubeId);

    if (!wasPending && !wasBusy) {
      this.logger.warn(
        `Received worker callback for unknown/already-resolved job youtubeId=${youtubeId}`,
      );
      return;
    }

    if (status === 'completed') {
      this.logger.log(`Worker callback: job COMPLETED for youtubeId=${youtubeId}`);
      if (wasPending) this.markCompletedJob(youtubeId);
    } else {
      this.logger.error(
        `Worker callback: job FAILED for youtubeId=${youtubeId} — ${error ?? 'unknown error'}`,
      );
      this.markFailedJob(youtubeId);
    }
  }

  /**
   * Returns the current status of a job.
   * 99% of calls are served from in-memory state (O(1)) with no outbound HTTP.
   * DB is only queried once the webhook signals job completion.
   * `apiBaseUrl` is the per-request API base used for local-mode stream URLs;
   * it is ignored in r2 mode.
   */
  async getJobStatus(youtubeId: string, apiBaseUrl?: string) {
    const busyInfo = this.busyJobs.get(youtubeId);
    if (busyInfo) {
      if (busyInfo.expiresAt > Date.now()) {
        const remainingSec = Math.ceil((busyInfo.expiresAt - Date.now()) / 1000);
        return {
          status: 'busy',
          retryAfter: Math.max(1, remainingSec),
          song: null,
        };
      } else {
        // The retry-after duration has passed, but we still haven't received the webhook!
        // Unlock fetching status from the worker.
        if (busyInfo.workerFetchStatus === false) {
          busyInfo.workerFetchStatus = true;
        }

        if (busyInfo.workerFetchStatus) {
          // Block subsequent checks immediately to prevent spamming the worker status endpoint
          busyInfo.workerFetchStatus = false;

          try {
            const workerUrl = this.configService.get<string>('WORKER_URL');
            const workerSecret = this.configService.get<string>('WORKER_SECRET');

            if (workerUrl && workerSecret) {
              const url = `${workerUrl.replace(/\/$/, '')}/status/${youtubeId}`;
              this.logger.log(
                `Querying worker status for youtubeId=${youtubeId} at ${url}`,
              );

              const response = await lastValueFrom(
                this.httpService.get(url, {
                  headers: {
                    'x-worker-secret': workerSecret,
                  },
                }),
              );

              const data = response.data;
              if (data.status === 'waiting') {
                const newRetry = data.retryAfter || 15;
                this.logger.log(
                  `Worker reported job is still waiting. Updating retryAfter=${newRetry}s`,
                );
                
                busyInfo.retryAfter = newRetry;
                busyInfo.expiresAt = Date.now() + newRetry * 1000;
                busyInfo.workerFetchStatus = false; // Throttled again until this new duration expires

                return {
                  status: 'busy',
                  retryAfter: newRetry,
                  song: null,
                };
              } else if (data.status === 'active') {
                this.logger.log(
                  `Worker reported job is now active. Transitioning state.`,
                );
                this.busyJobs.delete(youtubeId);

                // Re-register it in pendingJobs on the API!
                const cachedData = busyInfo.data;
                if (cachedData && !this.pendingJobs.has(youtubeId)) {
                  this.pendingJobs.set(youtubeId, cachedData);
                }

                return {
                  status: 'active',
                  song: null,
                };
              } else if (data.status === 'failed') {
                this.logger.error(`Worker reported job failed.`);
                this.busyJobs.delete(youtubeId);
                this.markFailedJob(youtubeId);
                return {
                  status: 'failed',
                  song: null,
                };
              } else if (data.status === 'not_found') {
                this.logger.warn(
                  `Worker reported job not found. Deleting from busyJobs.`,
                );
                this.busyJobs.delete(youtubeId);
              }
            }
          } catch (err) {
            this.logger.error(
              `Failed to query status from worker for youtubeId=${youtubeId}`,
              err,
            );
            // Allow another fetch on the next poll check if it failed due to a transient network error
            busyInfo.workerFetchStatus = true;
          }
        }
      }
    }

    // ── 1. Check for known failure (instant, memory-only) ────────────────────
    if (this.failedJobsById.has(youtubeId)) {
      return { status: 'failed', song: null };
    }

    // ── 2. Check for active/pending job (instant, memory-only) ───────────────
    if (this.pendingJobs.has(youtubeId)) {
      return { status: 'active', song: null };
    }

    // ── 3. Not in memory: job was completed (webhook fired & cleaned up)
    //       or this is an unknown ID. A DB row alone never means ready: the
    //       storage file must exist, otherwise a new download is started. ──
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
      // video previously failed, triggerWorker throws and we stay failed.
      this.logger.log(
        `Storage file missing for youtubeId=${youtubeId}; starting a new download.`,
      );
      try {
        await this.createProcessJob(this.rebuildJobData(song));
      } catch (error) {
        if (error instanceof HttpException) {
          return { status: 'failed', song: null };
        }
        throw error;
      }
      return { status: 'active', song: null };
    }

    return { status: 'not_found', song: null };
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
      lastfmId: song.lastfmId ?? undefined,
    };
  }

  private markFailedJob(youtubeId: string) {
    this.failedJobsById.add(youtubeId);
    this.pendingJobs.delete(youtubeId);
    this.busyJobs.delete(youtubeId);
  }

  private markCompletedJob(youtubeId: string) {
    this.pendingJobs.delete(youtubeId);
  }

  private getJobKey(track: string, artist: string) {
    return `${track}::${artist}`;
  }
}
