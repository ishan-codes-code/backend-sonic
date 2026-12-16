import { HttpStatus } from '@nestjs/common';
import * as schema from '../../infrastructure/database/schema';
import {
  buildLocalR2Key,
  localSongFileExists,
  parseLocalR2Key,
} from '../../infrastructure/storage/local-storage';
import { SongCatalogService } from '../song/song-catalog.service';
import { ArtistService } from '../song/artist.service';
import {
  buildPlaceholderR2Key,
  buildSonicWebBody,
  isPlaceholderR2Key,
  SharingService,
} from './sharing.service';

const SHARE_ID = 'AbC123xYz9';
const SHARE_SECRET = 's3cr3t-value';
const YT_A = 'dQw4w9WgXcQ';
const YT_B = 'abcDEF12345';

function makeChain(result: any = []) {
  const chain: any = {};
  const self = () => chain;
  chain.from = jest.fn(self);
  chain.where = jest.fn(self);
  chain.set = jest.fn(self);
  chain.values = jest.fn(self);
  chain.onConflictDoNothing = jest.fn(self);
  chain.returning = jest.fn(() => Promise.resolve(result));
  chain.then = (onFulfilled?: any, onRejected?: any) =>
    Promise.resolve(result).then(onFulfilled, onRejected);
  return chain;
}

function loadedPlaylist(overrides: any = {}) {
  return {
    id: 'pl-1',
    name: 'Mix',
    description: 'desc',
    isPublic: false,
    isSystem: false,
    shareId: null,
    shareSecret: null,
    sharePending: false,
    songs: [
      {
        position: 0,
        song: {
          youtubeId: YT_A,
          trackName: 'Song One',
          albumName: 'Album',
          duration: 200,
          image: 'https://img.example/1.jpg',
          externalId: 'ext-1',
          artists: [
            { artist: { name: 'Artist A' } },
            { artist: { name: 'Artist B' } },
          ],
        },
      },
    ],
    ...overrides,
  };
}

function queueSelects(db: any, results: any[][]) {
  const chains = results.map((r) => makeChain(r));
  let index = 0;
  db.select.mockImplementation(() => chains[Math.min(index++, chains.length - 1)]);
  return chains;
}

function createService(opts: { syncDebounceMs?: string } = {}) {
  const db: any = {
    query: { playlist: { findFirst: jest.fn() } },
    select: jest.fn(),
    update: jest.fn(),
    insert: jest.fn(),
    delete: jest.fn(),
  };
  const httpService: any = {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  };
  const configService: any = {
    get: (key: string) => {
      if (key === 'SONIC_WEB_URL') return 'https://sonic.example/';
      if (key === 'SONIC_WEB_SYNC_DEBOUNCE_MS') return opts.syncDebounceMs;
      return undefined;
    },
  };
  const songCatalogService: any = {
    findByYoutubeId: jest.fn(),
  };
  const artistService: any = {
    linkArtistsToSong: jest.fn().mockResolvedValue(undefined),
    linkArtistsToSongs: jest.fn().mockResolvedValue(undefined),
  };

  const updateChain = makeChain([{ id: 'pl-1' }]);
  db.update.mockReturnValue(updateChain);

  const service = new SharingService(
    db,
    httpService,
    configService,
    songCatalogService,
    artistService,
  );
  return { service, db, httpService, songCatalogService, artistService, updateChain };
}

describe('SharingService.publish', () => {
  it('POSTs the snapshot and stores shareId/shareSecret/isPublic', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(loadedPlaylist());
    httpService.post.mockResolvedValue({
      status: 201,
      data: { id: SHARE_ID, secret: SHARE_SECRET },
    });

    await service.publish('pl-1');

    expect(httpService.post).toHaveBeenCalledTimes(1);
    const [url, body, config] = httpService.post.mock.calls[0];
    expect(url).toBe('https://sonic.example/api/playlists');
    expect(body).toEqual({
      name: 'Mix',
      description: 'desc',
      tracks: [
        {
          youtubeId: YT_A,
          trackName: 'Song One',
          artists: ['Artist A', 'Artist B'],
          albumName: 'Album',
          duration: 200,
          image: 'https://img.example/1.jpg',
          externalId: 'ext-1',
        },
      ],
    });
    expect(config.timeout).toBe(8000);
    expect(typeof config.validateStatus).toBe('function');
    expect(updateChain.set).toHaveBeenCalledWith({
      shareId: SHARE_ID,
      shareSecret: SHARE_SECRET,
      isPublic: true,
      sharePending: false,
    });
  });

  it('re-publishes with PUT so the same share id is reused', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({ shareId: SHARE_ID, shareSecret: SHARE_SECRET }),
    );
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    await service.publish('pl-1');

    expect(httpService.post).not.toHaveBeenCalled();
    expect(httpService.put).toHaveBeenCalledTimes(1);
    const [url, , config] = httpService.put.mock.calls[0];
    expect(url).toBe(`https://sonic.example/api/playlists/${SHARE_ID}`);
    expect(config.headers.authorization).toBe(`Bearer ${SHARE_SECRET}`);
    expect(updateChain.set).toHaveBeenCalledWith({
      isPublic: true,
      sharePending: false,
    });
  });

  it('falls back to POST when PUT returns 404', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({ shareId: SHARE_ID, shareSecret: SHARE_SECRET }),
    );
    httpService.put.mockResolvedValue({ status: 404, data: {} });
    httpService.post.mockResolvedValue({
      status: 201,
      data: { id: 'NewShare12', secret: 'new-secret' },
    });

    await service.publish('pl-1');

    expect(httpService.post).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith(
      expect.objectContaining({ shareId: 'NewShare12', isPublic: true }),
    );
  });

  it('maps sonic-web 503 to SHARING_UNAVAILABLE and stays private', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(loadedPlaylist());
    httpService.post.mockResolvedValue({
      status: 503,
      data: { error: 'sharing_unavailable' },
    });

    const err: any = await service.publish('pl-1').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(err.getResponse()).toEqual({
      message: 'Playlist sharing is temporarily unavailable. Try again later.',
      code: 'SHARING_UNAVAILABLE',
    });
    expect(updateChain.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ isPublic: true }),
    );
  });

  it('maps an unreachable sonic-web to SHARING_UNAVAILABLE and stays private', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(loadedPlaylist());
    httpService.post.mockRejectedValue(new Error('ECONNREFUSED'));

    const err: any = await service.publish('pl-1').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(err.getResponse().code).toBe('SHARING_UNAVAILABLE');
    expect(updateChain.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ isPublic: true }),
    );
  });

  it('maps 429 to SHARING_RATE_LIMITED', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(loadedPlaylist());
    httpService.post.mockResolvedValue({ status: 429, data: {} });

    const err: any = await service.publish('pl-1').catch((e) => e);

    expect(err.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(err.getResponse().code).toBe('SHARING_RATE_LIMITED');
  });

  it('rejects publishing with 0 songs before calling out', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(loadedPlaylist({ songs: [] }));

    const err: any = await service.publish('pl-1').catch((e) => e);

    expect(err.status).toBe(HttpStatus.BAD_REQUEST);
    expect(String(err.message)).toMatch(/at least one song/i);
    expect(httpService.post).not.toHaveBeenCalled();
    expect(httpService.put).not.toHaveBeenCalled();
  });

  it('publishes Favorites like any playlist', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({ isSystem: true, name: 'Favorites' }),
    );
    httpService.post.mockResolvedValue({
      status: 201,
      data: { id: SHARE_ID, secret: SHARE_SECRET },
    });

    await service.publish('pl-1');

    expect(httpService.post).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith({
      shareId: SHARE_ID,
      shareSecret: SHARE_SECRET,
      isPublic: true,
      sharePending: false,
    });
  });

  it('rejects publishing an empty Favorites with the existing 400', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({ isSystem: true, name: 'Favorites', songs: [] }),
    );

    const err: any = await service.publish('pl-1').catch((e) => e);

    expect(err.status).toBe(HttpStatus.BAD_REQUEST);
    expect(String(err.message)).toMatch(/at least one song/i);
    expect(httpService.post).not.toHaveBeenCalled();
    expect(httpService.put).not.toHaveBeenCalled();
  });
});

