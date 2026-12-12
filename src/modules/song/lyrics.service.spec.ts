import { createHash } from 'crypto';
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { of } from 'rxjs';
import { buildMatchKey, LyricsService } from './lyrics.service';
import {
  LrclibClientService,
  LrclibTransientError,
} from './lrclib-client.service';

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

function keyFor(
  overrides: {
    title?: string;
    artist?: string;
    album?: string;
    durationSec?: number;
  } = {},
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        overrides.title ?? 'Song',
        overrides.artist ?? 'Artist',
        overrides.album ?? 'Album',
        overrides.durationSec ?? 200,
      ]),
    )
    .digest('hex');
}

function makeDb() {
  const state: { inserted: any } = { inserted: null };
  const db = {
    query: { lyrics: { findFirst: jest.fn() } },
    insert: jest.fn(() => ({
      values: (values: any) => ({
        onConflictDoUpdate: jest.fn(async () => {
          state.inserted = values;
        }),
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
      matchKey: keyFor(),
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
      matchKey: keyFor(),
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
      matchKey: keyFor(),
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
    expect(state.inserted.matchKey).toBe(keyFor());
    expect(state.inserted.expiresAt).toBeNull();
    expect(state.inserted.source).toBe('lrclib');
  });

  it('re-fetches a none row inside its TTL when the duration changed', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue({
      status: 'none',
      syncedLines: null,
      plain: null,
      matchKey: keyFor({ durationSec: 190 }),
      source: null,
      lrclibId: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const client = {
      getTrack: jest.fn(async () => makeTrack()),
      searchTracks: jest.fn(),
    };
    const { service } = makeService({ db, client });

    const result = await service.getLyrics('song-1');

    expect(client.getTrack).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('plain');
    expect(state.inserted.matchKey).toBe(keyFor());
  });

  it('re-fetches a synced row cached at a different duration', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue({
      status: 'synced',
      syncedLines: [{ t: 1000, text: 'Old' }],
      plain: 'Old',
      matchKey: keyFor({ durationSec: 190 }),
      source: 'lrclib',
      lrclibId: 7,
      expiresAt: null,
    });
    const client = {
      getTrack: jest.fn(async () => makeTrack()),
      searchTracks: jest.fn(),
    };
    const { service } = makeService({ db, client });

    const result = await service.getLyrics('song-1');

    expect(client.getTrack).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('plain');
    expect(state.inserted.matchKey).toBe(keyFor());
  });

  it('re-fetches after replaceAudio changes the song duration', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue(null);
    const client = {
      getTrack: jest.fn(async () =>
        makeTrack({ syncedLyrics: '[00:01.00]Hi', plainLyrics: null }),
      ),
      searchTracks: jest.fn(),
    };
    const { service, catalog } = makeService({ db, client });

    const cached = await service.getLyrics('song-1');
    expect(cached.status).toBe('synced');
    expect(state.inserted.matchKey).toBe(keyFor());
    const cachedRow = state.inserted;

    // The correction swap replaced the audio; only the duration changed.
    catalog.findById.mockResolvedValue(makeSong({ duration: 215 }));
    db.query.lyrics.findFirst.mockResolvedValue(cachedRow);

    const refetched = await service.getLyrics('song-1');

    expect(client.getTrack).toHaveBeenCalledTimes(2);
    expect(refetched.status).toBe('synced');
    expect(state.inserted.matchKey).toBe(keyFor({ durationSec: 215 }));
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
    expect(state.inserted.matchKey).toBe(keyFor());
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

  it('builds the match key from the matcher inputs', () => {
    expect(
      buildMatchKey({
        title: 'Song',
        artist: 'Artist',
        album: 'Album',
        durationSec: 200,
      }),
    ).toBe(keyFor());
    expect(
      buildMatchKey({ title: 'Song', artist: 'Artist', durationSec: 200 }),
    ).toBe(keyFor({ album: '' }));
  });

  it('refetches when any matcher input changes', async () => {
    const cases = [
      {
        song: makeSong({ trackName: 'Other' }),
        key: keyFor({ title: 'Other' }),
      },
      {
        song: makeSong({ artists: [{ id: 'a2', name: 'Other Artist' }] }),
        key: keyFor({ artist: 'Other Artist' }),
      },
      {
        song: makeSong({ albumName: 'Other Album' }),
        key: keyFor({ album: 'Other Album' }),
      },
      {
        song: makeSong({ duration: 201 }),
        key: keyFor({ durationSec: 201 }),
      },
    ];

    for (const item of cases) {
      const { db, state } = makeDb();
      db.query.lyrics.findFirst.mockResolvedValue({
        status: 'synced',
        syncedLines: [{ t: 1000, text: 'Hi' }],
        plain: 'Hi',
        matchKey: keyFor(),
        source: 'lrclib',
        lrclibId: 7,
        expiresAt: null,
      });
      const client = {
        getTrack: jest.fn(async () => makeTrack()),
        searchTracks: jest.fn(),
      };
      const { service } = makeService({ db, client, song: item.song });

      await service.getLyrics('song-1');

      expect(client.getTrack).toHaveBeenCalledTimes(1);
      expect(state.inserted.matchKey).toBe(item.key);
    }
  });

  it('stores the starting key when the song changes mid-fetch', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue(null);
    let resolveTrack!: (track: any) => void;
    let calls = 0;
    const client = {
      getTrack: jest.fn(() => {
        calls += 1;
        return calls === 1
          ? new Promise<any>((resolve) => {
              resolveTrack = resolve;
            })
          : Promise.resolve(makeTrack());
      }),
      searchTracks: jest.fn(),
    };
    const { service, catalog } = makeService({ db, client });

    const first = service.getLyrics('song-1');
    await new Promise((resolve) => setImmediate(resolve));
    catalog.findById.mockResolvedValue(makeSong({ duration: 215 }));
    resolveTrack(makeTrack());
    const firstResult = await first;

    expect(firstResult.status).toBe('plain');
    expect(state.inserted.matchKey).toBe(keyFor());
    const storedRow = state.inserted;

    db.query.lyrics.findFirst.mockResolvedValue(storedRow);
    await service.getLyrics('song-1');

    expect(client.getTrack).toHaveBeenCalledTimes(2);
    expect(state.inserted.matchKey).toBe(keyFor({ durationSec: 215 }));
  });

  it('does not share an in-flight fetch across different keys', async () => {
    const { db } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue(null);
    const resolvers: Array<(track: any) => void> = [];
    const client = {
      getTrack: jest.fn(
        () =>
          new Promise<any>((resolve) => {
            resolvers.push(resolve);
          }),
      ),
      searchTracks: jest.fn(),
    };
    const { service, catalog } = makeService({ db, client });

    const first = service.getLyrics('song-1');
    await new Promise((resolve) => setImmediate(resolve));
    catalog.findById.mockResolvedValue(makeSong({ duration: 215 }));
    const second = service.getLyrics('song-1');
    await new Promise((resolve) => setImmediate(resolve));

    expect(client.getTrack).toHaveBeenCalledTimes(2);
    expect(resolvers).toHaveLength(2);
    resolvers.forEach((resolve) => resolve(makeTrack()));
    await Promise.all([first, second]);
  });

  it('returns 503 and stores nothing when LRCLIB returns an unusable body', async () => {
    const { db, state } = makeDb();
    db.query.lyrics.findFirst.mockResolvedValue(null);
    const httpService = {
      get: jest.fn(() =>
        of({ status: 200, headers: {}, data: '<html>oops</html>' }),
      ),
    } as any;
    const realClient = new LrclibClientService(httpService);
    const { service } = makeService({ db, client: realClient });

    await expect(service.getLyrics('song-1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(db.insert).not.toHaveBeenCalled();
    expect(state.inserted).toBeNull();
  });
});
