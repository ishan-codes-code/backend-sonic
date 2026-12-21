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
    trackKey: null,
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
    update: jest.fn(),
    insert: jest.fn(),
    ...overrides.db,
  } as any;
  const playlistRepository = {
    ...(overrides.playlistRepository ?? {}),
  } as any;
  const playbackSessionService = {
    getOrCreatePlaybackToken: jest.fn().mockResolvedValue('token'),
    ...overrides.playbackSessionService,
  } as any;
  const sharingService = {
    publish: jest.fn().mockResolvedValue(undefined),
    syncNow: jest.fn().mockResolvedValue(undefined),
    scheduleSync: jest.fn(),
    cancelScheduledSync: jest.fn(),
    revokePlaylistShare: jest.fn().mockResolvedValue(undefined),
    handleDeletedShare: jest.fn().mockResolvedValue(undefined),
    fetchPreview: jest.fn(),
    saveSharedPlaylist: jest.fn(),
    ...overrides.sharingService,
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
    r2Service,
    configService,
    sharingService,
  );
  return { service, db, sharingService, r2Service, playlistRepository };
}

function makeInsertChain(result: any[] = []) {
  const chain: any = {};
  const self = () => chain;
  chain.values = jest.fn(self);
  chain.onConflictDoNothing = jest.fn(self);
  chain.returning = jest.fn().mockResolvedValue(result);
  chain.then = (onFulfilled?: any, onRejected?: any) =>
    Promise.resolve(result).then(onFulfilled, onRejected);
  return chain;
}

function makeUpdateChain(result: any[] = []) {
  const chain: any = {};
  const self = () => chain;
  chain.set = jest.fn(self);
  chain.where = jest.fn(self);
  chain.returning = jest.fn().mockResolvedValue(result);
  return chain;
}

describe('PlaylistService R2 listing', () => {
  it('uses one prefix listing (no HeadObject per track) and marks missing tracks', async () => {
    const { service, db, sharingService, r2Service } = createService({ storageMode: 'r2' });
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
    // Missing track: empty URL + jobId, but NO download is started on load.
    expect(res.tracks[1].streamUrl).toBe('');
    expect(res.tracks[1].jobId).toBe('bbb');
    expect(sharingService.publish).not.toHaveBeenCalled();
    expect(sharingService.syncNow).not.toHaveBeenCalled();
  });

  it('returns a clear error and starts no downloads when listing fails', async () => {
    const { service, db, sharingService, r2Service } = createService({ storageMode: 'r2' });
    db.query.playlist.findFirst.mockResolvedValue(
      makePlaylist([makeDbSong('aaa', 'songs/aaa.m4a')]),
    );
    r2Service.listAllKeys.mockRejectedValue(new Error('R2 list 500'));

    const err = await service
      .getPlaylistWithSongs('user-1', 'playlist-1', 'dev-1')
      .catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(String(err.message)).not.toMatch(/R2 list 500/);
    expect(sharingService.publish).not.toHaveBeenCalled();
    expect(sharingService.syncNow).not.toHaveBeenCalled();
  });

  it('an empty playlist makes no storage calls', async () => {
    const { service, db, sharingService, r2Service } = createService({ storageMode: 'r2' });
    db.query.playlist.findFirst.mockResolvedValue(makePlaylist([]));

    const res = await service.getPlaylistWithSongs('user-1', 'playlist-1', 'dev-1');

    expect(res.tracks).toEqual([]);
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(r2Service.fileExists).not.toHaveBeenCalled();
    expect(sharingService.publish).not.toHaveBeenCalled();
  });
});

describe('PlaylistService local mode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('checks disk per track and marks missing tracks without R2 calls', async () => {
    const { service, db, sharingService, r2Service } = createService({ storageMode: 'local' });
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
    expect(sharingService.publish).not.toHaveBeenCalled();
    expect(sharingService.syncNow).not.toHaveBeenCalled();
  });

  it('an empty playlist makes no storage calls', async () => {
    const { service, db, sharingService, r2Service } = createService({ storageMode: 'local' });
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
    expect(sharingService.publish).not.toHaveBeenCalled();
  });
});

