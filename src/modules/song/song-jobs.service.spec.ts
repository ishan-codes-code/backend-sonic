import { HttpStatus } from '@nestjs/common';
import { of } from 'rxjs';
import { localSongFileExists } from '../../infrastructure/storage/local-storage';
import { SongStreamService } from './song-stream.service';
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
    lastfmId: null,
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

    expect(first).toEqual({ status: 'failed', song: null });
    expect(second).toEqual({ status: 'failed', song: null });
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
