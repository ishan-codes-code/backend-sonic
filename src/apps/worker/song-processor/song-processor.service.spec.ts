import { of } from 'rxjs';
import { SongProcessorService } from './song-processor.service';

function makeSong(overrides: any = {}) {
  return {
    id: 'song-id-1',
    youtubeId: 'yt123',
    r2Key: 'songs/yt123.m4a',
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
  const songFilesService = {
    downloadAudio: jest.fn(),
    ...overrides.songFilesService,
  } as any;
  const songCatalogService = {
    findByYoutubeId: jest.fn(),
    updateR2Key: jest.fn(),
    create: jest.fn(),
    ...overrides.songCatalogService,
  } as any;
  const artistService = {
    linkArtistsToSong: jest.fn().mockResolvedValue(undefined),
    ...overrides.artistService,
  } as any;
  const httpService = {
    post: jest.fn().mockReturnValue(of({})),
    ...overrides.httpService,
  } as any;
  const configService = { get: jest.fn().mockReturnValue('secret') } as any;
  const r2Service = {
    fileExists: jest.fn(),
    ...overrides.r2Service,
  } as any;

  const service = new SongProcessorService(
    songFilesService,
    songCatalogService,
    artistService,
    httpService,
    configService,
    r2Service,
  );
  return { service, songFilesService, songCatalogService, artistService, r2Service };
}

describe('SongProcessorService storage check', () => {
  it('skips download when the DB row exists and the R2 file exists', async () => {
    const { service, songFilesService, songCatalogService, r2Service } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    r2Service.fileExists.mockResolvedValue(true);

    await (service as any).processJob(makeJobData());

    expect(r2Service.fileExists).toHaveBeenCalledWith('songs/yt123.m4a');
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });

  it('downloads when a DB row exists but the R2 file is missing, reusing the row', async () => {
    const { service, songFilesService, songCatalogService, r2Service } = createService();
    const existing = makeSong({ id: 'kept-id' });
    songCatalogService.findByYoutubeId.mockResolvedValue(existing);
    r2Service.fileExists
      .mockResolvedValueOnce(false) // already-available check
      .mockResolvedValueOnce(true); // final check
    songFilesService.downloadAudio.mockResolvedValue({
      r2Key: 'songs/yt123.m4a',
      duration: 200,
    });
    songCatalogService.updateR2Key.mockResolvedValue(makeSong({ id: 'kept-id' }));

    await (service as any).processJob(makeJobData());

    expect(songFilesService.downloadAudio).toHaveBeenCalledWith('yt123');
    expect(songCatalogService.updateR2Key).toHaveBeenCalledWith(
      'yt123',
      'songs/yt123.m4a',
      200,
    );
    expect(songCatalogService.create).not.toHaveBeenCalled();
  });

  it('starts no download when the storage check fails', async () => {
    const { service, songFilesService, songCatalogService, r2Service } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    r2Service.fileExists.mockRejectedValue(new Error('R2 down'));

    await expect((service as any).processJob(makeJobData())).rejects.toThrow('R2 down');
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });

  it('fails when the file is still missing after upload', async () => {
    const { service, songFilesService, songCatalogService, r2Service } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(null);
    songFilesService.downloadAudio.mockResolvedValue({
      r2Key: 'songs/yt123.m4a',
      duration: 200,
    });
    songCatalogService.create.mockResolvedValue(makeSong());
    r2Service.fileExists.mockResolvedValue(false);

    await expect((service as any).processJob(makeJobData())).rejects.toThrow(
      'missing after upload',
    );
  });
});

describe('SongProcessorService retry after failure', () => {
  it('GET status reports failed until a new POST clears it and queues again', async () => {
    const { service, songCatalogService, r2Service } = createService();
    // Keep the background job quiet: file already exists so it exits early.
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    r2Service.fileExists.mockResolvedValue(true);
    (service as any).failedJobs.add('yt123');

    expect(service.getQueueStatus('yt123')).toEqual({ status: 'failed' });

    const res = await service.handle(makeJobData());

    expect(res.status).toBe('active');
    expect(service.getQueueStatus('yt123').status).toBe('active');
  });

  it('does not queue duplicates for active or waiting videos', async () => {
    const { service, songCatalogService, r2Service } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    r2Service.fileExists.mockResolvedValue(true);
    const first = await service.handle(makeJobData());
    expect(first.status).toBe('active');

    const again = await service.handle(makeJobData());
    expect(again.status).toBe('active');
    expect((service as any).queue).toHaveLength(1);
  });
});