describe('PlaylistService sharing toggle', () => {
  const existingPrivate = {
    id: 'playlist-1',
    name: 'P',
    description: null,
    isPublic: false,
    isSystem: false,
    shareId: null,
    shareSecret: null,
    sharePending: false,
  };

  it('PATCH isPublic=true publishes and never returns the secret', async () => {
    const { service, db, sharingService } = createService();
    const refreshed = {
      ...existingPrivate,
      isPublic: true,
      shareId: 'AbC123xYz9',
      shareSecret: 's3cr3t-value',
    };
    db.query.playlist.findFirst
      .mockResolvedValueOnce(existingPrivate)
      .mockResolvedValueOnce(refreshed);
    db.update.mockReturnValue(
      makeUpdateChain([{ ...existingPrivate, name: 'Renamed' }]),
    );

    const res: any = await service.updatePlaylist('user-1', 'playlist-1', {
      name: 'Renamed',
      isPublic: true,
    });

    expect(sharingService.publish).toHaveBeenCalledWith('playlist-1');
    expect(res.isPublic).toBe(true);
    expect(res.shareId).toBe('AbC123xYz9');
    expect(res.shareSecret).toBeUndefined();
  });

  it('PATCH isPublic=true propagates a publish failure and sets no public flag', async () => {
    const { service, db, sharingService } = createService();
    db.query.playlist.findFirst.mockResolvedValueOnce(existingPrivate);
    const updateChain = makeUpdateChain([existingPrivate]);
    db.update.mockReturnValue(updateChain);
    sharingService.publish.mockRejectedValueOnce(
      new Error('SHARING_UNAVAILABLE'),
    );

    await expect(
      service.updatePlaylist('user-1', 'playlist-1', { isPublic: true }),
    ).rejects.toThrow('SHARING_UNAVAILABLE');
    // The only DB write was the (empty) field update; isPublic was never set.
    expect(updateChain.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ isPublic: true }),
    );
    expect(sharingService.publish).toHaveBeenCalledWith('playlist-1');
  });

  it('deletes the playlist cache again after publish completes', async () => {
    const { service, db, sharingService } = createService();
    db.query.playlist.findFirst
      .mockResolvedValueOnce(existingPrivate)
      .mockResolvedValueOnce({
        ...existingPrivate,
        isPublic: true,
        shareId: 'AbC123xYz9',
        shareSecret: 's3cr3t-value',
      });
    db.update.mockReturnValue(makeUpdateChain([existingPrivate]));
    // Simulate a load racing the publish and re-caching a stale snapshot.
    sharingService.publish.mockImplementation(async () => {
      (service as any).playlistCache.set('playlist-1', { stale: true });
    });

    await service.updatePlaylist('user-1', 'playlist-1', { isPublic: true });

    expect((service as any).playlistCache.has('playlist-1')).toBe(false);
  });

  it('edit while public schedules a debounced sync and drops the cache', async () => {
    const { service, db, sharingService } = createService();
    const existingPublic = {
      ...existingPrivate,
      isPublic: true,
      shareId: 'AbC123xYz9',
      shareSecret: 's3cr3t-value',
    };
    db.query.playlist.findFirst.mockResolvedValueOnce(existingPublic);
    db.update.mockReturnValue(
      makeUpdateChain([{ ...existingPublic, name: 'Renamed' }]),
    );
    (service as any).playlistCache.set('playlist-1', { stale: true });

    await service.updatePlaylist('user-1', 'playlist-1', { name: 'Renamed' });

    expect(sharingService.scheduleSync).toHaveBeenCalledWith(
      'playlist-1',
      expect.any(Function),
    );
    expect(sharingService.syncNow).not.toHaveBeenCalled();
    expect((service as any).playlistCache.has('playlist-1')).toBe(false);

    // A read can repopulate the cache before the sync settles (e.g. a
    // PUT 404 -> POST replaces the share id); settling must drop it.
    (service as any).playlistCache.set('playlist-1', { stale: true });
    const onSettled = sharingService.scheduleSync.mock.calls[0][1];
    onSettled();
    expect((service as any).playlistCache.has('playlist-1')).toBe(false);
  });

  it('unpublish commits sharePending=true before calling revoke', async () => {
    const events: string[] = [];
    const { service, db, sharingService } = createService();
    const existingPublic = {
      ...existingPrivate,
      isPublic: true,
      shareId: 'AbC123xYz9',
      shareSecret: 's3cr3t-value',
    };
    db.query.playlist.findFirst.mockResolvedValueOnce(existingPublic);
    const chain = makeUpdateChain([
      { ...existingPublic, isPublic: false, sharePending: true },
    ]);
    chain.set.mockImplementation(() => {
      events.push('db-update');
      return chain;
    });
    db.update.mockReturnValue(chain);
    sharingService.revokePlaylistShare.mockImplementation(async () => {
      events.push('revoke');
    });

    await service.updatePlaylist('user-1', 'playlist-1', { isPublic: false });

    expect(chain.set).toHaveBeenCalledWith({
      isPublic: false,
      sharePending: true,
    });
    expect(events).toEqual(['db-update', 'revoke']);
  });

  it('rename while public commits sharePending=true before scheduleSync', async () => {
    const events: string[] = [];
    const { service, db, sharingService } = createService();
    const existingPublic = {
      ...existingPrivate,
      isPublic: true,
      shareId: 'AbC123xYz9',
      shareSecret: 's3cr3t-value',
    };
    db.query.playlist.findFirst.mockResolvedValueOnce(existingPublic);
    const chain = makeUpdateChain([
      { ...existingPublic, name: 'Renamed', sharePending: true },
    ]);
    chain.set.mockImplementation(() => {
      events.push('db-update');
      return chain;
    });
    db.update.mockReturnValue(chain);
    sharingService.scheduleSync.mockImplementation(() => {
      events.push('schedule');
    });

    await service.updatePlaylist('user-1', 'playlist-1', { name: 'Renamed' });

    expect(chain.set).toHaveBeenCalledWith({
      name: 'Renamed',
      sharePending: true,
    });
    expect(events).toEqual(['db-update', 'schedule']);
  });

  it('PATCH isPublic=true on Favorites publishes like any playlist', async () => {
    const { service, db, sharingService } = createService();
    const existingFavorites = {
      ...existingPrivate,
      isSystem: true,
      name: 'Favorites',
    };
    db.query.playlist.findFirst
      .mockResolvedValueOnce(existingFavorites)
      .mockResolvedValueOnce({
        ...existingFavorites,
        isPublic: true,
        shareId: 'AbC123xYz9',
        shareSecret: 's3cr3t-value',
      });
    db.update.mockReturnValue(makeUpdateChain([existingFavorites]));

    const res: any = await service.updatePlaylist('user-1', 'playlist-1', {
      isPublic: true,
    });

    expect(sharingService.publish).toHaveBeenCalledWith('playlist-1');
    expect(res.isPublic).toBe(true);
    expect(res.shareSecret).toBeUndefined();
  });

  it('PATCH description on Favorites is allowed', async () => {
    const { service, db, sharingService } = createService();
    const existingFavorites = {
      ...existingPrivate,
      isSystem: true,
      name: 'Favorites',
    };
    db.query.playlist.findFirst.mockResolvedValueOnce(existingFavorites);
    const chain = makeUpdateChain([
      { ...existingFavorites, description: 'new desc' },
    ]);
    db.update.mockReturnValue(chain);

    const res: any = await service.updatePlaylist('user-1', 'playlist-1', {
      description: 'new desc',
    });

    expect(chain.set).toHaveBeenCalledWith({ description: 'new desc' });
    expect(res.description).toBe('new desc');
    expect(res.shareSecret).toBeUndefined();
    expect(sharingService.publish).not.toHaveBeenCalled();
  });

  it('PATCH name on Favorites is rejected with 400', async () => {
    const { service, db, sharingService } = createService();
    db.query.playlist.findFirst.mockResolvedValueOnce({
      ...existingPrivate,
      isSystem: true,
      name: 'Favorites',
    });

    const err: any = await service
      .updatePlaylist('user-1', 'playlist-1', { name: 'Renamed' })
      .catch((e) => e);

    expect(err.status).toBe(400);
    expect(String(err.message)).toBe("Favorites can't be renamed");
    expect(sharingService.publish).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe('PlaylistService.addPlaylist', () => {
  it('always creates private and ignores dto.isPublic', async () => {
    const { service, db, sharingService } = createService();
    const insertChain = makeInsertChain([
      {
        id: 'pl-new',
        name: 'X',
        isPublic: false,
        shareId: null,
        shareSecret: 'strip-me',
      },
    ]);
    db.insert.mockReturnValue(insertChain);

    const res: any = await service.addPlaylist('user-1', {
      name: ' X ',
      isPublic: true,
    } as any);

    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'X', isPublic: false, isSystem: false }),
    );
    expect(sharingService.publish).not.toHaveBeenCalled();
    expect(res.data.isPublic).toBe(false);
    expect(res.data.shareSecret).toBeUndefined();
  });
});

