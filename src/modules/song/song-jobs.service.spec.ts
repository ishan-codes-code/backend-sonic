import { HttpStatus } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { localSongFileExists } from '../../infrastructure/storage/local-storage';
import { SongStreamService } from './song-stream.service';
import {
  DOWNLOAD_FAILED_GENERAL,
  DOWNLOAD_FAILED_TIMEOUT,
  DOWNLOAD_FAILED_TOO_LONG,
  DOWNLOAD_FAILED_WRONG_AUDIO,
  PENDING_JOB_EXPIRY_MS,
} from './song-job.constants';
import { SongJobsService } from './song-jobs.service';

jest.mock('../../infrastructure/storage/local-storage', () => ({
  localSongFileExists: jest.fn(),
  parseLocalR2Key: jest.fn(),
}));

const streamServices: SongStreamService[] = [];
afterEach(() => {
  while (streamServices.length) streamServices.pop()!.onModuleDestroy();
});

/** Real stream service in local mode, tracking R2 usage. */
function localStreamService() {
  const r2Service = {
    fileExists: jest.fn(),
    listAllKeys: jest.fn(),
    getSignedUrl: jest.fn(),
  } as any;
  const configService = { get: () => 'local' } as any;
  const stream = new SongStreamService({} as any, r2Service, configService);
  streamServices.push(stream);
  return { stream, r2Service };
}

function makeSong(overrides: any = {}) {
  return {
    id: 'song-id-1',
    youtubeId: 'yt123',
    r2Key: 'songs/yt123.m4a',
    trackName: 'Track',
    normalizedTrackName: 'track',
    youtubeTitle: 'Track - Artist',
    image: null,
    externalId: null,
    trackKey: null,
    artists: [{ id: 'a1', name: 'Artist' }],
    ...overrides,
  } as any;
}

function makeJobData(overrides: any = {}) {
  return {
    youtubeId: 'yt123',
    trackName: 'Track',
    artistName: 'Artist',
    youtubeTitle: 'Track - Artist',
    normalizedTrackName: 'track',
    normalizedArtistName: 'artist',
    ...overrides,
  } as any;
}

function createService(overrides: any = {}) {
  const httpService = {
    post: jest.fn().mockReturnValue(of({ status: 202, data: {} })),
    get: jest.fn(),
    ...overrides.httpService,
  } as any;
  const configService = {
    get: (key: string) => {
      if (key === 'WORKER_URL') return 'http://worker';
      if (key === 'WORKER_SECRET') return 'secret';
      if (key === 'API_CALLBACK_URL') return 'http://api/song/worker-callback';
      return undefined;
    },
    ...overrides.configService,
  } as any;
  const songCatalogService = {
    findByYoutubeId: jest.fn(),
    ...overrides.songCatalogService,
  } as any;
  const songStreamService = overrides.songStreamService ?? {
    songFileExists: jest.fn(),
  };

  const service = new SongJobsService(
    httpService,
    configService,
    songCatalogService,
    songStreamService,
  );
  return { service, httpService, songCatalogService, songStreamService };
}

