import { HttpStatus } from '@nestjs/common';
import { of } from 'rxjs';
import { SongJobsService } from './song-jobs.service';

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
  const r2Service = {
    fileExists: jest.fn(),
    ...overrides.r2Service,
  } as any;

  const service = new SongJobsService(
    httpService,
    configService,
    songCatalogService,
    r2Service,
  );
  return { service, httpService, songCatalogService, r2Service };
}

describe('SongJobsService.getJobStatus storage check', () => {
  it('returns completed when the R2 file exists', async () => {
    const { service, songCatalogService, r2Service } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    r2Service.fileExists.mockResolvedValue(true);

    const res = await service.getJobStatus('yt123');

    expect(res.status).toBe('completed');
    expect(res.song.youtubeId).toBe('yt123');
  });

  it('starts a job and returns active when the R2 file is missing', async () => {
    const { service, songCatalogService, r2Service } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    r2Service.fileExists.mockResolvedValue(false);
    const spy = jest.spyOn(service, 'createProcessJob');

    const res = await service.getJobStatus('yt123');

    expect(res).toEqual({ status: 'active', song: null });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].youtubeId).toBe('yt123');
  });

  it('returns 503 and starts no download when the storage check fails', async () => {
    const { service, songCatalogService, r2Service } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    r2Service.fileExists.mockRejectedValue(new Error('net down'));
    const spy = jest.spyOn(service, 'createProcessJob');

    const err = await service.getJobStatus('yt123').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(String(err.message)).not.toMatch(/net down/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('polling a failed job stays failed without a storage check or retry', async () => {
    const { service, r2Service } = createService();
    const createSpy = jest.spyOn(service, 'createProcessJob');
    // Simulate a failed job: register pending then fail via callback.
    (service as any).pendingJobs.set('yt123', { youtubeId: 'yt123' });
    service.handleWorkerCallback({ youtubeId: 'yt123', status: 'failed', error: 'boom' } as any);

    const first = await service.getJobStatus('yt123');
    const second = await service.getJobStatus('yt123');

    expect(first).toEqual({ status: 'failed', song: null });
    expect(second).toEqual({ status: 'failed', song: null });
    expect(r2Service.fileExists).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('clearFailure lets a new play retry a previously failed video', async () => {
    const { service } = createService();
    (service as any).failedJobsById.add('yt123');

    await expect(
      service.triggerWorker({
        youtubeId: 'yt123',
        trackName: 'T',
        artistName: 'A',
        youtubeTitle: 'T',
        normalizedTrackName: 't',
        normalizedArtistName: 'a',
      } as any),
    ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });

    service.clearFailure('yt123');

    const res = await service.triggerWorker({
      youtubeId: 'yt123',
      trackName: 'T',
      artistName: 'A',
      youtubeTitle: 'T',
      normalizedTrackName: 't',
      normalizedArtistName: 'a',
    } as any);
    expect(res).toEqual({ youtubeId: 'yt123' });
  });

  it('does not create duplicate jobs for pending or busy videos', async () => {
    const { service, httpService } = createService();
    const data = {
      youtubeId: 'yt123',
      trackName: 'T',
      artistName: 'A',
      youtubeTitle: 'T',
      normalizedTrackName: 't',
      normalizedArtistName: 'a',
    } as any;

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
