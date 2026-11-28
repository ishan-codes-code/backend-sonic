import { HttpStatus } from '@nestjs/common';
import { localSongFileExists } from '../../infrastructure/storage/local-storage';
import { PlaylistService } from './playlist.service';

jest.mock('../../infrastructure/storage/local-storage', () => ({
  localSongFileExists: jest.fn(),
  parseLocalR2Key: jest.fn(),
  getLocalMusicDir: jest.fn(),
}));

function makeDbSong(youtubeId: string, r2Key: string, overrides: any = {}) {
  return {
    id: `song-${youtubeId}`,
    youtubeId,
    r2Key,
    trackName: `Track ${youtubeId}`,
    normalizedTrackName: `track ${youtubeId}`,
    youtubeTitle: `Track ${youtubeId}`,
    albumName: null,
    duration: 180,
    image: null,
    externalId: null,
    lastfmId: null,
    createdAt: new Date('2024-01-01'),
    artists: [{ artist: { id: `a-${youtubeId}`, name: 'Artist' } }],
    ...overrides,
  };
}

function makePlaylist(songs: any[]) {
  return {
    id: 'playlist-1',
    name: 'P',
    description: null,
    isPublic: false,
    isSystem: false,
    thumbnailUrl: [],
    createdAt: new Date('2024-01-01'),
    updatedAt: new Date('2024-01-01'),
    user: { id: 'user-1', name: 'U', email: 'u@test.com' },
    songs: songs.map((song, i) => ({ position: i, song })),
  };
}

function createService(opts: { storageMode?: string } = {}, overrides: any = {}) {
  const db = {
    query: { playlist: { findFirst: jest.fn() } },
    ...overrides.db,
  } as any;
  const playlistRepository = {} as any;
  const playbackSessionService = {
    getOrCreatePlaybackToken: jest.fn().mockResolvedValue('token'),
    ...overrides.playbackSessionService,
  } as any;
  const songJobsService = {
    clearFailure: jest.fn(),
    createProcessJob: jest.fn().mockResolvedValue({ youtubeId: 'x' }),
    ...overrides.songJobsService,
  } as any;
  const r2Service = {
    listAllKeys: jest.fn(),
    fileExists: jest.fn(),
    ...overrides.r2Service,
  } as any;
  const configService = {
    get: (key: string) =>
      key === 'STORAGE_MODE' ? opts.storageMode : undefined,
  } as any;

  const service = new PlaylistService(
    db,
    playlistRepository,
    playbackSessionService,
    songJobsService,
    r2Service,
    configService,
  );
  return { service, db, songJobsService, r2Service };
}

describe('PlaylistService R2 listing', () => {
  it('uses one prefix listing (no HeadObject per track) and marks missing tracks', async () => {
    const { service, db, songJobsService, r2Service } = createService({ storageMode: 'r2' });
    db.query.playlist.findFirst.mockResolvedValue(
      makePlaylist([
        makeDbSong('aaa', 'songs/aaa.m4a'),
        makeDbSong('bbb', 'songs/bbb.m4a'),
      ]),
    );
    // Simulates a complete multi-page listing already merged by R2Service.
    r2Service.listAllKeys.mockResolvedValue(new Set(['songs/aaa.m4a']));

    const res = await service.getPlaylistWithSongs('user-1', 'playlist-1', 'dev-1');

    expect(r2Service.listAllKeys).toHaveBeenCalledTimes(1);
    expect(r2Service.listAllKeys).toHaveBeenCalledWith('songs/');
    expect(r2Service.fileExists).not.toHaveBeenCalled();

    expect(res.tracks).toHaveLength(2);
    // Existing track keeps its stream URL and has no jobId.
    expect(res.tracks[0].streamUrl).not.toBe('');
    expect(res.tracks[0].jobId).toBeUndefined();
    // Missing track matches the retry shape: empty URL, jobId, download started.
    expect(res.tracks[1].streamUrl).toBe('');
    expect(res.tracks[1].jobId).toBe('bbb');
    expect(songJobsService.clearFailure).toHaveBeenCalledWith('bbb');
    expect(songJobsService.createProcessJob).toHaveBeenCalledTimes(1);
    expect(songJobsService.createProcessJob.mock.calls[0][0].youtubeId).toBe('bbb');
  });

  it('returns a clear error and starts no downloads when listing fails', async () => {
    const { service, db, songJobsService, r2Service } = createService({ storageMode: 'r2' });
    db.query.playlist.findFirst.mockResolvedValue(
      makePlaylist([makeDbSong('aaa', 'songs/aaa.m4a')]),
    );
    r2Service.listAllKeys.mockRejectedValue(new Error('R2 list 500'));

    const err = await service
      .getPlaylistWithSongs('user-1', 'playlist-1', 'dev-1')
      .catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(String(err.message)).not.toMatch(/R2 list 500/);
    expect(songJobsService.clearFailure).not.toHaveBeenCalled();
    expect(songJobsService.createProcessJob).not.toHaveBeenCalled();
  });

  it('an empty playlist makes no storage calls', async () => {
    const { service, db, songJobsService, r2Service } = createService({ storageMode: 'r2' });
    db.query.playlist.findFirst.mockResolvedValue(makePlaylist([]));

    const res = await service.getPlaylistWithSongs('user-1', 'playlist-1', 'dev-1');

    expect(res.tracks).toEqual([]);
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(r2Service.fileExists).not.toHaveBeenCalled();
    expect(songJobsService.createProcessJob).not.toHaveBeenCalled();
  });
});

describe('PlaylistService local mode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('checks disk per track and marks missing tracks without R2 calls', async () => {
    const { service, db, songJobsService, r2Service } = createService({ storageMode: 'local' });
    db.query.playlist.findFirst.mockResolvedValue(
      makePlaylist([
        makeDbSong('aaa', 'songs/aaa.m4a'),
        makeDbSong('bbb', 'songs/bbb.m4a'),
      ]),
    );
    (localSongFileExists as jest.Mock).mockImplementation(
      (key: string) => key === 'songs/aaa.m4a',
    );

    const res = await service.getPlaylistWithSongs(
      'user-1',
      'playlist-1',
      'dev-1',
      'http://phone:3000',
    );

    expect(localSongFileExists).toHaveBeenCalledWith('songs/aaa.m4a');
    expect(localSongFileExists).toHaveBeenCalledWith('songs/bbb.m4a');
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(r2Service.fileExists).not.toHaveBeenCalled();

    expect(res.tracks).toHaveLength(2);
    expect(res.tracks[0].streamUrl).not.toBe('');
    expect(res.tracks[0].jobId).toBeUndefined();
    expect(res.tracks[1].streamUrl).toBe('');
    expect(res.tracks[1].jobId).toBe('bbb');
    expect(songJobsService.clearFailure).toHaveBeenCalledWith('bbb');
    expect(songJobsService.createProcessJob).toHaveBeenCalledTimes(1);
  });

  it('an empty playlist makes no storage calls', async () => {
    const { service, db, songJobsService, r2Service } = createService({ storageMode: 'local' });
    db.query.playlist.findFirst.mockResolvedValue(makePlaylist([]));

    const res = await service.getPlaylistWithSongs(
      'user-1',
      'playlist-1',
      'dev-1',
      'http://phone:3000',
    );

    expect(res.tracks).toEqual([]);
    expect(localSongFileExists).not.toHaveBeenCalled();
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(songJobsService.createProcessJob).not.toHaveBeenCalled();
  });
});