describe('SharingService orphaned share cleanup', () => {
  it('revokes the created share when credential persistence throws', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(loadedPlaylist());
    httpService.post.mockResolvedValue({
      status: 201,
      data: { id: 'NewShare12', secret: 'new-secret' },
    });
    const deleteMock = jest.fn().mockResolvedValue({ status: 204, data: {} });
    httpService.delete = deleteMock;
    const failingChain = makeChain([]);
    failingChain.returning = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('db down'), { code: 'XX000' }));
    db.update.mockReturnValue(failingChain);

    const err: any = await service.publish('pl-1').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(err.getResponse().code).toBe('SHARING_UNAVAILABLE');
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock.mock.calls[0][1].headers.authorization).toBe(
      'Bearer new-secret',
    );
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('queues a revocation when persistence updates 0 rows and the revoke fails', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(loadedPlaylist());
    httpService.post.mockResolvedValue({
      status: 201,
      data: { id: 'NewShare12', secret: 'new-secret' },
    });
    httpService.delete.mockResolvedValue({ status: 503, data: {} });
    db.update.mockReturnValue(makeChain([])); // returning() resolves []
    const insertChain = makeChain([]);
    db.insert.mockReturnValue(insertChain);

    const err: any = await service.publish('pl-1').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(insertChain.values).toHaveBeenCalledWith({
      shareId: 'NewShare12',
      shareSecret: 'new-secret',
    });
  });
});