describe('PlaylistService.deletePlaylist sharing', () => {
  const sharedPlaylist = {
    id: 'playlist-1',
    isSystem: false,
    isPublic: true,
    shareId: 'AbC123xYz9',
    shareSecret: 's3cr3t-value',
    thumbnailUrl: [],
  };

  it('inserts the durable revocation before deleting the row', async () => {
    const events: string[] = [];
    const { service, db, sharingService } = createService(
      {},
      {
        playlistRepository: {
          findByIdAndUserId: jest.fn(async () => sharedPlaylist),
          deletePlaylist: jest.fn(async () => {
            events.push('delete-row');
            return [sharedPlaylist];
          }),
        },
      },
    );
    const insertChain = makeInsertChain([]);
    insertChain.values.mockImplementation(() => {
      events.push('insert-revocation');
      return insertChain;
    });
    db.insert.mockReturnValue(insertChain);
    sharingService.handleDeletedShare.mockImplementation(async () => {
      events.push('remote-delete');
    });

    await service.deletePlaylist('user-1', 'playlist-1');

    expect(insertChain.values).toHaveBeenCalledWith({
      shareId: 'AbC123xYz9',
      shareSecret: 's3cr3t-value',
    });
    expect(events).toEqual(['insert-revocation', 'delete-row', 'remote-delete']);
  });

  it('aborts the delete with 500 when the revocation insert fails', async () => {
    const deleteRow = jest.fn(async () => [sharedPlaylist]);
    const { service, db, sharingService } = createService(
      {},
      {
        playlistRepository: {
          findByIdAndUserId: jest.fn(async () => sharedPlaylist),
          deletePlaylist: deleteRow,
        },
      },
    );
    const insertChain = makeInsertChain([]);
    insertChain.then = (_onFulfilled?: any, onRejected?: any) =>
      Promise.reject(
        Object.assign(new Error('db down'), { code: 'XX000' }),
      ).then(undefined, onRejected);
    db.insert.mockReturnValue(insertChain);

    const err: any = await service
      .deletePlaylist('user-1', 'playlist-1')
      .catch((e) => e);

    expect(err.status).toBe(500);
    expect(deleteRow).not.toHaveBeenCalled();
    expect(sharingService.handleDeletedShare).not.toHaveBeenCalled();
  });

  it('delete Favorites stays blocked', async () => {
    const deleteRow = jest.fn(async () => [
      { ...sharedPlaylist, isSystem: true },
    ]);
    const { service, db, sharingService } = createService(
      {},
      {
        playlistRepository: {
          findByIdAndUserId: jest.fn(async () => ({
            ...sharedPlaylist,
            isSystem: true,
            name: 'Favorites',
          })),
          deletePlaylist: deleteRow,
        },
      },
    );

    const err: any = await service
      .deletePlaylist('user-1', 'playlist-1')
      .catch((e) => e);

    expect(err.status).toBe(400);
    expect(String(err.message)).toMatch(/cannot be deleted/);
    expect(deleteRow).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(sharingService.handleDeletedShare).not.toHaveBeenCalled();
  });

  it('cancels any pending debounced sync', async () => {
    const { service, db, sharingService } = createService(
      {},
      {
        playlistRepository: {
          findByIdAndUserId: jest.fn(async () => sharedPlaylist),
          deletePlaylist: jest.fn(async () => [sharedPlaylist]),
        },
      },
    );
    db.insert.mockReturnValue(makeInsertChain([]));

    await service.deletePlaylist('user-1', 'playlist-1');

    expect(sharingService.cancelScheduledSync).toHaveBeenCalledWith(
      'playlist-1',
    );
  });
});

