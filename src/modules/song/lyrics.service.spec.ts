import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { LyricsService } from './lyrics.service';
import { LrclibTransientError } from './lrclib-client.service';

function makeSong(overrides: Record<string, unknown> = {}) {
  return {
    id: 'song-1',
    trackName: 'Song',
    albumName: 'Album',
    duration: 200,
    artists: [{ id: 'a1', name: 'Artist' }],
    ...overrides,
  };
}

function makeDb() {
  const state: { inserted: any; deleted: boolean } = {
    inserted: null,
    deleted: false,
  };
  const db = {
    query: { lyrics: { findFirst: jest.fn() } },
    insert: jest.fn(() => ({
      values: (values: any) => ({
        onConflictDoUpdate: jest.fn(async () => {
          state.inserted = values;
        }),
      }),
    })),
    delete: jest.fn(() => ({
      where: jest.fn(async () => {
        state.deleted = true;
      }),
    })),
  };
  return { db, state };
}

function makeTrack(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    trackName: 'Song',
    artistName: 'Artist',
    albumName: 'Album',
    durationSec: 200,
    instrumental: false,
    plainLyrics: 'plain words',
    syncedLyrics: null,
    ...overrides,
  };
}

function makeService(
  overrides: {
    song?: any;
    db?: any;
    client?: any;
  } = {},
) {
  const catalog = {
    findById: jest.fn(async () =>
      'song' in overrides ? overrides.song : makeSong(),
    ),
  } as any;
  const client = overrides.client ?? {
    getTrack: jest.fn(),
    searchTracks: jest.fn(),
  };
  const service = new LyricsService(overrides.db, catalog, client as any);
  return { service, catalog, client };
}

describe('LyricsService', () => {
  it('returns a cached row without fetching', async () => {
    const { db } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue({
      status: 'synced',
      syncedLines: [{ t: 1000, text: 'Hi' }],
      plain: 'Hi',
      source: 'lrclib',
      lrclibId: 7,
      expiresAt: null,
    });
    const { service, client } = makeService({ db });

    const result = await service.getLyrics('song-1');

    expect(result).toEqual({
      status: 'synced',
      synced: [{ t: 1000, text: 'Hi' }],
      plain: 'Hi',
      source: 'lrclib',
    });
    expect(client.getTrack).not.toHaveBeenCalled();
    expect(client.searchTracks).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('returns a none row while its TTL is still valid', async () => {
    const { db } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue({
      status: 'none',
      syncedLines: null,
      plain: null,
      source: null,
      lrclibId: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const { service, client } = makeService({ db });

    const result = await service.getLyrics('song-1');

    expect(result).toEqual({
      status: 'none',
      synced: null,
      plain: null,
      source: null,
    });
    expect(client.getTrack).not.toHaveBeenCalled();
  });

  it('re-fetches when a none row has expired', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue({
      status: 'none',
      syncedLines: null,
      plain: null,
      source: null,
      lrclibId: null,
      expiresAt: new Date(Date.now() - 60_000),
    });
    const client = {
      getTrack: jest.fn(async () => makeTrack()),
      searchTracks: jest.fn(),
    };
    const { service } = makeService({ db, client });

    const result = await service.getLyrics('song-1');

    expect(result.status).toBe('plain');
    expect(result.plain).toBe('plain words');
    expect(state.inserted.status).toBe('plain');
    expect(state.inserted.expiresAt).toBeNull();
    expect(state.inserted.source).toBe('lrclib');
  });

  it('throws 503 and stores nothing on a transient failure', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue(null);
    const client = {
      getTrack: jest.fn(async () => {
        throw new LrclibTransientError('LRCLIB request failed: timeout');
      }),
      searchTracks: jest.fn(),
    };
    const { service } = makeService({ db, client });

    await expect(service.getLyrics('song-1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(db.insert).not.toHaveBeenCalled();
    expect(state.inserted).toBeNull();
  });

  it('dedupes concurrent fetches for the same song', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue(null);
    let resolveTrack!: (track: any) => void;
    const client = {
      getTrack: jest.fn(
        () =>
          new Promise<any>((resolve) => {
            resolveTrack = resolve;
          }),
      ),
      searchTracks: jest.fn(),
    };
    const { service } = makeService({ db, client });

    const first = service.getLyrics('song-1');
    await new Promise((resolve) => setImmediate(resolve));
    const second = service.getLyrics('song-1');
    resolveTrack(makeTrack({ syncedLyrics: '[00:01.00]Hi' }));
    const [a, b] = await Promise.all([first, second]);

    expect(client.getTrack).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(a.status).toBe('synced');
    expect(state.inserted.status).toBe('synced');
  });

  it('deletes the cached row on correction invalidation', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue(null);
    const client = {
      getTrack: jest.fn(async () => makeTrack()),
      searchTracks: jest.fn(),
    };
    const { service } = makeService({ db, client });

    await service.deleteForSong('song-1');
    expect(db.delete).toHaveBeenCalledTimes(1);
    expect(state.deleted).toBe(true);

    const result = await service.getLyrics('song-1');
    expect(client.getTrack).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('plain');
  });

  it('throws 404 when the song does not exist', async () => {
    const { db } = makeDb();
    const { service, client } = makeService({ db, song: null });

    await expect(service.getLyrics('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(client.getTrack).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('stores a miss with a 7-day TTL', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue(null);
    const client = {
      getTrack: jest.fn(async () => null),
      searchTracks: jest.fn(async () => []),
    };
    const { service } = makeService({ db, client });

    const result = await service.getLyrics('song-1');

    expect(result).toEqual({
      status: 'none',
      synced: null,
      plain: null,
      source: null,
    });
    expect(state.inserted.status).toBe('none');
    expect(state.inserted.expiresAt.getTime()).toBeGreaterThan(
      Date.now() + 6 * 24 * 60 * 60 * 1000,
    );
  });

  it('derives plain text from synced lines when LRCLIB has no plain lyrics', async () => {
    const { db } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue(null);
    const client = {
      getTrack: jest.fn(async () =>
        makeTrack({
          plainLyrics: null,
          syncedLyrics: '[00:01.00]Line one\n[00:02.00]Line two',
        }),
      ),
      searchTracks: jest.fn(),
    };
    const { service } = makeService({ db, client });

    const result = await service.getLyrics('song-1');

    expect(result.status).toBe('synced');
    expect(result.synced).toEqual([
      { t: 1000, text: 'Line one' },
      { t: 2000, text: 'Line two' },
    ]);
    expect(result.plain).toBe('Line one\nLine two');
  });
});
