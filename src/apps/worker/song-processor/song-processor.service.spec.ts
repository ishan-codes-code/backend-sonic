import { DrizzleQueryError } from 'drizzle-orm/errors';
import { localSongFileExists } from '../../../infrastructure/storage/local-storage';
import { SongStreamService } from '../../../modules/song/song-stream.service';
import {
  isUniqueViolation,
  SongProcessorService,
} from './song-processor.service';

jest.mock('../../../infrastructure/storage/local-storage', () => ({
  localSongFileExists: jest.fn(),
  parseLocalR2Key: jest.fn(),
}));

const streamServices: SongStreamService[] = [];
afterEach(() => {
  while (streamServices.length) streamServices.pop()!.onModuleDestroy();
});

function createService(deps: {
  findByYoutubeId?: jest.Mock;
  songFileExists?: jest.Mock;
  downloadAudio?: jest.Mock;
  create?: jest.Mock;
  updateR2Key?: jest.Mock;
  linkArtistsToSong?: jest.Mock;
}) {
  const songFilesService = {
    downloadAudio:
      deps.downloadAudio ?? jest.fn().mockResolvedValue({ success: true }),
  };
  const songCatalogService = {
    findByYoutubeId: deps.findByYoutubeId ?? jest.fn(),
    create: deps.create ?? jest.fn(),
    updateR2Key: deps.updateR2Key ?? jest.fn(),
  };
  const songStreamService = {
    songFileExists: deps.songFileExists ?? jest.fn(),
  };
  const artistService = {
    linkArtistsToSong: deps.linkArtistsToSong ?? jest.fn(),
  };
  const service = new SongProcessorService(
    songFilesService as any,
    songCatalogService as any,
    songStreamService as any,
    artistService as any,
    {} as any,
    {} as any,
  );
  return {
    service,
    songFilesService,
    songCatalogService,
    songStreamService,
    artistService,
  };
}

const JOB = {
  youtubeId: 'vid123',
  trackName: 'Track',
  artistName: 'Artist One, Artist Two',
  normalizedTrackName: 'track',
  normalizedArtistName: 'artist one, artist two',
  youtubeTitle: 'Artist - Track',
  image: null,
  externalId: undefined,
  lastfmId: undefined,
};

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('SongProcessorService duplicate handling', () => {
  it('updates the existing row when its content is missing instead of inserting', async () => {
    const existing = {
      id: 'song-id',
      youtubeId: 'vid123',
      r2Key: 'songs/vid123.m4a',
      trackName: 'Track',
    };
    const updated = { ...existing, duration: 200 };
    const {
      service,
      songCatalogService,
      songFilesService,
      artistService,
    } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(existing),
      // Step 1: content missing; final verification: available.
      songFileExists: jest
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      updateR2Key: jest.fn().mockResolvedValue(updated),
    });

    await expect((service as any).processJob(JOB)).resolves.toBeUndefined();

    expect(songFilesService.downloadAudio).toHaveBeenCalledWith('vid123');
    expect(songCatalogService.create).not.toHaveBeenCalled();
    expect(songCatalogService.updateR2Key).toHaveBeenCalledWith(
      'vid123',
      'songs/vid123.m4a',
      200,
    );
    expect(artistService.linkArtistsToSong).toHaveBeenCalledWith('song-id', [
      'Artist One',
      'Artist Two',
    ]);
  });

  it('updates the row when a concurrent insert raises a wrapped unique violation', async () => {
    const inserted = { id: 'song-id', youtubeId: 'vid123' };
    const wrapped = new DrizzleQueryError(
      'insert into "songs" ...',
      [],
      pgError('23505', 'duplicate key value violates unique constraint'),
    );
    expect(wrapped.message).not.toContain('duplicate key value');

    const { service, songCatalogService, artistService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
      songFileExists: jest.fn().mockResolvedValue(true),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      create: jest.fn().mockRejectedValue(wrapped),
      updateR2Key: jest.fn().mockResolvedValue(inserted),
    });

    await expect((service as any).processJob(JOB)).resolves.toBeUndefined();

    expect(songCatalogService.create).toHaveBeenCalledTimes(1);
    expect(songCatalogService.updateR2Key).toHaveBeenCalledWith(
      'vid123',
      'songs/vid123.m4a',
      200,
    );
    expect(artistService.linkArtistsToSong).toHaveBeenCalledWith(
      'song-id',
      expect.any(Array),
    );
  });

  it('rethrows database errors that are not unique violations', async () => {
    const wrapped = new DrizzleQueryError(
      'insert into "songs" ...',
      [],
      pgError('23503', 'insert violates foreign key constraint'),
    );
    const { service, songCatalogService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      create: jest.fn().mockRejectedValue(wrapped),
      updateR2Key: jest.fn(),
    });

    await expect((service as any).processJob(JOB)).rejects.toBe(wrapped);
    expect(songCatalogService.updateR2Key).not.toHaveBeenCalled();
  });

  it('skips work when the song content is already available', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
      downloadAudio: jest.fn(),
      create: jest.fn(),
      updateR2Key: jest.fn(),
    });

    await expect((service as any).processJob(JOB)).resolves.toBeUndefined();

    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
    expect(songCatalogService.create).not.toHaveBeenCalled();
    expect(songCatalogService.updateR2Key).not.toHaveBeenCalled();
  });
});

