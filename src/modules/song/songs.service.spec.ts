import { HttpStatus } from '@nestjs/common';
import { localSongFileExists } from '../../infrastructure/storage/local-storage';
import { SongStreamService } from './song-stream.service';
import { SongsService } from './songs.service';

jest.mock('../../infrastructure/storage/local-storage', () => ({
  localSongFileExists: jest.fn(),
  parseLocalR2Key: jest.fn(),
}));

jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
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
    trackKey: null,
    artists: [{ id: 'a1', name: 'Artist' }],
    ...overrides,
  } as any;
}

function createService(overrides: any = {}) {
  const songCatalogService = {
    findById: jest.fn(),
    findByExternalOrTrackKey: jest.fn().mockResolvedValue(null),
    findByNormalizedTrackArtist: jest.fn().mockResolvedValue(null),
    findByYoutubeId: jest.fn().mockResolvedValue(null),
    updateSong: jest.fn(),
    ...overrides.songCatalogService,
  } as any;
  const songJobsService = {
    clearFailure: jest.fn(),
    createProcessJob: jest.fn().mockResolvedValue({ youtubeId: 'yt123' }),
    createReplaceJob: jest.fn(),
    getBusyJobByNames: jest.fn().mockReturnValue(null),
    getMismatchedIds: jest.fn().mockReturnValue(new Set()),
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
  const lyricsService = {
    deleteForSong: jest.fn().mockResolvedValue(undefined),
  } as any;

  const service = new SongsService(
    songCatalogService,
    songJobsService,
    songStreamService,
    youtubeResolverService,
    artistService,
    lyricsService,
  );
  return { service, songCatalogService, songJobsService, songStreamService, youtubeResolverService, artistService, lyricsService };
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
    songCatalogService.findByExternalOrTrackKey.mockResolvedValue(makeSong());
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

describe('SongsService metadata sync lyrics invalidation', () => {
  it('deletes cached lyrics when the trusted source renames the song', async () => {
    const { service, songCatalogService, songStreamService, lyricsService } =
      createService();
    songCatalogService.findByExternalOrTrackKey.mockResolvedValue(makeSong());
    songCatalogService.updateSong.mockResolvedValue(
      makeSong({ trackName: 'Renamed' }),
    );
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.play({
      trackName: 'Renamed',
      artistName: 'Artist',
      externalId: 'ext-1',
    } as any);

    expect(res.type).toBe('ready');
    expect(lyricsService.deleteForSong).toHaveBeenCalledTimes(1);
    expect(lyricsService.deleteForSong).toHaveBeenCalledWith('song-id-1');
  });

  it('deletes cached lyrics when the trusted source changes artists', async () => {
    const { service, songCatalogService, songStreamService, lyricsService } =
      createService();
    songCatalogService.findByExternalOrTrackKey.mockResolvedValue(makeSong());
    songCatalogService.updateSong.mockResolvedValue(makeSong());
    songCatalogService.findById.mockResolvedValue(
      makeSong({ artists: [{ id: 'a2', name: 'Other Artist' }] }),
    );
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.play({
      trackName: 'Track',
      artistName: 'Other Artist',
      externalId: 'ext-1',
    } as any);

    expect(res.type).toBe('ready');
    expect(lyricsService.deleteForSong).toHaveBeenCalledTimes(1);
    expect(lyricsService.deleteForSong).toHaveBeenCalledWith('song-id-1');
  });

  it('keeps cached lyrics when trusted metadata matches the stored song', async () => {
    const { service, songCatalogService, songStreamService, lyricsService } =
      createService();
    songCatalogService.findByExternalOrTrackKey.mockResolvedValue(makeSong());
    songCatalogService.updateSong.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.play({
      trackName: 'Track',
      artistName: 'Artist',
      externalId: 'ext-1',
    } as any);

    expect(res.type).toBe('ready');
    expect(lyricsService.deleteForSong).not.toHaveBeenCalled();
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

describe('SongsService.play Path D matcher wiring', () => {
  function pathDSetup() {
    const ctx = createService();
    ctx.youtubeResolverService.resolveFromTrackAndArtist.mockResolvedValue({
      youtubeId: 'yt999',
      youtubeTitle: 'Tum Hi Ho - Arijit Singh',
      duration: 300,
      albumName: 'YTM Album',
      matchSource: 'ytm_search',
    });
    return ctx;
  }

  it('skips Path C when normalized keys are empty', async () => {
    const { service, songCatalogService, songJobsService } = pathDSetup();

    const res = await service.play({
      trackName: '(...)',
      artistName: '[...]',
      trackKey: 'k',
    } as any);

    expect(res.type).toBe('job');
    expect(
      songCatalogService.findByNormalizedTrackArtist,
    ).not.toHaveBeenCalled();
    expect(songJobsService.createProcessJob).toHaveBeenCalledTimes(1);
  });

  it('passes expectations plus mismatched ids and prefers dto metadata', async () => {
    const { service, songJobsService, youtubeResolverService } = pathDSetup();
    songJobsService.getMismatchedIds.mockReturnValue(new Set(['bad1']));

    await service.play({
      trackName: 'Tum Hi Ho',
      artistName: 'Arijit Singh',
      trackKey: 'k',
      duration: 262,
      albumName: 'Aashiqui 2',
    } as any);

    expect(
      youtubeResolverService.resolveFromTrackAndArtist,
    ).toHaveBeenCalledWith('Tum Hi Ho', 'Arijit Singh', {
      expectedDurationSec: 262,
      albumName: 'Aashiqui 2',
      excludeYoutubeIds: new Set(['bad1']),
    });
    expect(songJobsService.createProcessJob.mock.calls[0][0]).toMatchObject({
      youtubeId: 'yt999',
      albumName: 'Aashiqui 2',
      sourceDuration: 262,
      matchSource: 'ytm_search',
    });
  });

  it('falls back to YTM album/duration when the dto lacks them', async () => {
    const { service, songJobsService, youtubeResolverService } = pathDSetup();

    await service.play({
      trackName: 'Tum Hi Ho',
      artistName: 'Arijit Singh',
      trackKey: 'k',
    } as any);

    expect(
      youtubeResolverService.resolveFromTrackAndArtist,
    ).toHaveBeenCalledWith('Tum Hi Ho', 'Arijit Singh', {
      expectedDurationSec: undefined,
      albumName: undefined,
      excludeYoutubeIds: new Set(),
    });
    expect(songJobsService.createProcessJob.mock.calls[0][0]).toMatchObject({
      albumName: 'YTM Album',
      sourceDuration: 300,
      matchSource: 'ytm_search',
    });
  });

  it('rounds fractional durations to whole seconds', async () => {
    const { service, songJobsService, youtubeResolverService } = pathDSetup();

    await service.play({
      trackName: 'Tum Hi Ho',
      artistName: 'Arijit Singh',
      trackKey: 'k',
      duration: 262.7,
    } as any);

    const opts =
      youtubeResolverService.resolveFromTrackAndArtist.mock.calls[0][2];
    expect(opts.expectedDurationSec).toBe(263);
    expect(
      songJobsService.createProcessJob.mock.calls[0][0].sourceDuration,
    ).toBe(263);
  });

  it('rounds a fractional YTM duration for sourceDuration', async () => {
    const { service, songJobsService, youtubeResolverService } = pathDSetup();
    youtubeResolverService.resolveFromTrackAndArtist.mockResolvedValue({
      youtubeId: 'yt999',
      youtubeTitle: 'T',
      duration: 300.4,
      matchSource: 'ytm_search',
    });

    await service.play({
      trackName: 'T',
      artistName: 'A',
      trackKey: 'k',
    } as any);

    expect(
      songJobsService.createProcessJob.mock.calls[0][0].sourceDuration,
    ).toBe(300);
  });

  it.each([[NaN], [3], [99999]])(
    'ignores garbage duration %p',
    async (duration) => {
      const { service, songJobsService, youtubeResolverService } = pathDSetup();

      await service.play({
        trackName: 'Tum Hi Ho',
        artistName: 'Arijit Singh',
        trackKey: 'k',
        duration,
      } as any);

      const opts =
        youtubeResolverService.resolveFromTrackAndArtist.mock.calls[0][2];
      expect(opts.expectedDurationSec).toBeUndefined();
      expect(
        songJobsService.createProcessJob.mock.calls[0][0].sourceDuration,
      ).toBe(300);
    },
  );
});

describe('SongsService.play youtubeId hint', () => {
  const HINT = 'hint9999999';

  it('A2 returns the existing row for a known youtubeId', async () => {
    const { service, songCatalogService, youtubeResolverService } =
      createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    (service as any).songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.play({
      trackName: 'Tum Hi Ho',
      artistName: 'Arijit Singh',
      trackKey: 'k',
      youtubeId: HINT,
    } as any);

    expect(songCatalogService.findByYoutubeId).toHaveBeenCalledWith(HINT);
    expect(
      youtubeResolverService.resolveFromTrackAndArtist,
    ).not.toHaveBeenCalled();
    expect(res.type).toBe('ready');
  });

  it('hint with no existing row skips the resolver via ytm_hint', async () => {
    const {
      service,
      songCatalogService,
      songJobsService,
      youtubeResolverService,
    } = createService();

    await service.play({
      trackName: 'Tum Hi Ho',
      artistName: 'Arijit Singh',
      trackKey: 'k',
      youtubeId: HINT,
      duration: 262,
      albumName: 'Aashiqui 2',
    } as any);

    expect(songCatalogService.findByYoutubeId).toHaveBeenCalledWith(HINT);
    expect(
      youtubeResolverService.resolveFromTrackAndArtist,
    ).not.toHaveBeenCalled();
    expect(songJobsService.createProcessJob).toHaveBeenCalledTimes(1);
    expect(songJobsService.createProcessJob.mock.calls[0][0]).toMatchObject({
      youtubeId: HINT,
      youtubeTitle: 'Tum Hi Ho',
      matchSource: 'ytm_hint',
      sourceDuration: 262,
      albumName: 'Aashiqui 2',
    });
  });

  it('A2 hint hit leaves mismatched catalog metadata untouched', async () => {
    const { service, songCatalogService, youtubeResolverService } =
      createService();
    const artistService = (service as any).artistService;
    songCatalogService.findByYoutubeId.mockResolvedValue(
      makeSong({ trackName: 'Stored Track' }),
    );
    (service as any).songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.play({
      trackName: 'Hint Track',
      artistName: 'Hint Artist',
      externalId: 'ext-new',
      trackKey: 'k',
      youtubeId: HINT,
    } as any);

    expect(res.type).toBe('ready');
    expect(songCatalogService.updateSong).not.toHaveBeenCalled();
    expect(artistService.syncSongArtists).not.toHaveBeenCalled();
    expect(
      youtubeResolverService.resolveFromTrackAndArtist,
    ).not.toHaveBeenCalled();
    expect((res as any).song.trackName).toBe('Stored Track');
    expect((res as any).song.externalId).toBeNull();
  });

  it('A2 hint hit does not overwrite the stored image', async () => {
    const { service, songCatalogService } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(
      makeSong({ image: 'stored.png' }),
    );
    (service as any).songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.play({
      trackName: 'Tum Hi Ho',
      artistName: 'Arijit Singh',
      trackKey: 'k',
      youtubeId: HINT,
      image: 'https://ytm/thumb.png',
    } as any);

    expect(res.type).toBe('ready');
    expect(songCatalogService.updateSong).not.toHaveBeenCalled();
    expect((res as any).song.image).toBe('stored.png');
  });

  it('ignores a hint in the mismatched set and calls the resolver', async () => {
    const {
      service,
      songCatalogService,
      songJobsService,
      youtubeResolverService,
    } = createService();
    songJobsService.getMismatchedIds.mockReturnValue(new Set([HINT]));
    youtubeResolverService.resolveFromTrackAndArtist.mockResolvedValue({
      youtubeId: 'yt999',
      youtubeTitle: 'Tum Hi Ho - Arijit Singh',
      matchSource: 'ytm_search',
    });

    await service.play({
      trackName: 'Tum Hi Ho',
      artistName: 'Arijit Singh',
      trackKey: 'k',
      youtubeId: HINT,
    } as any);

    expect(songCatalogService.findByYoutubeId).not.toHaveBeenCalledWith(HINT);
    expect(
      youtubeResolverService.resolveFromTrackAndArtist,
    ).toHaveBeenCalledTimes(1);
    const opts =
      youtubeResolverService.resolveFromTrackAndArtist.mock.calls[0][2];
    expect(opts.excludeYoutubeIds).toEqual(new Set([HINT]));
    expect(songJobsService.createProcessJob.mock.calls[0][0]).toMatchObject({
      youtubeId: 'yt999',
      matchSource: 'ytm_search',
    });
  });

  it('hint plus Path C hit returns the existing row without duplicating', async () => {
    const {
      service,
      songCatalogService,
      songJobsService,
      youtubeResolverService,
    } = createService();
    songCatalogService.findByNormalizedTrackArtist.mockResolvedValue(
      makeSong(),
    );
    (service as any).songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.play({
      trackName: 'Tum Hi Ho',
      artistName: 'Arijit Singh',
      trackKey: 'k',
      youtubeId: HINT,
    } as any);

    expect(res.type).toBe('ready');
    expect((res as any).song.youtubeId).toBe('yt123');
    expect(
      youtubeResolverService.resolveFromTrackAndArtist,
    ).not.toHaveBeenCalled();
    expect(songJobsService.createProcessJob).not.toHaveBeenCalled();
  });
});

describe('SongsService.correctSong', () => {
  const NEW_ID = 'newvideo123';

  it('400s when the url is not a YouTube link', async () => {
    const { service } = createService();

    const error = await service
      .correctSong('song-id-1', 'https://example.com/nope')
      .catch((err) => err);

    expect(error.status).toBe(400);
    expect(error.message).toBe("That doesn't look like a YouTube link.");
  });

  it('404s when the song does not exist', async () => {
    const { service, songCatalogService } = createService();
    songCatalogService.findById.mockResolvedValue(null);

    const error = await service
      .correctSong('missing-id', `https://youtu.be/${NEW_ID}`)
      .catch((err) => err);

    expect(error.status).toBe(404);
  });

  it('returns changed false when the link matches the current video', async () => {
    const { service, songCatalogService, songJobsService, lyricsService } =
      createService();
    songCatalogService.findById.mockResolvedValue(
      makeSong({ youtubeId: 'yt123456789' }),
    );

    const res = await service.correctSong(
      'song-id-1',
      'https://www.youtube.com/watch?v=yt123456789',
    );

    expect(res).toEqual({ changed: false });
    expect(songCatalogService.findByYoutubeId).not.toHaveBeenCalled();
    expect(songJobsService.createReplaceJob).not.toHaveBeenCalled();
    expect(lyricsService.deleteForSong).not.toHaveBeenCalled();
  });

  it('409s with existingSongId when another row uses the video', async () => {
    const { service, songCatalogService, songJobsService } = createService();
    songCatalogService.findById.mockResolvedValue(makeSong());
    songCatalogService.findByYoutubeId.mockResolvedValue(
      makeSong({ id: 'other-song-id' }),
    );

    const error = await service
      .correctSong('song-id-1', `https://youtu.be/${NEW_ID}`)
      .catch((err) => err);

    expect(error.status).toBe(409);
    expect(error.getResponse()).toEqual({
      message: 'Another song already uses this video.',
      existingSongId: 'other-song-id',
    });
    expect(songJobsService.createReplaceJob).not.toHaveBeenCalled();
  });

  it('queues a replace job and returns the job contract', async () => {
    const { service, songCatalogService, songJobsService, lyricsService } =
      createService();
    const song = makeSong();
    songCatalogService.findById.mockResolvedValue(song);
    songCatalogService.findByYoutubeId.mockResolvedValue(null);
    songJobsService.createReplaceJob.mockResolvedValue({ youtubeId: NEW_ID });

    const res = await service.correctSong(
      'song-id-1',
      `https://youtu.be/${NEW_ID}?si=abc`,
    );

    expect(songJobsService.createReplaceJob).toHaveBeenCalledWith(song, NEW_ID);
    expect(lyricsService.deleteForSong).toHaveBeenCalledWith('song-id-1');
    expect(res).toEqual({ changed: true, type: 'job', jobId: NEW_ID });
  });
});