describe('PlaylistService song edits schedule debounced sync', () => {
  function songEditContext(isPublic: boolean) {
    const ctx = createService(
      {},
      {
        playlistRepository: {
          findByIdAndUserId: jest.fn(async () => ({
            id: 'playlist-1',
            isPublic,
            thumbnailUrl: [],
          })),
          removeSongFromPlaylist: jest.fn(async () => ({ id: 'ps-1' })),
        },
        db: {
          query: {
            playlist: { findFirst: jest.fn() },
            songs: { findFirst: jest.fn(async () => ({ image: null })) },
          },
          select: jest.fn(),
        },
      },
    );
    const selectChain: any = {};
    selectChain.from = jest.fn(() => selectChain);
    selectChain.where = jest.fn(() => Promise.resolve([{ maxPosition: 0 }]));
    (ctx.db.select as jest.Mock).mockReturnValue(selectChain);
    const updateChain = makeUpdateChain([]);
    ctx.db.update.mockReturnValue(updateChain);
    ctx.db.insert.mockReturnValue(makeInsertChain([]));
    return { ...ctx, updateChain };
  }

  it('add song while public commits pending and schedules a sync', async () => {
    const { service, sharingService, updateChain } = songEditContext(true);

    await service.addSongToPlaylist('user-1', {
      playlistId: 'playlist-1',
      songId: 'song-1',
    });

    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: true });
    expect(sharingService.scheduleSync).toHaveBeenCalledWith(
      'playlist-1',
      expect.any(Function),
    );
    expect(sharingService.syncNow).not.toHaveBeenCalled();

    (service as any).playlistCache.set('playlist-1', { stale: true });
    sharingService.scheduleSync.mock.calls[0][1]();
    expect((service as any).playlistCache.has('playlist-1')).toBe(false);
  });

  it('add song while private schedules nothing', async () => {
    const { service, sharingService } = songEditContext(false);

    await service.addSongToPlaylist('user-1', {
      playlistId: 'playlist-1',
      songId: 'song-1',
    });

    expect(sharingService.scheduleSync).not.toHaveBeenCalled();
    expect(sharingService.syncNow).not.toHaveBeenCalled();
  });

  it('remove song while public schedules a sync', async () => {
    const { service, sharingService } = songEditContext(true);

    await service.removeSongFromPlaylist('user-1', 'playlist-1', 'song-1');

    expect(sharingService.scheduleSync).toHaveBeenCalledWith(
      'playlist-1',
      expect.any(Function),
    );
    expect(sharingService.syncNow).not.toHaveBeenCalled();

    (service as any).playlistCache.set('playlist-1', { stale: true });
    sharingService.scheduleSync.mock.calls[0][1]();
    expect((service as any).playlistCache.has('playlist-1')).toBe(false);
  });
});
