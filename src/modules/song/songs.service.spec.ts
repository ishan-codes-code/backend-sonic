import { HttpStatus } from '@nestjs/common';
import { SongsService } from './songs.service';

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
  const songCatalogService = {
    findById: jest.fn(),
    findByExternalOrLastfmId: jest.fn().mockResolvedValue(null),
    findByNormalizedTrackArtist: jest.fn().mockResolvedValue(null),
    findByYoutubeId: jest.fn().mockResolvedValue(null),
    updateSong: jest.fn(),
    ...overrides.songCatalogService,
  } as any;
  const songJobsService = {
    clearFailure: jest.fn(),
    createProcessJob: jest.fn().mockResolvedValue({ youtubeId: 'yt123' }),
    getBusyJobByNames: jest.fn().mockReturnValue(null),
    ...overrides.songJobsService,
  } as any;
  const songStreamService = {} as any;
  const youtubeResolverService = {
    resolveFromTrackAndArtist: jest.fn(),
    ...overrides.youtubeResolverService,
  } as any;
  const artistService = { syncSongArtists: jest.fn() } as any;
  const r2Service = {
    fileExists: jest.fn(),
    ...overrides.r2Service,
  } as any;

  const service = new SongsService(
    songCatalogService,
    songJobsService,
    songStreamService,
    youtubeResolverService,
    artistService,
    r2Service,
  );
  return { service, songCatalogService, songJobsService, r2Service, youtubeResolverService };
}

describe('SongsService.play storage check', () => {
  it('songId path returns ready when the R2 file exists', async () => {
    const { service, songCatalogService, r2Service, songJobsService } = createService();
    songCatalogService.findById.mockResolvedValue(makeSong());
    r2Service.fileExists.mockResolvedValue(true);

    const res = await service.play({ songId: 'song-id-1' } as any);

    expect(res.type).toBe('ready');
    expect(r2Service.fileExists).toHaveBeenCalledWith('songs/yt123.m4a');
    expect(songJobsService.createProcessJob).not.toHaveBeenCalled();
  });

  it('songId path starts a job when the R2 file is missing', async () => {
    const { service, songCatalogService, r2Service, songJobsService } = createService();
    songCatalogService.findById.mockResolvedValue(makeSong());
    r2Service.fileExists.mockResolvedValue(false);

    const res = await service.play({ songId: 'song-id-1' } as any);

    expect(res).toEqual({ type: 'job', jobId: 'yt123' });
    expect(songJobsService.clearFailure).toHaveBeenCalledWith('yt123');
    expect(songJobsService.createProcessJob).toHaveBeenCalledTimes(1);
    expect(songJobsService.createProcessJob.mock.calls[0][0].youtubeId).toBe('yt123');
  });

  it('existing-song path starts a job when the R2 file is missing', async () => {
    const { service, songCatalogService, r2Service, songJobsService } = createService();
    songCatalogService.findByExternalOrLastfmId.mockResolvedValue(makeSong());
    r2Service.fileExists.mockResolvedValue(false);

    const res = await service.play({
      trackName: 'Track',
      artistName: 'Artist',
      externalId: 'ext-1',
    } as any);

    expect(res).toEqual({ type: 'job', jobId: 'yt123' });
    expect(songJobsService.clearFailure).toHaveBeenCalledWith('yt123');
    expect(songJobsService.createProcessJob).toHaveBeenCalledTimes(1);
  });

  it('returns 503 and starts no download when the storage check fails', async () => {
    const { service, songCatalogService, r2Service, songJobsService } = createService();
    songCatalogService.findById.mockResolvedValue(makeSong());
    r2Service.fileExists.mockRejectedValue(new Error('R2 500'));

    const err = await service.play({ songId: 'song-id-1' } as any).catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(String(err.message)).not.toMatch(/R2 500/);
    expect(songJobsService.clearFailure).not.toHaveBeenCalled();
    expect(songJobsService.createProcessJob).not.toHaveBeenCalled();
  });

  it('a new play request clears an old failure and retries', async () => {
    const { service, songJobsService, youtubeResolverService } = createService({
      songJobsService: {
        clearFailure: jest.fn(),
        createProcessJob: jest.fn().mockResolvedValue({ youtubeId: 'newYt' }),
        getBusyJobByNames: jest.fn().mockReturnValue(null),
      },
    });
    youtubeResolverService.resolveFromTrackAndArtist.mockResolvedValue({
      youtubeId: 'newYt',
      youtubeTitle: 'New - Artist',
    });

    const res = await service.play({
      trackName: 'New',
      artistName: 'Artist',
      externalId: 'ext-9',
    } as any);

    expect(res).toEqual({ type: 'job', jobId: 'newYt' });
    expect(songJobsService.clearFailure).toHaveBeenCalledWith('newYt');
    expect(songJobsService.createProcessJob).toHaveBeenCalledTimes(1);
  });
});