describe('SongJobsService.getJobStatus storage check', () => {
  it('returns completed when the storage file exists', async () => {
    const { service, songCatalogService, songStreamService } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.getJobStatus('yt123');

    expect(res.status).toBe('completed');
    expect(res.song.youtubeId).toBe('yt123');
  });

  it('starts a job and returns active when the storage file is missing', async () => {
    const { service, songCatalogService, songStreamService } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(false);
    const spy = jest.spyOn(service, 'createProcessJob');

    const res = await service.getJobStatus('yt123');

    expect(res).toEqual({ status: 'active', song: null });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].youtubeId).toBe('yt123');
  });

  it('returns 503 and starts no download when the storage check fails', async () => {
    const { service, songCatalogService, songStreamService } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockRejectedValue(new Error('net down'));
    const spy = jest.spyOn(service, 'createProcessJob');

    const err = await service.getJobStatus('yt123').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(String(err.message)).not.toMatch(/net down/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('local mode: missing disk file starts a job and makes no R2 calls', async () => {
    (localSongFileExists as jest.Mock).mockReturnValue(false);
    const { stream, r2Service } = localStreamService();
    const { service, songCatalogService } = createService({
      songStreamService: stream,
    });
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    const spy = jest.spyOn(service, 'createProcessJob');

    const res = await service.getJobStatus('yt123', 'http://phone:3000');

    expect(res).toEqual({ status: 'active', song: null });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(localSongFileExists).toHaveBeenCalledWith('songs/yt123.m4a');
    expect(r2Service.fileExists).not.toHaveBeenCalled();
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(r2Service.getSignedUrl).not.toHaveBeenCalled();
  });

  it('polling a failed job stays failed without a storage check or retry', async () => {
    const { service, songStreamService } = createService();
    const createSpy = jest.spyOn(service, 'createProcessJob');
    // Simulate a failed job: register pending then fail via callback.
    (service as any).pendingJobs.set('yt123', { youtubeId: 'yt123' });
    service.handleWorkerCallback({ youtubeId: 'yt123', status: 'failed', error: 'boom' } as any);

    const first = await service.getJobStatus('yt123');
    const second = await service.getJobStatus('yt123');

    expect(first).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_GENERAL,
    });
    expect(second).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_GENERAL,
    });
    expect(songStreamService.songFileExists).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
  });
});

describe('SongJobsService retry', () => {
  it('clearFailure keeps a healthy busy entry', async () => {
    const { service } = createService();
    const data = makeJobData();
    (service as any).busyJobs.set('yt123', {
      data,
      retryAfter: 15,
      expiresAt: Date.now() + 15000,
      workerFetchStatus: false,
    });

    service.clearFailure('yt123');

    expect((service as any).busyJobs.has('yt123')).toBe(true);
  });

  it('replay of a waiting song does not POST it to the worker again', async () => {
    const { service, httpService } = createService();
    const data = makeJobData();
    (service as any).busyJobs.set('yt123', {
      data,
      retryAfter: 15,
      expiresAt: Date.now() + 15000,
      workerFetchStatus: false,
    });

    // Same order as a play/playlist retry path: clear then create.
    service.clearFailure('yt123');
    const res = await service.createProcessJob(data);

    expect(res).toEqual({ youtubeId: 'yt123' });
    expect(httpService.post).not.toHaveBeenCalled();
    // Still waiting afterwards.
    expect((service as any).busyJobs.has('yt123')).toBe(true);
  });

  it('clearFailure lets a new play retry a previously failed video', async () => {
    const { service } = createService();
    (service as any).failedJobsById.add('yt123');

    await expect(service.triggerWorker(makeJobData())).rejects.toMatchObject({
      status: HttpStatus.BAD_REQUEST,
    });

    service.clearFailure('yt123');

    const res = await service.triggerWorker(makeJobData());
    expect(res).toEqual({ youtubeId: 'yt123' });
  });

  it('does not create duplicate jobs for pending or busy videos', async () => {
    const { service, httpService } = createService();
    const data = makeJobData();

    await service.createProcessJob(data);
    await service.createProcessJob(data);
    expect(httpService.post).toHaveBeenCalledTimes(1);

    (service as any).pendingJobs.delete('yt123');
    (service as any).busyJobs.set('yt123', {
      data,
      retryAfter: 15,
      expiresAt: Date.now() + 15000,
      workerFetchStatus: false,
    });
    await service.createProcessJob(data);
    expect(httpService.post).toHaveBeenCalledTimes(1);
  });
});