describe('SharingService sync / revoke', () => {
  it('syncNow PUTs the snapshot while public and clears pending', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({
        isPublic: true,
        shareId: SHARE_ID,
        shareSecret: SHARE_SECRET,
      }),
    );
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    await service.syncNow('pl-1');

    expect(httpService.put).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('syncNow PUT success does not clear pending for a newer edit', async () => {
    const { service, db, httpService, updateChain } = createService();
    const loadedAt = new Date('2026-01-01T00:00:00Z');
    const editedAt = new Date('2026-01-01T00:01:00Z');
    db.query.playlist.findFirst
      .mockResolvedValueOnce(
        loadedPlaylist({
          isPublic: true,
          shareId: SHARE_ID,
          shareSecret: SHARE_SECRET,
          updatedAt: loadedAt,
        }),
      )
      .mockResolvedValue({ isPublic: true, updatedAt: editedAt });
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    await service.syncNow('pl-1');

    expect(httpService.put).toHaveBeenCalledTimes(1);
    expect(updateChain.set).not.toHaveBeenCalledWith({
      sharePending: false,
    });
  });

  it('syncNow PUT success clears pending when snapshot is still current', async () => {
    const { service, db, httpService, updateChain } = createService();
    const loadedAt = new Date('2026-01-01T00:00:00Z');
    db.query.playlist.findFirst
      .mockResolvedValueOnce(
        loadedPlaylist({
          isPublic: true,
          shareId: SHARE_ID,
          shareSecret: SHARE_SECRET,
          updatedAt: loadedAt,
        }),
      )
      .mockResolvedValue({ isPublic: true, updatedAt: loadedAt });
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    await service.syncNow('pl-1');

    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('syncNow POST persist keeps pending for a newer edit', async () => {
    const { service, db, httpService, updateChain } = createService();
    const loadedAt = new Date('2026-01-01T00:00:00Z');
    const editedAt = new Date('2026-01-01T00:01:00Z');
    db.query.playlist.findFirst
      .mockResolvedValueOnce(
        loadedPlaylist({
          isPublic: true,
          shareId: SHARE_ID,
          shareSecret: SHARE_SECRET,
          updatedAt: loadedAt,
        }),
      )
      .mockResolvedValue({ updatedAt: editedAt });
    httpService.put.mockResolvedValue({ status: 404, data: {} });
    httpService.post.mockResolvedValue({
      status: 201,
      data: { id: 'NewShare12', secret: 'new-secret' },
    });

    await service.syncNow('pl-1');

    expect(httpService.post).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith({
      shareId: 'NewShare12',
      shareSecret: 'new-secret',
      sharePending: true,
    });
    expect(httpService.delete).not.toHaveBeenCalled();
  });

  it('syncNow sets sharePending on failure', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({
        isPublic: true,
        shareId: SHARE_ID,
        shareSecret: SHARE_SECRET,
      }),
    );
    httpService.put.mockResolvedValue({ status: 503, data: {} });

    await service.syncNow('pl-1');

    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: true });
  });

  it('syncNow syncs a public Favorites like any playlist', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({
        isSystem: true,
        name: 'Favorites',
        isPublic: true,
        shareId: SHARE_ID,
        shareSecret: SHARE_SECRET,
      }),
    );
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    await service.syncNow('pl-1');

    expect(httpService.put).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('revokePlaylistShare revokes a Favorites share like any playlist', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({
        isSystem: true,
        name: 'Favorites',
        shareId: SHARE_ID,
        shareSecret: SHARE_SECRET,
      }),
    );
    httpService.delete.mockResolvedValue({ status: 204, data: {} });

    await service.revokePlaylistShare('pl-1');

    expect(httpService.delete).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('syncNow falls through to a fresh POST when PUT returns 404', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({
        isPublic: true,
        shareId: SHARE_ID,
        shareSecret: SHARE_SECRET,
      }),
    );
    httpService.put.mockResolvedValue({ status: 404, data: {} });
    httpService.post.mockResolvedValue({
      status: 201,
      data: { id: 'NewShare12', secret: 'new-secret' },
    });

    await service.syncNow('pl-1');

    expect(httpService.post).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith({
      shareId: 'NewShare12',
      shareSecret: 'new-secret',
      sharePending: false,
    });
  });

  it('revokePlaylistShare DELETEs and clears pending on success', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({ shareId: SHARE_ID, shareSecret: SHARE_SECRET }),
    );
    httpService.delete.mockResolvedValue({ status: 204, data: {} });

    await service.revokePlaylistShare('pl-1');

    const [url, config] = httpService.delete.mock.calls[0];
    expect(url).toBe(`https://sonic.example/api/playlists/${SHARE_ID}`);
    expect(config.headers.authorization).toBe(`Bearer ${SHARE_SECRET}`);
    expect(config.timeout).toBe(8000);
    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('revoke treats 404 as done', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({ shareId: SHARE_ID, shareSecret: SHARE_SECRET }),
    );
    httpService.delete.mockResolvedValue({ status: 404, data: {} });

    await service.revokePlaylistShare('pl-1');

    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('revoke treats 403 as done (stored secret rejected)', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({ shareId: SHARE_ID, shareSecret: SHARE_SECRET }),
    );
    httpService.delete.mockResolvedValue({ status: 403, data: {} });

    await service.revokePlaylistShare('pl-1');

    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('revoke sets sharePending on other failures', async () => {
    const { service, db, httpService, updateChain } = createService();
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({ shareId: SHARE_ID, shareSecret: SHARE_SECRET }),
    );
    httpService.delete.mockResolvedValue({ status: 503, data: {} });

    await service.revokePlaylistShare('pl-1');

    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: true });
  });

  it('handleDeletedShare persists a durable revocation on failure', async () => {
    const { service, db, httpService } = createService();
    const insertChain = makeChain([]);
    db.insert.mockReturnValue(insertChain);
    httpService.delete.mockResolvedValue({ status: 503, data: {} });

    await service.handleDeletedShare(SHARE_ID, SHARE_SECRET);

    expect(insertChain.values).toHaveBeenCalledWith({
      shareId: SHARE_ID,
      shareSecret: SHARE_SECRET,
    });
  });

  it('handleDeletedShare removes the revocation row when DELETE succeeds', async () => {
    const { service, db, httpService } = createService();
    const deleteChain = makeChain([]);
    db.delete.mockReturnValue(deleteChain);
    httpService.delete.mockResolvedValue({ status: 200, data: {} });

    await service.handleDeletedShare(SHARE_ID, SHARE_SECRET);

    expect(db.insert).not.toHaveBeenCalled();
    expect(deleteChain.where).toHaveBeenCalledTimes(1);
  });
});