describe('SongProcessorService storage check', () => {
  it('starts no download when the storage check fails', async () => {
    const { service, songFilesService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockRejectedValue(new Error('storage down')),
      downloadAudio: jest.fn(),
    });

    await expect((service as any).processJob(JOB)).rejects.toThrow(
      'storage down',
    );
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });

  it('fails when the file is still missing after upload', async () => {
    const { service } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
      songFileExists: jest.fn().mockResolvedValue(false),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      create: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
    });

    await expect((service as any).processJob(JOB)).rejects.toThrow(
      'missing after upload',
    );
  });
});

describe('SongProcessorService local mode', () => {
  it('downloads when the disk file is missing and makes no R2 calls', async () => {
    (localSongFileExists as jest.Mock)
      .mockReturnValueOnce(false) // already-available check
      .mockReturnValue(true); // final check
    const r2Service = {
      fileExists: jest.fn(),
      listAllKeys: jest.fn(),
      getSignedUrl: jest.fn(),
    } as any;
    const stream = new SongStreamService(
      {} as any,
      r2Service,
      { get: () => 'local' } as any,
    );
    streamServices.push(stream);
    const existing = {
      id: 'song-id',
      youtubeId: 'vid123',
      r2Key: 'songs/vid123.m4a',
    };
    const { service, songFilesService, songCatalogService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(existing),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      updateR2Key: jest.fn().mockResolvedValue({ ...existing, duration: 200 }),
    });
    (service as any).songStreamService = stream;

    await expect((service as any).processJob(JOB)).resolves.toBeUndefined();

    expect(songFilesService.downloadAudio).toHaveBeenCalledWith('vid123');
    expect(songCatalogService.create).not.toHaveBeenCalled();
    expect(r2Service.fileExists).not.toHaveBeenCalled();
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(r2Service.getSignedUrl).not.toHaveBeenCalled();
  });
});

describe('SongProcessorService retry after failure', () => {
  it('GET status reports failed until a new POST clears it and queues again', async () => {
    const { service } = createService({
      // Keep the background job quiet: file already exists so it exits early.
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
    });
    (service as any).failedJobs.add('vid123');

    expect(service.getQueueStatus('vid123')).toEqual({ status: 'failed' });

    const res = await service.handle(JOB as any);

    expect(res.status).toBe('active');
    expect(service.getQueueStatus('vid123').status).toBe('active');
  });

  it('does not queue duplicates for active or waiting videos', async () => {
    const { service } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
    });
    const first = await service.handle(JOB as any);
    expect(first.status).toBe('active');

    const again = await service.handle(JOB as any);
    expect(again.status).toBe('active');
    expect((service as any).queue).toHaveLength(1);
  });
});

describe('isUniqueViolation', () => {
  it.each([
    ['driver code', { code: '23505' }, true],
    ['driver message', { message: 'duplicate key value x' }, true],
    [
      'drizzle-wrapped cause',
      new DrizzleQueryError('q', [], pgError('23505', 'duplicate key value')),
      true,
    ],
    ['deeply nested cause', { cause: { cause: { code: '23505' } } }, true],
    ['other code', { code: '23503', message: 'fk' }, false],
    ['plain error', new Error('boom'), false],
    ['null', null, false],
    ['string', '23505', false],
  ])('%s -> %s', (_label, error, expected) => {
    expect(isUniqueViolation(error)).toBe(expected);
  });

  it('survives a cyclic cause chain', () => {
    const cyclic: any = { message: 'loop' };
    cyclic.cause = cyclic;
    expect(isUniqueViolation(cyclic)).toBe(false);
  });
});