describe('SongJobsService stuck-job expiry', () => {
  function expirePending(service: any, youtubeId = 'yt123') {
    service.pendingJobsAt.set(
      youtubeId,
      Date.now() - PENDING_JOB_EXPIRY_MS - 1000,
    );
  }

  function expiredBusyEntry(data: any) {
    return {
      data,
      retryAfter: 15,
      expiresAt: Date.now() - 1000,
      workerFetchStatus: false,
    };
  }

  it('expired pending job with the file present returns completed', async () => {
    const { service, songCatalogService, songStreamService, httpService } =
      createService();
    (service as any).pendingJobs.set('yt123', makeJobData());
    expirePending(service);
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.getJobStatus('yt123');

    expect(res.status).toBe('completed');
    expect(res.song.youtubeId).toBe('yt123');
    expect((service as any).pendingJobs.has('yt123')).toBe(false);
    expect(httpService.post).not.toHaveBeenCalled();
  });

  it('expired pending job with the file missing fails without starting a download', async () => {
    const { service, songCatalogService, songStreamService } = createService();
    (service as any).pendingJobs.set('yt123', makeJobData());
    expirePending(service);
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(false);
    const spy = jest.spyOn(service, 'createProcessJob');

    const res = await service.getJobStatus('yt123');

    expect(res).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_TIMEOUT,
    });
    expect(spy).not.toHaveBeenCalled();
    expect(await service.getJobStatus('yt123')).toEqual(res);
  });

  it('expired pending job without a row fails without a storage check', async () => {
    const { service, songCatalogService, songStreamService } = createService();
    (service as any).pendingJobs.set('yt123', makeJobData());
    expirePending(service);
    songCatalogService.findByYoutubeId.mockResolvedValue(null);

    const res = await service.getJobStatus('yt123');

    expect(res).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_TIMEOUT,
    });
    expect(songStreamService.songFileExists).not.toHaveBeenCalled();
  });

  it('expired pending job keeps pending state when the storage check fails', async () => {
    const { service, songCatalogService, songStreamService } = createService();
    (service as any).pendingJobs.set('yt123', makeJobData());
    expirePending(service);
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockRejectedValue(new Error('net down'));

    const err = await service.getJobStatus('yt123').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect((service as any).pendingJobs.has('yt123')).toBe(true);
    expect((service as any).failedJobsById.has('yt123')).toBe(false);
  });

  it('busy job whose worker returns not_found resolves from storage (file present)', async () => {
    const { service, httpService, songCatalogService, songStreamService } =
      createService();
    (service as any).busyJobs.set('yt123', expiredBusyEntry(makeJobData()));
    httpService.get.mockReturnValue(of({ data: { status: 'not_found' } }));
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.getJobStatus('yt123');

    expect(res.status).toBe('completed');
    expect(res.song.youtubeId).toBe('yt123');
    expect((service as any).busyJobs.has('yt123')).toBe(false);
  });

  it('busy job whose worker returns not_found fails when the file is missing', async () => {
    const { service, httpService, songCatalogService, songStreamService } =
      createService();
    (service as any).busyJobs.set('yt123', expiredBusyEntry(makeJobData()));
    httpService.get.mockReturnValue(of({ data: { status: 'not_found' } }));
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(false);

    const res = await service.getJobStatus('yt123');

    expect(res).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_GENERAL,
    });
    expect(httpService.post).not.toHaveBeenCalled();
  });

  it('busy not_found keeps the job open when the storage check fails', async () => {
    const { service, httpService, songCatalogService, songStreamService } =
      createService();
    (service as any).busyJobs.set('yt123', expiredBusyEntry(makeJobData()));
    httpService.get.mockReturnValue(of({ data: { status: 'not_found' } }));
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockRejectedValue(new Error('net down'));

    const err = await service.getJobStatus('yt123').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect((service as any).failedJobsById.has('yt123')).toBe(false);
    expect((service as any).busyJobs.has('yt123')).toBe(true);
  });

  it('a new request retries an expired job', async () => {
    const { service, httpService } = createService();
    const data = makeJobData();
    (service as any).pendingJobs.set('yt123', data);
    expirePending(service);

    const res = await service.createProcessJob(data);

    expect(res).toEqual({ youtubeId: 'yt123' });
    expect(httpService.post).toHaveBeenCalledTimes(1);
    const enteredAt = (service as any).pendingJobsAt.get('yt123');
    expect(Date.now() - enteredAt).toBeLessThan(5000);
    expect(service.isDownloading('yt123')).toBe(true);
    expect(await service.getJobStatus('yt123')).toEqual({
      status: 'active',
      song: null,
    });
  });

  it('isDownloading is false for an expired pending job and stays read-only', () => {
    const { service } = createService();
    (service as any).pendingJobs.set('yt123', makeJobData());
    expirePending(service);

    expect(service.isDownloading('yt123')).toBe(false);
    expect((service as any).pendingJobs.has('yt123')).toBe(true);
    expect((service as any).failedJobsById.has('yt123')).toBe(false);
  });

  it('records the entry time when a busy job moves back to active', async () => {
    const { service, httpService } = createService();
    (service as any).busyJobs.set('yt123', expiredBusyEntry(makeJobData()));
    httpService.get.mockReturnValue(of({ data: { status: 'active' } }));

    const res = await service.getJobStatus('yt123');

    expect(res).toEqual({ status: 'active', song: null });
    const enteredAt = (service as any).pendingJobsAt.get('yt123');
    expect(Date.now() - enteredAt).toBeLessThan(5000);
    expect(service.isDownloading('yt123')).toBe(true);
  });
});