describe('SharingService debounced sync', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function publicRow() {
    return loadedPlaylist({
      isPublic: true,
      shareId: SHARE_ID,
      shareSecret: SHARE_SECRET,
    });
  }

  it('coalesces N rapid edits into one PUT with the latest snapshot', async () => {
    const { service, db, httpService } = createService();
    const row = publicRow();
    db.query.playlist.findFirst.mockImplementation(async () => row);
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    service.scheduleSync('pl-1');
    row.name = 'Edit two';
    service.scheduleSync('pl-1');
    row.name = 'Edit three';
    service.scheduleSync('pl-1');

    expect(httpService.put).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(300_000);

    expect(httpService.put).toHaveBeenCalledTimes(1);
    expect(httpService.put.mock.calls[0][1].name).toBe('Edit three');
  });

  it('re-scheduling resets the timer', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(publicRow());
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    service.scheduleSync('pl-1');
    await jest.advanceTimersByTimeAsync(299_000);
    expect(httpService.put).not.toHaveBeenCalled();

    service.scheduleSync('pl-1');
    await jest.advanceTimersByTimeAsync(299_000);
    expect(httpService.put).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1_000);
    expect(httpService.put).toHaveBeenCalledTimes(1);
  });

  it('unpublish during the debounce cancels the PUT and revokes', async () => {
    const { service, db, httpService } = createService();
    const row = publicRow();
    db.query.playlist.findFirst.mockImplementation(async () => row);
    httpService.put.mockResolvedValue({ status: 200, data: {} });
    httpService.delete.mockResolvedValue({ status: 204, data: {} });

    service.scheduleSync('pl-1');
    row.isPublic = false; // unpublish commits before the revoke runs
    await service.revokePlaylistShare('pl-1');

    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(300_000);

    expect(httpService.put).not.toHaveBeenCalled();
    expect(httpService.delete).toHaveBeenCalledTimes(1);
  });

  it('publish cancels a pending debounced sync', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(loadedPlaylist());
    httpService.post.mockResolvedValue({
      status: 201,
      data: { id: SHARE_ID, secret: SHARE_SECRET },
    });

    service.scheduleSync('pl-1');
    expect(jest.getTimerCount()).toBe(1);

    await service.publish('pl-1');

    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(300_000);
    expect(httpService.post).toHaveBeenCalledTimes(1);
    expect(httpService.put).not.toHaveBeenCalled();
  });

  it('cancelScheduledSync drops the pending sync without touching others', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(publicRow());
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    service.scheduleSync('pl-1');
    service.scheduleSync('pl-2');
    service.cancelScheduledSync('pl-1');

    await jest.advanceTimersByTimeAsync(300_000);
    expect(httpService.put).toHaveBeenCalledTimes(1);
  });

  it('destroy clears pending timers without flushing', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(publicRow());
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    service.scheduleSync('pl-1');
    service.onModuleDestroy();

    await jest.advanceTimersByTimeAsync(300_000);
    expect(httpService.put).not.toHaveBeenCalled();
  });

  it('runs onSettled when the debounced sync finishes, not on cancel', async () => {
    const { service, db, httpService } = createService();
    db.query.playlist.findFirst.mockResolvedValue(publicRow());
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    const settled = jest.fn();
    service.scheduleSync('pl-1', settled);
    expect(settled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(300_000);
    expect(httpService.put).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledTimes(1);

    const cancelled = jest.fn();
    service.scheduleSync('pl-1', cancelled);
    service.cancelScheduledSync('pl-1');
    await jest.advanceTimersByTimeAsync(300_000);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('debounce 0 runs the sync immediately like before', async () => {
    const { service, db, httpService } = createService({ syncDebounceMs: '0' });
    db.query.playlist.findFirst.mockResolvedValue(publicRow());
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    service.scheduleSync('pl-1');

    expect(jest.getTimerCount()).toBe(0);
    const pending = (service as any).shareQueues.get('pl-1');
    expect(pending).toBeDefined();
    await pending;
    expect(httpService.put).toHaveBeenCalledTimes(1);
  });

  it('honors a custom debounce, clamps negatives, falls back on garbage', async () => {
    const fast = createService({ syncDebounceMs: '5000' });
    fast.db.query.playlist.findFirst.mockResolvedValue(publicRow());
    fast.httpService.put.mockResolvedValue({ status: 200, data: {} });
    fast.service.scheduleSync('pl-1');
    await jest.advanceTimersByTimeAsync(4_999);
    expect(fast.httpService.put).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(fast.httpService.put).toHaveBeenCalledTimes(1);

    const negative = createService({ syncDebounceMs: '-5' });
    negative.db.query.playlist.findFirst.mockResolvedValue(publicRow());
    negative.httpService.put.mockResolvedValue({ status: 200, data: {} });
    negative.service.scheduleSync('pl-1');
    expect(jest.getTimerCount()).toBe(0);
    await (negative.service as any).shareQueues.get('pl-1');
    expect(negative.httpService.put).toHaveBeenCalledTimes(1);

    const garbage = createService({ syncDebounceMs: 'soon' });
    garbage.db.query.playlist.findFirst.mockResolvedValue(publicRow());
    garbage.httpService.put.mockResolvedValue({ status: 200, data: {} });
    garbage.service.scheduleSync('pl-1');
    await jest.advanceTimersByTimeAsync(299_999);
    expect(garbage.httpService.put).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(garbage.httpService.put).toHaveBeenCalledTimes(1);
  });
});

describe('SharingService sweep', () => {
  it('retries a pending PUT and clears sharePending', async () => {
    const { service, db, httpService, updateChain } = createService();
    queueSelects(db, [
      [
        {
          id: 'pl-1',
          isPublic: true,
          isSystem: false,
          shareId: SHARE_ID,
          shareSecret: SHARE_SECRET,
        },
      ],
      [],
    ]);
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({
        isPublic: true,
        shareId: SHARE_ID,
        shareSecret: SHARE_SECRET,
      }),
    );
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    await service.sweepNow();

    expect(httpService.put).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('syncs a pending system row like any other', async () => {
    const { service, db, httpService, updateChain } = createService();
    queueSelects(db, [
      [
        {
          id: 'pl-1',
          isPublic: true,
          isSystem: true,
          shareId: SHARE_ID,
          shareSecret: SHARE_SECRET,
        },
      ],
      [],
    ]);
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({
        isSystem: true,
        name: 'Favorites',
        isPublic: true,
        shareId: SHARE_ID,
        shareSecret: SHARE_SECRET,
      }),
    );
    httpService.put.mockResolvedValue({ status: 200, data: {} });

    await service.sweepNow();

    expect(httpService.put).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('revokes a pending private system row like any other', async () => {
    const { service, db, httpService, updateChain } = createService();
    queueSelects(db, [
      [
        {
          id: 'pl-1',
          isPublic: false,
          isSystem: true,
          shareId: SHARE_ID,
          shareSecret: SHARE_SECRET,
        },
      ],
      [],
    ]);
    db.query.playlist.findFirst.mockResolvedValue(
      loadedPlaylist({
        isSystem: true,
        name: 'Favorites',
        isPublic: false,
        shareId: SHARE_ID,
        shareSecret: SHARE_SECRET,
      }),
    );
    httpService.delete.mockResolvedValue({ status: 204, data: {} });

    await service.sweepNow();

    expect(httpService.delete).toHaveBeenCalledTimes(1);
    expect(updateChain.set).toHaveBeenCalledWith({ sharePending: false });
  });

  it('retries durable revocations and stops on 404/410', async () => {
    const { service, db, httpService } = createService();
    queueSelects(db, [
      [],
      [
        { shareId: SHARE_ID, shareSecret: SHARE_SECRET },
        { shareId: 'CdE456xYz9', shareSecret: 'other-secret' },
      ],
    ]);
    const deleteChain = makeChain([]);
    db.delete.mockReturnValue(deleteChain);
    httpService.delete
      .mockResolvedValueOnce({ status: 410, data: {} })
      .mockResolvedValueOnce({ status: 404, data: {} });

    await service.sweepNow();

    expect(httpService.delete).toHaveBeenCalledTimes(2);
    expect(deleteChain.where).toHaveBeenCalledTimes(2);
  });

  it('drops a revocation row on 403', async () => {
    const { service, db, httpService } = createService();
    queueSelects(db, [[], [{ shareId: SHARE_ID, shareSecret: SHARE_SECRET }]]);
    const deleteChain = makeChain([]);
    db.delete.mockReturnValue(deleteChain);
    httpService.delete.mockResolvedValue({ status: 403, data: {} });

    await service.sweepNow();

    expect(deleteChain.where).toHaveBeenCalledTimes(1);
  });

  it('keeps a revocation row when DELETE still fails', async () => {
    const { service, db, httpService } = createService();
    queueSelects(db, [[], [{ shareId: SHARE_ID, shareSecret: SHARE_SECRET }]]);
    const deleteChain = makeChain([]);
    db.delete.mockReturnValue(deleteChain);
    httpService.delete.mockResolvedValue({ status: 503, data: {} });

    await service.sweepNow();

    expect(deleteChain.where).not.toHaveBeenCalled();
  });
});

describe('buildSonicWebBody', () => {
  it('drops invalid fields and tracks so validation passes', () => {
    const body = buildSonicWebBody({
      name: ' Mix ',
      description: null,
      songs: [
        {
          song: {
            youtubeId: YT_A,
            trackName: 'Ok',
            duration: 180.6,
            image: 'http://insecure.example/x.jpg',
            externalId: '',
            albumName: null,
            artists: [{ artist: { name: 'A' } }],
          },
        },
        { song: { youtubeId: 'short', trackName: 'Bad id', duration: 10, artists: [{ artist: { name: 'A' } }] } },
        { song: { youtubeId: YT_B, trackName: 'No artists', duration: 10, artists: [] } },
        { song: { youtubeId: YT_B, trackName: 'Zero duration', duration: 0, artists: [{ artist: { name: 'A' } }] } },
      ],
    });

    expect(body.name).toBe('Mix');
    expect(body.description).toBe('');
    expect(body.tracks).toEqual([
      { youtubeId: YT_A, trackName: 'Ok', artists: ['A'], duration: 181 },
    ]);
  });
});

describe('SharingService preview', () => {
  it('returns name/description/tracks/trackCount from sonic-web', async () => {
    const { service, httpService } = createService();
    const tracks = [
      { youtubeId: YT_A, trackName: 'One', artists: ['A'], duration: 200 },
      { youtubeId: YT_B, trackName: 'Two', artists: ['B'], duration: 180 },
    ];
    httpService.get.mockResolvedValue({
      status: 200,
      data: { name: 'Mix', description: 'd', tracks, updatedAt: '2026-01-01' },
    });

    const res = await service.fetchPreview(SHARE_ID);

    expect(httpService.get.mock.calls[0][0]).toBe(
      `https://sonic.example/api/playlists/${SHARE_ID}`,
    );
    expect(res).toEqual({ name: 'Mix', description: 'd', tracks, trackCount: 2 });
  });

  it('rejects a malformed shareId before calling out', async () => {
    const { service, httpService } = createService();

    const err: any = await service.fetchPreview('not-valid!').catch((e) => e);

    expect(err.status).toBe(HttpStatus.NOT_FOUND);
    expect(err.getResponse().code).toBe('SHARE_NOT_FOUND');
    expect(httpService.get).not.toHaveBeenCalled();
  });

  it('maps 410 to SHARE_NOT_FOUND and 503 to SHARING_UNAVAILABLE', async () => {
    const { service, httpService } = createService();
    httpService.get.mockResolvedValueOnce({ status: 410, data: {} });
    const err410: any = await service.fetchPreview(SHARE_ID).catch((e) => e);
    expect(err410.status).toBe(HttpStatus.NOT_FOUND);
    expect(err410.getResponse().code).toBe('SHARE_NOT_FOUND');

    httpService.get.mockResolvedValueOnce({
      status: 503,
      data: { error: 'sharing_unavailable' },
    });
    const err503: any = await service.fetchPreview(SHARE_ID).catch((e) => e);
    expect(err503.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(err503.getResponse().code).toBe('SHARING_UNAVAILABLE');
  });
});

describe('SharingService.saveSharedPlaylist', () => {
  const snapshotTracks = [
    {
      youtubeId: YT_A,
      trackName: 'Existing Song',
      artists: ['Artist A'],
      albumName: 'Album A',
      duration: 201,
      image: 'https://img.example/a.jpg',
      externalId: 'ext-a',
    },
    {
      youtubeId: YT_B,
      trackName: 'New Song!',
      artists: ['Artist X', 'Artist Y'],
      duration: 179,
      image: 'https://img.example/b.jpg',
    },
  ];

  function setupSave(opts: {
    existingNames?: any[];
    existingSongs?: any[];
    createdName?: string;
  } = {}) {
    const ctx = createService();
    const { db, httpService } = ctx;
    httpService.get.mockResolvedValue({
      status: 200,
      data: { name: 'Mix', description: 'shared desc', tracks: snapshotTracks },
    });
    queueSelects(db, [
      opts.existingSongs ?? [{ id: 'song-existing', youtubeId: YT_A }],
      opts.existingNames ?? [],
    ]);

    const songInsertChain = makeChain([{ id: 'song-new', youtubeId: YT_B }]);
    const playlistInsertChain = makeChain([
      { id: 'pl-new', name: opts.createdName ?? 'Mix' },
    ]);
    const playlistSongsChain = makeChain([]);
    db.insert.mockImplementation((table: any) => {
      if (table === schema.songs) return songInsertChain;
      if (table === schema.playlistSongs) return playlistSongsChain;
      if (table === schema.playlist) return playlistInsertChain;
      return makeChain([]);
    });
    return { ...ctx, songInsertChain, playlistInsertChain, playlistSongsChain };
  }

  it('reuses existing songs, inserts metadata-only rows for new ones, and copies in order', async () => {
    const { service, songInsertChain, playlistInsertChain, playlistSongsChain, artistService } =
      setupSave();

    const res = await service.saveSharedPlaylist('user-1', SHARE_ID);

    expect(res).toEqual({ id: 'pl-new', name: 'Mix', trackCount: 2 });

    // New song: deterministic placeholder r2Key, no download fields faked.
    expect(songInsertChain.values).toHaveBeenCalledTimes(1);
    const inserted = songInsertChain.values.mock.calls[0][0][0];
    expect(inserted.youtubeId).toBe(YT_B);
    expect(inserted.r2Key).toBe(`pending/${YT_B}.pending`);
    expect(inserted.trackName).toBe('New Song!');
    expect(inserted.normalizedTrackName).toBe('new song');
    expect(inserted.duration).toBe(179);
    expect(inserted.image).toBe('https://img.example/b.jpg');
    expect(artistService.linkArtistsToSongs).toHaveBeenCalledWith([
      { songId: 'song-new', names: ['Artist X', 'Artist Y'] },
    ]);

    // Created playlist is private, with the first images as thumbnail.
    const created = playlistInsertChain.values.mock.calls[0][0];
    expect(created).toMatchObject({
      name: 'Mix',
      isPublic: false,
      isSystem: false,
      thumbnailUrl: ['https://img.example/a.jpg', 'https://img.example/b.jpg'],
    });

    // Tracks land in snapshot order with positions 0..n.
    expect(playlistSongsChain.values).toHaveBeenCalledWith([
      { playlistId: 'pl-new', songId: 'song-existing', position: 0 },
      { playlistId: 'pl-new', songId: 'song-new', position: 1 },
    ]);
  });

  it('suffixes colliding names with (2), (3)', async () => {
    const { service, playlistInsertChain } = setupSave({
      existingNames: [{ name: 'Mix' }, { name: 'Mix (2)' }],
      createdName: 'Mix (3)',
    });

    const res = await service.saveSharedPlaylist('user-1', SHARE_ID);

    expect(res.name).toBe('Mix (3)');
    expect(playlistInsertChain.values.mock.calls[0][0].name).toBe('Mix (3)');
  });

  it('never saves over the reserved Favorites name', async () => {
    const ctx = createService();
    const { db, httpService } = ctx;
    httpService.get.mockResolvedValue({
      status: 200,
      data: { name: 'Favorites', description: null, tracks: snapshotTracks },
    });
    queueSelects(db, [
      [
        { id: 'song-a', youtubeId: YT_A },
        { id: 'song-b', youtubeId: YT_B },
      ],
      [],
    ]);
    const playlistInsertChain = makeChain([
      { id: 'pl-new', name: 'Favorites (2)' },
    ]);
    db.insert.mockImplementation((table: any) => {
      if (table === schema.playlist) return playlistInsertChain;
      if (table === schema.songs) return makeChain([{ id: 'song-x' }]);
      return makeChain([]);
    });
    const res = await ctx.service.saveSharedPlaylist('user-1', SHARE_ID);

    expect(res.name).toBe('Favorites (2)');
    expect(playlistInsertChain.values.mock.calls[0][0].name).toBe('Favorites (2)');
  });

  it('walks past Favorites (2) when it is already taken', async () => {
    const ctx = createService();
    const { db, httpService } = ctx;
    httpService.get.mockResolvedValue({
      status: 200,
      data: { name: 'Favorites', description: null, tracks: snapshotTracks },
    });
    queueSelects(db, [
      [
        { id: 'song-a', youtubeId: YT_A },
        { id: 'song-b', youtubeId: YT_B },
      ],
      [{ name: 'Favorites' }, { name: 'Favorites (2)' }],
    ]);
    const playlistInsertChain = makeChain([
      { id: 'pl-new', name: 'Favorites (3)' },
    ]);
    db.insert.mockImplementation((table: any) => {
      if (table === schema.playlist) return playlistInsertChain;
      if (table === schema.songs) return makeChain([{ id: 'song-x' }]);
      return makeChain([]);
    });
    const res = await ctx.service.saveSharedPlaylist('user-1', SHARE_ID);

    expect(res.name).toBe('Favorites (3)');
    expect(playlistInsertChain.values.mock.calls[0][0].name).toBe('Favorites (3)');
  });
});

describe('placeholder r2Key', () => {
  it('can never collide with a real key and reads as missing everywhere', () => {
    const placeholder = buildPlaceholderR2Key(YT_A);

    expect(placeholder).toBe(`pending/${YT_A}.pending`);
    expect(isPlaceholderR2Key(placeholder)).toBe(true);
    expect(isPlaceholderR2Key(buildLocalR2Key(YT_A))).toBe(false);
    expect(buildLocalR2Key(YT_A)).toBe(`songs/${YT_A}.m4a`);
    // Local mode: parsing only accepts songs/<youtubeId>.m4a, so the
    // placeholder is missing without touching the filesystem.
    expect(parseLocalR2Key(placeholder)).toBeNull();
    expect(localSongFileExists(placeholder)).toBe(false);
    // R2 mode lists the `songs/` prefix, which never contains `pending/…`.
    expect(placeholder.startsWith('songs/')).toBe(false);
  });

  it('is overwritten by updateR2Key when the real file is downloaded', async () => {
    // The worker (song-processor) calls SongCatalogService.updateR2Key
    // after downloadAudio; that is the exact overwrite path for an
    // existing metadata-only row in both storage modes.
    const updateChain = makeChain([
      { id: 'song-new', youtubeId: YT_B, r2Key: `songs/${YT_B}.m4a`, duration: 180 },
    ]);
    const fakeDb: any = { update: jest.fn(() => updateChain) };
    const catalog = new SongCatalogService(fakeDb);

    const updated: any = await catalog.updateR2Key(YT_B, `songs/${YT_B}.m4a`, 180);

    expect(updateChain.set).toHaveBeenCalledWith({
      r2Key: `songs/${YT_B}.m4a`,
      duration: 180,
    });
    expect(updated.r2Key).toBe(`songs/${YT_B}.m4a`);
    expect(isPlaceholderR2Key(updated.r2Key)).toBe(false);
  });
});

describe('SharingService.saveSharedPlaylist batching (500 tracks)', () => {
  function makeCountingDb(
    existingByYoutubeId: Map<string, string>,
    existingNames: any[],
  ) {
    const insertCalls: Array<{ table: any; values: any }> = [];
    let selectCalls = 0;
    let insertValuesCalls = 0;
    const artistIdByNorm = new Map<string, string>();
    let artistSeq = 0;
    const selectQueue: any[][] = [
      [...existingByYoutubeId].map(([youtubeId, id]) => ({ id, youtubeId })),
      existingNames,
    ];

    const chainFor = (table: any) => {
      const chain: any = { __values: undefined };
      const self = () => chain;
      chain.from = jest.fn(self);
      chain.where = jest.fn(self);
      chain.set = jest.fn(self);
      chain.onConflictDoNothing = jest.fn(self);
      chain.values = jest.fn((v: any) => {
        chain.__values = v;
        insertValuesCalls++;
        insertCalls.push({ table, values: v });
        return chain;
      });
      chain.returning = jest.fn(async () => {
        const v = chain.__values;
        if (table === schema.songs) {
          return (v as any[]).map((r: any) => ({
            id: existingByYoutubeId.get(r.youtubeId) ?? `new-${r.youtubeId}`,
            youtubeId: r.youtubeId,
          }));
        }
        if (table === schema.artists) {
          return (v as any[]).map((r: any) => {
            if (!artistIdByNorm.has(r.normalizedName)) {
              artistIdByNorm.set(r.normalizedName, `artist-${++artistSeq}`);
            }
            return {
              id: artistIdByNorm.get(r.normalizedName),
              normalizedName: r.normalizedName,
            };
          });
        }
        if (table === schema.playlist) {
          return [{ id: 'pl-500', name: v.name }];
        }
        return [];
      });
      chain.then = (f?: any, r?: any) => Promise.resolve([]).then(f, r);
      return chain;
    };

    const db: any = {
      query: { playlist: { findFirst: jest.fn() } },
      select: jest.fn(() => {
        selectCalls++;
        const res = selectQueue.shift() ?? [];
        const chain: any = {};
        const self = () => chain;
        chain.from = jest.fn(self);
        chain.where = jest.fn(self);
        chain.then = (f?: any, r?: any) => Promise.resolve(res).then(f, r);
        return chain;
      }),
      insert: jest.fn((table: any) => chainFor(table)),
      update: jest.fn(() => chainFor(undefined)),
      delete: jest.fn(() => {
        const chain: any = {};
        const self = () => chain;
        chain.where = jest.fn(self);
        chain.then = (f?: any, r?: any) => Promise.resolve([]).then(f, r);
        return chain;
      }),
    };

    return {
      db,
      insertCalls,
      stats: () => ({
        selectCalls,
        insertValuesCalls,
        roundTrips: selectCalls + insertValuesCalls,
      }),
    };
  }

  it('keeps DB round trips O(chunks) with order and dedupe preserved', async () => {
    const yt = (i: number) => `t${String(i).padStart(10, '0')}`;
    const existing = new Map<string, string>();
    for (let i = 0; i < 250; i++) existing.set(yt(i), `existing-${i}`);
    // 500 snapshot tracks; the last 10 duplicate the first 10 youtubeIds.
    const tracks = Array.from({ length: 500 }, (_, i) => {
      const n = i < 490 ? i : i - 490;
      return {
        youtubeId: yt(n),
        trackName: `Track ${n}`,
        artists: [`Artist ${n}`],
        duration: 180,
        image: `https://img.example/${n}.jpg`,
      };
    });

    const { db, insertCalls, stats } = makeCountingDb(existing, []);
    const httpService: any = {
      get: jest
        .fn()
        .mockResolvedValue({
          status: 200,
          data: { name: 'Big', description: null, tracks },
        }),
      post: jest.fn(),
      put: jest.fn(),
      delete: jest.fn(),
    };
    const configService: any = {
      get: (key: string) =>
        key === 'SONIC_WEB_URL' ? 'https://sonic.example/' : undefined,
    };
    const catalog: any = { findByYoutubeId: jest.fn() };
    const service = new SharingService(
      db,
      httpService,
      configService,
      catalog,
      new ArtistService(db),
    );

    const res = await service.saveSharedPlaylist('user-1', SHARE_ID);

    expect(res.trackCount).toBe(490);
    expect(catalog.findByYoutubeId).not.toHaveBeenCalled();

    const songInserts = insertCalls.filter((c) => c.table === schema.songs);
    expect(songInserts).toHaveLength(3); // 240 missing / 100 per chunk
    for (const call of insertCalls) {
      if (Array.isArray(call.values)) {
        expect(call.values.length).toBeLessThanOrEqual(100);
      }
    }

    const playlistSongInserts = insertCalls.filter(
      (c) => c.table === schema.playlistSongs,
    );
    expect(playlistSongInserts.length).toBeGreaterThan(1);
    const rows = playlistSongInserts.flatMap((c) => c.values);
    expect(rows).toHaveLength(490);
    expect(rows[0]).toEqual({
      playlistId: 'pl-500',
      songId: 'existing-0',
      position: 0,
    });
    expect(rows[249]).toEqual({
      playlistId: 'pl-500',
      songId: 'existing-249',
      position: 249,
    });
    rows.forEach((row: any, i: number) => expect(row.position).toBe(i));

    // ~2 selects + 3 song chunks + 5 artist chunks + 5 link chunks +
    // 1 playlist + 5 playlist_songs chunks = O(chunks), not O(490 tracks).
    expect(stats().roundTrips).toBeLessThan(30);
  });
});

describe('SharingService per-playlist serialization', () => {
  function deferred<T = any>() {
    let resolve!: (value: T) => void;
    let reject!: (error: any) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }
  const tick = () => new Promise((r) => setImmediate(r));

  function makeLiveDb(row: any) {
    const db: any = {
      query: {
        playlist: {
          findFirst: jest.fn(async () => ({ ...row, songs: row.songs })),
        },
      },
      select: jest.fn(),
      update: jest.fn(),
      insert: jest.fn(),
      delete: jest.fn(),
    };
    const updateChain: any = {};
    const self = () => updateChain;
    updateChain.set = jest.fn((vals: any) => {
      Object.assign(row, vals);
      return updateChain;
    });
    updateChain.where = jest.fn(self);
    updateChain.returning = jest.fn(async () => [{ id: row.id }]);
    updateChain.then = (f?: any, r?: any) =>
      Promise.resolve([{ id: row.id }]).then(f, r);
    db.update.mockReturnValue(updateChain);

    const insertChain: any = {};
    const iself = () => insertChain;
    insertChain.values = jest.fn(iself);
    insertChain.onConflictDoNothing = jest.fn(iself);
    insertChain.returning = jest.fn(async () => []);
    insertChain.then = (f?: any, r?: any) => Promise.resolve([]).then(f, r);
    db.insert.mockReturnValue(insertChain);

    const deleteChain: any = {};
    const dself = () => deleteChain;
    deleteChain.where = jest.fn(dself);
    deleteChain.then = (f?: any, r?: any) => Promise.resolve([]).then(f, r);
    db.delete.mockReturnValue(deleteChain);

    return { db, updateChain, insertChain, deleteChain };
  }

  function liveService(row: any, httpService: any) {
    const { db } = makeLiveDb(row);
    const service = new SharingService(
      db,
      httpService,
      {
        get: (key: string) =>
          key === 'SONIC_WEB_URL' ? 'https://sonic.example/' : undefined,
      } as any,
      { findByYoutubeId: jest.fn() } as any,
      {
        linkArtistsToSongs: jest.fn().mockResolvedValue(undefined),
      } as any,
    );
    return { service, db };
  }

  it('(a) unpublish then republish: late DELETE finishes before PUT, ends live with pending false', async () => {
    const row = loadedPlaylist({
      isPublic: false,
      sharePending: true,
      shareId: SHARE_ID,
      shareSecret: SHARE_SECRET,
    });
    const events: string[] = [];
    const del = deferred();
    const httpService: any = {
      get: jest.fn(),
      post: jest.fn(),
      put: jest.fn(async () => {
        events.push('put');
        return { status: 200, data: {} };
      }),
      delete: jest.fn(() => {
        events.push('delete-start');
        return del.promise;
      }),
    };
    const { service } = liveService(row, httpService);

    const revokeP = service.revokePlaylistShare('pl-1');
    await tick();
    expect(httpService.delete).toHaveBeenCalledTimes(1);

    let publishDone = false;
    const publishP = service.publish('pl-1').then(() => {
      publishDone = true;
    });
    await tick();
    expect(publishDone).toBe(false);
    expect(httpService.put).not.toHaveBeenCalled();

    del.resolve({ status: 204, data: {} });
    await revokeP;
    await publishP;

    expect(events).toEqual(['delete-start', 'put']);
    expect(row.isPublic).toBe(true);
    expect(row.sharePending).toBe(false);
  });

  it('(b) overlapping edits end with the latest snapshot as the last PUT', async () => {
    const row = loadedPlaylist({
      isPublic: true,
      shareId: SHARE_ID,
      shareSecret: SHARE_SECRET,
    });
    const putBodies: any[] = [];
    const firstPut = deferred();
    const httpService: any = {
      get: jest.fn(),
      post: jest.fn(),
      put: jest.fn((_url: string, body: any) => {
        putBodies.push(body);
        return putBodies.length === 1
          ? firstPut.promise
          : Promise.resolve({ status: 200, data: {} });
      }),
      delete: jest.fn(),
    };
    const { service } = liveService(row, httpService);

    const s1 = service.syncNow('pl-1');
    await tick();
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0].name).toBe('Mix');

    row.name = 'Renamed';
    const s2 = service.syncNow('pl-1');
    firstPut.resolve({ status: 200, data: {} });
    await s1;
    await s2;

    expect(putBodies).toHaveLength(2);
    expect(putBodies[1].name).toBe('Renamed');
  });

  it('(c) two parallel first publishes produce exactly one POST', async () => {
    const row = loadedPlaylist();
    const httpService: any = {
      get: jest.fn(),
      post: jest
        .fn()
        .mockResolvedValue({
          status: 201,
          data: { id: SHARE_ID, secret: SHARE_SECRET },
        }),
      put: jest.fn().mockResolvedValue({ status: 200, data: {} }),
      delete: jest.fn(),
    };
    const { service } = liveService(row, httpService);

    await Promise.all([service.publish('pl-1'), service.publish('pl-1')]);

    expect(httpService.post).toHaveBeenCalledTimes(1);
    expect(httpService.put).toHaveBeenCalledTimes(1);
    expect(row.isPublic).toBe(true);
    expect(row.shareId).toBe(SHARE_ID);
  });

  it('(d) a failed revoke is not cleared by a late sync success', async () => {
    const row = loadedPlaylist({
      isPublic: true,
      sharePending: true,
      shareId: SHARE_ID,
      shareSecret: SHARE_SECRET,
    });
    const putDef = deferred();
    const httpService: any = {
      get: jest.fn(),
      post: jest.fn(),
      put: jest.fn(() => putDef.promise),
      delete: jest.fn().mockResolvedValue({ status: 503, data: {} }),
    };
    const { service } = liveService(row, httpService);

    const syncP = service.syncNow('pl-1');
    await tick();
    // Unpublish commits while the PUT is in flight.
    row.isPublic = false;
    row.sharePending = true;
    const revokeP = service.revokePlaylistShare('pl-1');
    putDef.resolve({ status: 200, data: {} });
    await syncP;
    await revokeP;

    expect(httpService.delete).toHaveBeenCalledTimes(1);
    expect(row.isPublic).toBe(false);
    expect(row.sharePending).toBe(true);
  });
});
