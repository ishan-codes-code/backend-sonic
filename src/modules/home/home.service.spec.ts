import { PgDialect } from 'drizzle-orm/pg-core';
import { ServiceUnavailableException } from '@nestjs/common';
import { HomeService } from './home.service';

// youtubei.js ships ESM only, which jest cannot load; HomeService receives a
// mocked RecommendationService, so the real client is never needed here.
jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
}));

const NOW0 = 1_710_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

describe('HomeService', () => {
  let nowMs: number;

  beforeEach(() => {
    nowMs = NOW0;
    jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('on-repeat: ranks by play count then most recent in the last 30 days', async () => {
    const events = [
      ...plays('s1', [1, 2, 3]),
      ...plays('s2', [1, 9]),
      ...plays('s3', [4, 10]),
      ...plays('s4', [7, 14]),
      ...plays('s5', [20, 25]),
      ...plays('s6', [40, 50]),
      ...plays('s7', [1, 2, 3], { listened: 10 }),
      ...plays('s8', [2, 31]),
    ];
    const { service } = buildService(
      events,
      songIds('s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'),
    );

    const section = await service.getOnRepeat('user-1');

    expect(section.title).toBe('On Repeat');
    expect(section.items.map((item) => item.songId)).toEqual([
      's1',
      's2',
      's3',
      's4',
      's5',
    ]);
    expect(section.items[0]).toEqual({
      songId: 's1',
      youtubeId: 'yt-s1',
      trackKey: 'key-s1',
      trackName: 'Song s1',
      artistName: 'Artist s1',
      image: 'img-s1',
      duration: 200,
    });
  });

  it('on-repeat: returns at most 20 items', async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `m${i + 1}`);
    const events = ids.flatMap((id) => plays(id, [1, 2]));
    const { service } = buildService(
      events,
      ids.map((id) => song(id)),
    );

    const section = await service.getOnRepeat('user-1');

    expect(section.items).toHaveLength(20);
  });

  it('on-repeat: fewer than 5 qualifying songs means empty items', async () => {
    const events = [
      ...plays('s1', [1, 2]),
      ...plays('s2', [1, 2]),
      ...plays('s3', [1, 2]),
    ];
    const { service } = buildService(events, songIds('s1', 's2', 's3'));

    await expect(service.getOnRepeat('user-1')).resolves.toEqual({
      title: 'On Repeat',
      items: [],
    });
  });

  it('rediscover: needs at least 3 plays total and none in the last 30 days', async () => {
    const events = [
      ...plays('q1', [40, 50, 60, 70, 80]),
      ...plays('q2', [35, 45, 55, 65]),
      ...plays('q3', [32, 42, 52]),
      ...plays('q4', [60, 70, 80]),
      ...plays('q5', [90, 100, 110]),
      ...plays('x1', [1, 2, 3]),
      ...plays('x2', [40, 50]),
      ...plays('x3', [40, 50, 60, 1]),
      ...plays('x4', [40, 50, 60], { listened: 5 }),
    ];
    const { service } = buildService(
      events,
      songIds('q1', 'q2', 'q3', 'q4', 'q5', 'x1', 'x2', 'x3', 'x4'),
    );

    const section = await service.getRediscover('user-1');

    expect(section.title).toBe('Rediscover');
    expect(section.items.map((item) => item.songId)).toEqual([
      'q1',
      'q2',
      'q3',
      'q4',
      'q5',
    ]);
  });

  it('rediscover: recent songs are dropped before the top 20 are taken', async () => {
    const recentIds = Array.from({ length: 25 }, (_, i) => `r${i + 1}`);
    const events = [
      ...recentIds.flatMap((id) => plays(id, [1, 2, 3, 4, 5])),
      ...plays('o1', [40, 50, 60, 70, 80]),
      ...plays('o2', [35, 45, 55, 65]),
      ...plays('o3', [32, 42, 52]),
      ...plays('o4', [60, 70, 80]),
      ...plays('o5', [90, 100, 110]),
    ];
    const { service } = buildService(events, [
      ...songIds(...recentIds),
      ...songIds('o1', 'o2', 'o3', 'o4', 'o5'),
    ]);

    const section = await service.getRediscover('user-1');

    expect(section.items.map((item) => item.songId)).toEqual([
      'o1',
      'o2',
      'o3',
      'o4',
      'o5',
    ]);
  });

  it('artist-mix: seed song first, then recommendations from that seed only', async () => {
    const events = [
      ...plays('a1', [5, 6, 7, 8], {
        artistId: 'artist-a',
        artistName: 'Artist A',
      }),
      ...plays('a2', [9, 10], { artistId: 'artist-a', artistName: 'Artist A' }),
      ...plays('b1', [1, 2, 3], {
        artistId: 'artist-b',
        artistName: 'Artist B',
      }),
      ...plays('b2', [100, 101, 102, 103, 104, 105, 106, 107, 108, 109], {
        artistId: 'artist-b',
        artistName: 'Artist B',
      }),
    ];
    const songs = [
      song('a1', 'Artist A'),
      song('a2', 'Artist A'),
      song('b1', 'Artist B'),
      song('b2', 'Artist B'),
      song('c1', 'Artist C'),
    ];
    const recommendation = {
      getRecommendationsForSingleSeed: jest.fn().mockResolvedValue([
        recTrack('Seed Again', 'Artist A', { youtubeId: 'yt-a1' }),
        recTrack('Library A2', 'Artist A', { youtubeId: 'yt-a2' }),
        recTrack('Unknown One', 'Unknown Artist', {
          youtubeId: 'yt-unknown-1',
        }),
        recTrack('Library C1', 'Artist C', { trackKey: 'key-c1' }),
        recTrack('Unknown Two', 'Unknown Artist', {
          trackKey: 'key-unknown-2',
        }),
      ]),
    };
    const { service, db } = buildService(events, songs, recommendation);

    const section = await service.getArtistMix('user-1');

    expect(recommendation.getRecommendationsForSingleSeed).toHaveBeenCalledWith(
      'a1',
      19,
    );
    // One batched query for youtubeIds, one for trackKeys.
    expect(db.query.songs.findMany).toHaveBeenCalledTimes(2);
    expect(section.title).toBe('Artist A Mix');
    expect(section.items.map((item) => item.songId)).toEqual([
      'a1',
      'a2',
      null,
      'c1',
      null,
    ]);
    expect(section.items[2]).toMatchObject({
      youtubeId: 'yt-unknown-1',
      trackName: 'Unknown One',
    });
    expect(section.items[4]).toMatchObject({ trackKey: 'key-unknown-2' });
  });

  it('artist-mix: fewer than 5 total items means empty items', async () => {
    const events = plays('a1', [1, 2], {
      artistId: 'artist-a',
      artistName: 'Artist A',
    });
    const recommendation = {
      getRecommendationsForSingleSeed: jest
        .fn()
        .mockResolvedValue([
          recTrack('One', 'Artist One', { youtubeId: 'yt-one' }),
          recTrack('Two', 'Artist Two', { youtubeId: 'yt-two' }),
        ]),
    };
    const { service } = buildService(
      events,
      [song('a1', 'Artist A')],
      recommendation,
    );

    await expect(service.getArtistMix('user-1')).resolves.toEqual({
      title: 'Artist A Mix',
      items: [],
    });
  });

  it('artist-mix: no plays in the last 90 days means empty items and no fetch', async () => {
    const events = plays('a1', [100, 101], {
      artistId: 'artist-a',
      artistName: 'Artist A',
    });
    const recommendation = {
      getRecommendationsForSingleSeed: jest.fn(),
    };
    const { service } = buildService(
      events,
      [song('a1', 'Artist A')],
      recommendation,
    );

    await expect(service.getArtistMix('user-1')).resolves.toEqual({
      title: 'Artist Mix',
      items: [],
    });
    expect(
      recommendation.getRecommendationsForSingleSeed,
    ).not.toHaveBeenCalled();
  });

  it('because-you-played: seeded only by the most recent completed play, seed excluded', async () => {
    const events = [
      ...plays('old-1', [5], { completed: true }),
      ...plays('seed-1', [1], { completed: true }),
      ...plays('recent-1', [0.01]),
      ...plays('short-1', [0.005], { completed: true, listened: 10 }),
    ];
    const songs = [
      song('seed-1', 'Seed Artist', { trackName: 'Seed Song' }),
      song('old-1', 'Old Artist'),
      song('recent-1', 'Recent Artist'),
      song('short-1', 'Short Artist'),
    ];
    const recommendation = {
      getRecommendationsForSingleSeed: jest.fn().mockResolvedValue([
        recTrack('Seed Again', 'Seed Artist', { youtubeId: 'yt-seed-1' }),
        ...['U1', 'U2', 'U3', 'U4', 'U5'].map((name) =>
          recTrack(name, 'Unknown Artist', {
            youtubeId: `yt-${name.toLowerCase()}`,
          }),
        ),
      ]),
    };
    const { service } = buildService(events, songs, recommendation);

    const section = await service.getBecauseYouPlayed('user-1');

    expect(recommendation.getRecommendationsForSingleSeed).toHaveBeenCalledWith(
      'seed-1',
      20,
    );
    expect(section.title).toBe('Because you played Seed Song');
    expect(section.items.map((item) => item.trackName)).toEqual([
      'U1',
      'U2',
      'U3',
      'U4',
      'U5',
    ]);
    expect(section.items.every((item) => item.songId === null)).toBe(true);
  });

  it('because-you-played: no completed play means empty items and no fetch', async () => {
    const events = plays('s1', [1, 2]);
    const recommendation = {
      getRecommendationsForSingleSeed: jest.fn(),
    };
    const { service } = buildService(events, songIds('s1'), recommendation);

    await expect(service.getBecauseYouPlayed('user-1')).resolves.toEqual({
      title: 'Because you played',
      items: [],
    });
    expect(
      recommendation.getRecommendationsForSingleSeed,
    ).not.toHaveBeenCalled();
  });

  it('caches on-repeat for 1h, then recomputes after expiry', async () => {
    const ids = ['s1', 's2', 's3', 's4', 's5'];
    const events = ids.flatMap((id) => plays(id, [1, 2]));
    const { service, db } = buildService(events, songIds(...ids));

    const first = await service.getOnRepeat('user-1');
    const second = await service.getOnRepeat('user-1');
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    nowMs += HOUR_MS + 1;
    const third = await service.getOnRepeat('user-1');
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(third.items.map((item) => item.songId)).toEqual(ids);
  });

  it('caches because-you-played for 6h', async () => {
    const events = plays('seed-1', [1], { completed: true });
    const recommendation = {
      getRecommendationsForSingleSeed: jest
        .fn()
        .mockResolvedValue(
          ['U1', 'U2', 'U3', 'U4', 'U5'].map((name) =>
            recTrack(name, 'Unknown Artist', { youtubeId: `yt-${name}` }),
          ),
        ),
    };
    const { service, db } = buildService(
      events,
      [song('seed-1', 'Seed Artist')],
      recommendation,
    );

    await service.getBecauseYouPlayed('user-1');
    nowMs += 2 * HOUR_MS;
    await service.getBecauseYouPlayed('user-1');
    // Seed lookup hits the database on every request, but the cached
    // recommendation payload is reused inside the 6h TTL.
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(
      recommendation.getRecommendationsForSingleSeed,
    ).toHaveBeenCalledTimes(1);

    nowMs += 4 * HOUR_MS + 1;
    await service.getBecauseYouPlayed('user-1');
    expect(db.select).toHaveBeenCalledTimes(3);
    expect(
      recommendation.getRecommendationsForSingleSeed,
    ).toHaveBeenCalledTimes(2);
  });

  it('does not cache a YouTube failure and returns an HTTP error instead', async () => {
    const events = plays('seed-1', [1], { completed: true });
    const recommendation = {
      getRecommendationsForSingleSeed: jest
        .fn()
        .mockRejectedValueOnce(new Error('youtube unavailable'))
        .mockResolvedValue(
          ['U1', 'U2', 'U3', 'U4', 'U5'].map((name) =>
            recTrack(name, 'Unknown Artist', { youtubeId: `yt-${name}` }),
          ),
        ),
    };
    const { service, db } = buildService(
      events,
      [song('seed-1', 'Seed Artist')],
      recommendation,
    );

    await expect(service.getBecauseYouPlayed('user-1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    const section = await service.getBecauseYouPlayed('user-1');
    expect(section.items).toHaveLength(5);
    expect(
      recommendation.getRecommendationsForSingleSeed,
    ).toHaveBeenCalledTimes(2);
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it('does not cache an empty section', async () => {
    const events = ['s1', 's2', 's3'].flatMap((id) => plays(id, [1, 2]));
    const { service, db } = buildService(
      events,
      songIds('s1', 's2', 's3', 's4', 's5'),
    );

    await expect(service.getOnRepeat('user-1')).resolves.toEqual({
      title: 'On Repeat',
      items: [],
    });
    expect(db.select).toHaveBeenCalledTimes(1);

    events.push(...plays('s4', [1, 2]), ...plays('s5', [1, 2]));
    const section = await service.getOnRepeat('user-1');

    expect(db.select).toHaveBeenCalledTimes(2);
    expect(section.items.map((item) => item.songId)).toEqual([
      's1',
      's2',
      's3',
      's4',
      's5',
    ]);
  });

  it('because-you-played: a newly completed play changes the section', async () => {
    const events = plays('seed-1', [1], { completed: true });
    const recommendation = {
      getRecommendationsForSingleSeed: jest.fn(async (seedSongId: string) =>
        [
          `${seedSongId}-t1`,
          `${seedSongId}-t2`,
          `${seedSongId}-t3`,
          `${seedSongId}-t4`,
          `${seedSongId}-t5`,
        ].map((name) =>
          recTrack(name, 'Unknown Artist', { youtubeId: `yt-${name}` }),
        ),
      ),
    };
    const { service, db } = buildService(
      events,
      [
        song('seed-1', 'Seed Artist', { trackName: 'Seed One' }),
        song('seed-2', 'Seed Artist', { trackName: 'Seed Two' }),
      ],
      recommendation,
    );

    const first = await service.getBecauseYouPlayed('user-1');
    expect(first.title).toBe('Because you played Seed One');
    expect(first.items.map((item) => item.trackName)).toContain('seed-1-t1');

    events.push(...plays('seed-2', [0.04], { completed: true }));
    const second = await service.getBecauseYouPlayed('user-1');
    expect(second.title).toBe('Because you played Seed Two');
    expect(second.items.map((item) => item.trackName)).toContain('seed-2-t1');
    expect(recommendation.getRecommendationsForSingleSeed).toHaveBeenCalledWith(
      'seed-2',
      20,
    );

    const third = await service.getBecauseYouPlayed('user-1');
    expect(third).toBe(second);
    expect(
      recommendation.getRecommendationsForSingleSeed,
    ).toHaveBeenCalledTimes(2);
    expect(db.select).toHaveBeenCalledTimes(3);
  });

  it('keeps ranking order with one batched song query', async () => {
    const events = [
      ...plays('s1', [1, 2, 3]),
      ...plays('s2', [1, 9]),
      ...plays('s3', [4, 10]),
      ...plays('s4', [7, 14]),
      ...plays('s5', [20, 25]),
    ];
    // Catalog rows come back in the opposite order to the ranking.
    const { service, db, catalog } = buildService(
      events,
      songIds('s5', 's4', 's3', 's2', 's1'),
    );

    const section = await service.getOnRepeat('user-1');

    expect(section.items.map((item) => item.songId)).toEqual([
      's1',
      's2',
      's3',
      's4',
      's5',
    ]);
    expect(db.query.songs.findMany).toHaveBeenCalledTimes(1);
    expect(catalog.findById).not.toHaveBeenCalled();
  });

  it('falls back to trackKey when the youtubeId lookup misses, youtubeId first', async () => {
    const events = plays('seed-1', [1], { completed: true });
    const recommendation = {
      getRecommendationsForSingleSeed: jest.fn().mockResolvedValue([
        recTrack('Fallback Song', 'Fallback Artist', {
          youtubeId: 'yt-not-in-library',
          trackKey: 'key-lib',
        }),
        recTrack('Both Song', 'Both Artist', {
          youtubeId: 'yt-both',
          trackKey: 'key-lib',
        }),
        recTrack('U1', 'Unknown Artist', { youtubeId: 'yt-u1' }),
        recTrack('U2', 'Unknown Artist', { youtubeId: 'yt-u2' }),
        recTrack('U3', 'Unknown Artist', { youtubeId: 'yt-u3' }),
      ]),
    };
    const { service } = buildService(
      events,
      [
        song('seed-1', 'Seed Artist'),
        song('lib', 'Library Artist'),
        {
          ...song('lib-yt', 'Library Artist'),
          youtubeId: 'yt-both',
          trackKey: 'key-other',
        },
      ],
      recommendation,
    );

    const section = await service.getBecauseYouPlayed('user-1');

    expect(section.items.map((item) => item.songId)).toEqual([
      'lib',
      'lib-yt',
      null,
      null,
      null,
    ]);
  });

  it('emits a library song only once when two recommendations resolve to it', async () => {
    const events = plays('seed-1', [1], { completed: true });
    const recommendation = {
      getRecommendationsForSingleSeed: jest.fn().mockResolvedValue([
        recTrack('U1', 'Unknown Artist', { youtubeId: 'yt-u1' }),
        recTrack('Via Youtube', 'Library Artist', { youtubeId: 'yt-lib' }),
        recTrack('U2', 'Unknown Artist', { youtubeId: 'yt-u2' }),
        recTrack('Via TrackKey', 'Library Artist', {
          youtubeId: 'yt-not-in-library',
          trackKey: 'key-lib',
        }),
        recTrack('Via Youtube Again', 'Library Artist', {
          youtubeId: 'yt-lib',
        }),
        recTrack('U3', 'Unknown Artist', { youtubeId: 'yt-u3' }),
        recTrack('U4', 'Unknown Artist', { youtubeId: 'yt-u4' }),
      ]),
    };
    const { service } = buildService(
      events,
      [song('seed-1', 'Seed Artist'), song('lib', 'Library Artist')],
      recommendation,
    );

    const section = await service.getBecauseYouPlayed('user-1');

    expect(section.items.map((item) => item.songId)).toEqual([
      null,
      'lib',
      null,
      null,
      null,
    ]);
    expect(section.items.map((item) => item.trackName)).toEqual([
      'U1',
      'Song lib',
      'U2',
      'U3',
      'U4',
    ]);
  });

  it('applies the 5-item minimum after library dedupe', async () => {
    const events = plays('seed-1', [1], { completed: true });
    const recommendation = {
      getRecommendationsForSingleSeed: jest.fn().mockResolvedValue([
        recTrack('Via Youtube', 'Library Artist', { youtubeId: 'yt-lib' }),
        recTrack('Via TrackKey', 'Library Artist', {
          trackKey: 'key-lib',
        }),
        recTrack('U1', 'Unknown Artist', { youtubeId: 'yt-u1' }),
        recTrack('U2', 'Unknown Artist', { youtubeId: 'yt-u2' }),
        recTrack('U3', 'Unknown Artist', { youtubeId: 'yt-u3' }),
      ]),
    };
    const { service } = buildService(
      events,
      [song('seed-1', 'Seed Artist'), song('lib', 'Library Artist')],
      recommendation,
    );

    // Five raw recommendations dedupe to four items, below the minimum.
    await expect(service.getBecauseYouPlayed('user-1')).resolves.toEqual({
      title: 'Because you played Song seed-1',
      items: [],
    });
  });

  it('propagates library lookup failures instead of caching degraded items', async () => {
    const events = plays('seed-1', [1], { completed: true });
    const recommendation = {
      getRecommendationsForSingleSeed: jest.fn().mockResolvedValue([
        recTrack('Library Song', 'Library Artist', {
          youtubeId: 'yt-lib',
        }),
        recTrack('U1', 'Unknown Artist', { youtubeId: 'yt-u1' }),
        recTrack('U2', 'Unknown Artist', { youtubeId: 'yt-u2' }),
        recTrack('U3', 'Unknown Artist', { youtubeId: 'yt-u3' }),
        recTrack('U4', 'Unknown Artist', { youtubeId: 'yt-u4' }),
      ]),
    };
    const { service, db } = buildService(
      events,
      [song('seed-1', 'Seed Artist'), song('lib', 'Library Artist')],
      recommendation,
    );
    db.query.songs.findMany.mockRejectedValueOnce(new Error('db down'));

    await expect(service.getBecauseYouPlayed('user-1')).rejects.toThrow(
      'db down',
    );

    const section = await service.getBecauseYouPlayed('user-1');
    expect(section.items[0].songId).toBe('lib');
    expect(
      recommendation.getRecommendationsForSingleSeed,
    ).toHaveBeenCalledTimes(2);
  });

  it('isolates cache and selection per user', async () => {
    const user1Ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
    const user2Ids = ['b1', 'b2', 'b3', 'b4', 'b5'];
    const events = [
      ...user1Ids.flatMap((id) => plays(id, [1, 2], { userId: 'user-1' })),
      ...user2Ids.flatMap((id) => plays(id, [1, 2], { userId: 'user-2' })),
    ];
    const { service, db } = buildService(
      events,
      songIds(...user1Ids, ...user2Ids),
    );

    const first = await service.getOnRepeat('user-1');
    const second = await service.getOnRepeat('user-2');
    const firstAgain = await service.getOnRepeat('user-1');

    expect(first.items.map((item) => item.songId)).toEqual(user1Ids);
    expect(second.items.map((item) => item.songId)).toEqual(user2Ids);
    expect(firstAgain).toBe(first);
    expect(db.select).toHaveBeenCalledTimes(2);
  });
});

function plays(
  songId: string,
  daysAgoList: number[],
  options: {
    userId?: string;
    completed?: boolean;
    listened?: number;
    artistId?: string;
    artistName?: string;
  } = {},
) {
  return daysAgoList.map((daysAgo) => ({
    userId: options.userId ?? 'user-1',
    songId,
    playedAt: new Date(NOW0 - daysAgo * DAY_MS),
    completed: options.completed ?? false,
    durationListenedSeconds: options.listened ?? 60,
    primaryArtistId: options.artistId ?? `artist-${songId}`,
    primaryArtistName: options.artistName ?? `Artist ${songId}`,
  }));
}

function song(
  id: string,
  artistName: string = `Artist ${id}`,
  options: { trackName?: string } = {},
) {
  return {
    id,
    youtubeId: `yt-${id}`,
    trackKey: `key-${id}`,
    trackName: options.trackName ?? `Song ${id}`,
    image: `img-${id}`,
    duration: 200,
    artists: [{ id: `artist-${id}`, name: artistName }],
  };
}

function songIds(...ids: string[]) {
  return ids.map((id) => song(id));
}

function recTrack(
  trackName: string,
  artistName: string,
  options: { youtubeId?: string; trackKey?: string } = {},
) {
  return {
    trackName,
    artistName,
    image: null,
    duration: null,
    trackKey: options.trackKey ?? null,
    youtubeId: options.youtubeId ?? null,
    score: 1,
  };
}

// Fake DB: the select chain returns the fixture plays for the userId (and
// >=30s listened floor) taken from the service where clause, projected to
// the columns the service selects.
function createFakeDb(
  events: ReturnType<typeof plays>,
  songs: ReturnType<typeof song>[],
) {
  const select = jest.fn(() => {
    let whereArg: any;
    const builder: any = {
      from: jest.fn(() => builder),
      leftJoin: jest.fn(() => builder),
      where: jest.fn((arg: any) => {
        whereArg = arg;
        return builder;
      }),
      then: (resolve: any, reject: any) => {
        try {
          const { params } = new PgDialect().sqlToQuery(whereArg);
          const userId = params.find((p) => typeof p === 'string') as
            | string
            | undefined;
          const minListened = params.find((p) => typeof p === 'number') as
            | number
            | undefined;
          resolve(
            events
              .filter(
                (event) =>
                  (!userId || event.userId === userId) &&
                  (minListened === undefined ||
                    event.durationListenedSeconds >= minListened),
              )
              .map((event) => ({
                songId: event.songId,
                playedAt: event.playedAt,
                completed: event.completed,
                primaryArtistId: event.primaryArtistId,
                primaryArtistName: event.primaryArtistName,
              })),
          );
        } catch (error) {
          reject(error);
        }
      },
    };
    return builder;
  });
  const findMany = jest.fn(async (args: any) => {
    const { params } = new PgDialect().sqlToQuery(args.where);
    return songs
      .filter(
        (candidate) =>
          params.includes(candidate.id) ||
          params.includes(candidate.youtubeId) ||
          (candidate.trackKey && params.includes(candidate.trackKey)),
      )
      .map((candidate) => ({
        ...candidate,
        artists: candidate.artists.map((artist) => ({ artist })),
      }));
  });
  return { select, query: { songs: { findMany } } };
}

function buildService(
  events: ReturnType<typeof plays>,
  songs: ReturnType<typeof song>[],
  recommendation: any = {
    getRecommendationsForSingleSeed: jest.fn().mockResolvedValue([]),
  },
) {
  const db = createFakeDb(events, songs);
  const catalog = {
    findById: jest.fn(
      async (id: string) =>
        songs.find((candidate) => candidate.id === id) ?? null,
    ),
  };
  const service = new HomeService(db as any, recommendation, catalog as any);
  return { service, db, catalog, recommendation };
}