describe('SongJobsService safe failure messages', () => {
  it('replaces a raw callback error with the general message', async () => {
    const { service } = createService();
    (service as any).pendingJobs.set('yt123', makeJobData());
    service.handleWorkerCallback({
      youtubeId: 'yt123',
      status: 'failed',
      error: 'Error: ENOENT /tmp/audio-123.m4a\n    at downloadAudio',
    } as any);

    expect(await service.getJobStatus('yt123')).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_GENERAL,
    });
  });

  it('keeps safe callback messages', async () => {
    const { service } = createService();
    (service as any).pendingJobs.set('yt123', makeJobData());
    service.handleWorkerCallback({
      youtubeId: 'yt123',
      status: 'failed',
      error: DOWNLOAD_FAILED_TOO_LONG,
    } as any);

    expect(await service.getJobStatus('yt123')).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_TOO_LONG,
    });
  });

  it('clears the message when the failure is cleared for a retry', async () => {
    const { service } = createService();
    (service as any).pendingJobs.set('yt123', makeJobData());
    service.handleWorkerCallback({
      youtubeId: 'yt123',
      status: 'failed',
      error: DOWNLOAD_FAILED_TIMEOUT,
    } as any);
    expect((service as any).failedMessages.get('yt123')).toBe(
      DOWNLOAD_FAILED_TIMEOUT,
    );

    service.clearFailure('yt123');

    expect((service as any).failedMessages.has('yt123')).toBe(false);
  });

  it('sanitizes the worker busy-poll failed message', async () => {
    const { service, httpService } = createService();
    (service as any).busyJobs.set('yt123', {
      data: makeJobData(),
      retryAfter: 15,
      expiresAt: Date.now() - 1000,
      workerFetchStatus: false,
    });
    httpService.get.mockReturnValue(
      of({ data: { status: 'failed', message: 'ffmpeg: /tmp/audio.m4a: boom' } }),
    );

    const res = await service.getJobStatus('yt123');

    expect(res).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_GENERAL,
    });
  });
});

describe('SongJobsService.getMismatchedIds', () => {
  it('returns only ids whose failure message is the wrong-audio message', async () => {
    const { service } = createService();
    (service as any).pendingJobs.set('bad1', { youtubeId: 'bad1' });
    (service as any).pendingJobs.set('bad2', { youtubeId: 'bad2' });
    service.handleWorkerCallback({
      youtubeId: 'bad1',
      status: 'failed',
      error: DOWNLOAD_FAILED_WRONG_AUDIO,
    } as any);
    service.handleWorkerCallback({
      youtubeId: 'bad2',
      status: 'failed',
      error: DOWNLOAD_FAILED_TOO_LONG,
    } as any);

    expect(service.getMismatchedIds()).toEqual(new Set(['bad1']));
  });

  it('returns an empty set when nothing mismatched', () => {
    const { service } = createService();

    expect(service.getMismatchedIds()).toEqual(new Set());
  });
});

