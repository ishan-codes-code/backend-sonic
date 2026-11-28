import { HttpStatus } from '@nestjs/common';
import { localSongFileExists } from '../../infrastructure/storage/local-storage';
import { SongStreamService } from './song-stream.service';
import { SongsService } from './songs.service';

jest.mock('../../infrastructure/storage/local-storage', () => ({
  localSongFileExists: jest.fn(),
  parseLocalR2Key: jest.fn(),
}));

const streamServices: SongStreamService[] = [];
afterEach(() => {
  while (streamServices.length) streamServices.pop()!.onModuleDestroy();
  jest.clearAllMocks();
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
  const songStreamService = overrides.songStreamService ?? {
    songFileExists: jest.fn(),
  };
  const youtubeResolverService = {
    resolveFromTrackAndArtist: jest.fn(),
    ...overrides.youtubeResolverService,
  } as any;
  const artistService = { syncSongArtists: jest.fn() } as any;

  const service = new SongsService(
    songCatalogService,
    songJobsService,
    songStreamService,
    youtubeResolverService,
    artistService,
  );
  return { service, songCatalogService, songJobsService, songStreamService, youtubeResolverService };
}

describe('SongsService.play storage check', () => {
  it('songId path returns ready when the storage file exists', async () => {
    const { service, songCatalogService, songStreamService, songJobsService } = createService();
    songCatalogService.findById.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.play({ songId: 'song-id-1' } as any);

    expect(res.type).toBe('ready');
    expect(songStreamService.songFileExists).toHaveBeenCalledWith('songs/yt123.m4a');
    expect(songJobsService.createProcessJob).not.toHaveBeenCalled();
  });

  it('songId path starts a job when the storage file is missing', async () => {
    const { service, songCatalogService, songStreamService, songJobsService } = createService();
    songCatalogService.findById.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(false);

    const res = await service.play({ songId: 'song-id-1' } as any);

    expect(res).toEqual({ type: 'job', jobId: 'yt123' });
    expect(songJobsService.clearFailure).toHaveBeenCalledWith('yt123');
    expect(songJobsService.createProcessJob).toHaveBeenCalledTimes(1);
    expect(songJobsService.createProcessJob.mock.calls[0][0].youtubeId).toBe('yt123');
  });

  it('existing-song path starts a job when the storage file is missing', async () => {
    const { service, songCatalogService, songStreamService, songJobsService } = createService();
    songCatalogService.findByExternalOrLastfmId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(false);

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
    const { service, songCatalogService, songStreamService, songJobsService } = createService();
    songCatalogService.findById.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockRejectedValue(new Error('R2 500'));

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

describe('SongsService.play local mode', () => {
  it('missing disk file starts a job and makes no R2 calls', async () => {
    (localSongFileExists as jest.Mock).mockReturnValue(false);
    const { stream, r2Service } = localStreamService();
    const { service, songCatalogService, songJobsService } = createService({
      songStreamService: stream,
    });
    songCatalogService.findById.mockResolvedValue(makeSong());

    const res = await service.play({ songId: 'song-id-1' } as any, 'http://phone:3000');

    expect(res).toEqual({ type: 'job', jobId: 'yt123' });
    expect(localSongFileExists).toHaveBeenCalledWith('songs/yt123.m4a');
    expect(songJobsService.createProcessJob).toHaveBeenCalledTimes(1);
    expect(r2Service.fileExists).not.toHaveBeenCalled();
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(r2Service.getSignedUrl).not.toHaveBeenCalled();
  });

  it('existing disk file returns ready and makes no R2 calls', async () => {
    (localSongFileExists as jest.Mock).mockReturnValue(true);
    const { stream, r2Service } = localStreamService();
    const { service, songCatalogService, songJobsService } = createService({
      songStreamService: stream,
    });
    songCatalogService.findById.mockResolvedValue(makeSong());

    const res = await service.play({ songId: 'song-id-1' } as any, 'http://phone:3000');

    expect(res.type).toBe('ready');
    expect(songJobsService.createProcessJob).not.toHaveBeenCalled();
    expect(r2Service.fileExists).not.toHaveBeenCalled();
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(r2Service.getSignedUrl).not.toHaveBeenCalled();
  });
});