describe('SongJobsService.createReplaceJob', () => {
  const NEW_ID = 'newvideo123';

  it('builds a replace job from the stored row with no expected duration', async () => {
    const { service, httpService } = createService();
    const song = makeSong();

    const res = await service.createReplaceJob(song, NEW_ID);

    expect(res).toEqual({ youtubeId: NEW_ID });
    expect(httpService.post).toHaveBeenCalledTimes(1);
    const payload = httpService.post.mock.calls[0][1];
    expect(payload).toMatchObject({
      youtubeId: NEW_ID,
      trackName: 'Track',
      artistName: 'Artist',
      youtubeTitle: 'Track',
      matchSource: 'user_correction',
      replaceSongId: 'song-id-1',
    });
    expect(payload).not.toHaveProperty('sourceDuration');
    expect(payload.webhookUrl).toBe('http://api/song/worker-callback');
  });

  it('clears a previous failure for the new id before creating the job', async () => {
    const { service, httpService } = createService();
    (service as any).failedJobsById.add(NEW_ID);
    (service as any).failedMessages.set(NEW_ID, DOWNLOAD_FAILED_GENERAL);

    const res = await service.createReplaceJob(makeSong(), NEW_ID);

    expect(res).toEqual({ youtubeId: NEW_ID });
    expect(httpService.post).toHaveBeenCalledTimes(1);
    expect((service as any).failedJobsById.has(NEW_ID)).toBe(false);
  });

  it('returns the same job id for a pending job without re-POSTing', async () => {
    const { service, httpService } = createService();
    await service.createReplaceJob(makeSong(), NEW_ID);
    httpService.post.mockClear();

    const res = await service.createReplaceJob(makeSong(), NEW_ID);

    expect(res).toEqual({ youtubeId: NEW_ID });
    expect(httpService.post).not.toHaveBeenCalled();
  });

  it('rejects with 409 when a normal job already holds the new id', async () => {
    const { service, httpService } = createService();
    await service.createProcessJob(makeJobData({ youtubeId: NEW_ID }));
    httpService.post.mockClear();

    const err = await service
      .createReplaceJob(makeSong(), NEW_ID)
      .catch((e) => e);

    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(err.getResponse()).toEqual({
      message: 'This video is already being downloaded by another job.',
    });
    expect(httpService.post).not.toHaveBeenCalled();
  });

  it("rejects with 409 when another song's replace already holds the new id", async () => {
    const { service, httpService } = createService();
    await service.createReplaceJob(makeSong({ id: 'song-other' }), NEW_ID);
    httpService.post.mockClear();

    const err = await service
      .createReplaceJob(makeSong({ id: 'song-id-1' }), NEW_ID)
      .catch((e) => e);

    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(httpService.post).not.toHaveBeenCalled();
  });

  it('rejects with 409 when a busy job of another operation holds the new id', async () => {
    const { service, httpService } = createService({
      httpService: {
        post: jest.fn().mockReturnValue(
          throwError(() => ({
            response: { status: 429, data: { retryAfter: 15 } },
          })),
        ),
      },
    });
    await service.createProcessJob(makeJobData({ youtubeId: NEW_ID }));
    // Let the 429 handler move the job from pending to busy.
    await new Promise((resolve) => setTimeout(resolve, 0));
    httpService.post.mockClear();

    const err = await service
      .createReplaceJob(makeSong(), NEW_ID)
      .catch((e) => e);

    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(httpService.post).not.toHaveBeenCalled();
  });
});
