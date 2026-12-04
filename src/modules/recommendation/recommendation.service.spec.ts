import { Logger } from '@nestjs/common';
import { RecommendationService } from './recommendation.service';
import type { LastFmTrackMetadata } from '../../services/lastfm.service';
import { YtMusicService } from '../../services/ytmusic.service';
import { ListeningService } from '../listening/listening.service';
import { SongCatalogService } from '../song/song-catalog.service';

// youtubei.js ships ESM only, which jest cannot load; the service under test
// receives a mocked YtMusicService, so the real client is never needed here.
jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
}));

describe('RecommendationService', () => {
  let service: RecommendationService;
  let ytMusicService: jest.Mocked<Pick<YtMusicService, 'getSimilarTracks'>>;
  let listeningService: jest.Mocked<
    Pick<ListeningService, 'getUserHistory' | 'getRecentTasteSignals'>
  >;
  let songCatalogService: jest.Mocked<Pick<SongCatalogService, 'findById'>>;

  beforeEach(() => {
    ytMusicService = {
      getSimilarTracks: jest.fn(),
    };
    listeningService = {
      getUserHistory: jest.fn(),
      getRecentTasteSignals: jest.fn(),
    };
    listeningService.getRecentTasteSignals.mockResolvedValue([] as any);
    songCatalogService = {
      findById: jest.fn(),
    };

    service = new RecommendationService(
      ytMusicService as any,
      listeningService as any,
      songCatalogService as any,
    );
  });

  it('uses recent songs as seeds, merges similar tracks, dedupes, and returns lastfm ids', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
    ] as any);

    ytMusicService.getSimilarTracks
      .mockResolvedValueOnce([
        {
          title: 'Shared Track',
          artist: 'Shared Artist',
          image: 'https://img/shared.png',
          duration: 180,
          lastfmId: 'shared track-shared artist',
        },
        {
          title: 'Seed Two',
          artist: 'Artist Two',
          image: null,
          duration: null,
          lastfmId: 'seed two-artist two',
        },
      ])
      .mockResolvedValueOnce([
        {
          title: 'Shared Track ',
          artist: ' Shared Artist',
          image: null,
          duration: 181,
          lastfmId: 'shared track-shared artist',
        },
        {
          title: 'Fresh Track',
          artist: 'Fresh Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ]);

    await expect(
      service.getRecommendationsForUser('user-1', 10),
    ).resolves.toEqual([
      {
        trackName: 'Shared Track',
        artistName: 'Shared Artist',
        image: 'https://img/shared.png',
        duration: 180,
        lastfmId: 'shared track-shared artist',
        score: 1.175,
      },
      {
        trackName: 'Fresh Track',
        artistName: 'Fresh Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 0.3536,
      },
    ]);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(2);
  });

  it('caches per-seed results across calls and users', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      {
        title: 'Track One',
        artist: 'Artist One',
        image: null,
        duration: null,
        lastfmId: 'track one-artist one',
      },
      {
        title: 'Track Two',
        artist: 'Artist Two',
        image: null,
        duration: null,
        lastfmId: null,
      },
    ]);

    const first = await service.getRecommendationsForUser('user-1', 1);
    const second = await service.getRecommendationsForUser('user-1', 2);
    const otherUser = await service.getRecommendationsForUser('user-2', 2);

    expect(first).toEqual([
      {
        trackName: 'Track One',
        artistName: 'Artist One',
        image: null,
        duration: null,
        lastfmId: 'track one-artist one',
        score: 1,
      },
    ]);
    expect(second).toHaveLength(2);
    expect(otherUser).toHaveLength(2);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
  });

  it('refetches seeds whose cache entries expired', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      {
        title: 'Track One',
        artist: 'Artist One',
        image: null,
        duration: null,
        lastfmId: null,
      },
    ]);

    const nowSpy = jest.spyOn(Date, 'now');
    try {
      const startedAt = 1_700_000_000_000;
      nowSpy.mockReturnValue(startedAt);
      await service.getRecommendationsForUser('user-1', 5);
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(startedAt + 30 * 24 * 60 * 60 * 1000 + 1);
      await service.getRecommendationsForUser('user-1', 5);
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('evicts the oldest-inserted seed when the cache is full', async () => {
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Cache Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ],
    );

    let seedName = 'seed-0';
    listeningService.getUserHistory.mockImplementation(
      async () =>
        [historyEvent(seedName, `Track ${seedName}`, 'Artist One')] as any,
    );

    for (let i = 0; i < 500; i += 1) {
      seedName = `seed-${i}`;
      await service.getRecommendationsForUser('user-1', 5);
    }
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(500);

    // Re-requesting the first seed hits the cache: still 500 upstream calls.
    seedName = 'seed-0';
    await service.getRecommendationsForUser('user-1', 5);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(500);

    // The 501st distinct seed evicts seed-0, so it is fetched again next time.
    seedName = 'seed-500';
    await service.getRecommendationsForUser('user-1', 5);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(501);

    seedName = 'seed-0';
    await service.getRecommendationsForUser('user-1', 5);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(502);
  });

  it('shares one upstream call between concurrent requests for the same seed', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      () =>
        new Promise<LastFmTrackMetadata[]>((resolve) =>
          setTimeout(
            () =>
              resolve([
                {
                  title: 'Shared Result',
                  artist: 'Shared Artist',
                  image: null,
                  duration: null,
                  lastfmId: null,
                },
              ]),
            10,
          ),
        ),
    );

    const [first, second] = await Promise.all([
      service.getRecommendationsForUser('user-1', 5),
      service.getRecommendationsForUser('user-1', 5),
    ]);

    expect(first).toEqual(second);
    expect(first).toHaveLength(1);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
  });

  it('logs one line per seed for fetched, cache hit, and shared outcomes', async () => {
    const logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => {});
    try {
      listeningService.getUserHistory.mockResolvedValue([
        historyEvent('seed-1', 'Seed One', 'Artist One'),
      ] as any);
      ytMusicService.getSimilarTracks.mockImplementation(
        () =>
          new Promise<LastFmTrackMetadata[]>((resolve) =>
            setTimeout(
              () =>
                resolve([
                  {
                    title: 'Logged Track',
                    artist: 'Logged Artist',
                    image: null,
                    duration: null,
                    lastfmId: null,
                  },
                ]),
              10,
            ),
          ),
      );

      await service.getRecommendationsForUser('user-1', 5);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Radio seed "Seed One" by "Artist One": fetched \(1 tracks, \d+ms\)$/,
        ),
      );

      await service.getRecommendationsForUser('user-1', 5);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Radio seed "Seed One" by "Artist One": cache hit \(1 tracks, \d+ms\)$/,
        ),
      );

      listeningService.getUserHistory.mockResolvedValue([
        historyEvent('seed-2', 'Seed Two', 'Artist Two'),
      ] as any);
      await Promise.all([
        service.getRecommendationsForUser('user-1', 5),
        service.getRecommendationsForUser('user-1', 5),
      ]);
      const sharedLines = logSpy.mock.calls.filter(([message]) =>
        /: shared \(1 tracks, \d+ms\)$/.test(String(message)),
      );
      expect(sharedLines).toHaveLength(1);
      expect(logSpy).toHaveBeenCalledTimes(4);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('runs at most 2 upstream calls concurrently', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
      historyEvent('seed-3', 'Seed Three', 'Artist Three'),
    ] as any);

    let active = 0;
    let maxActive = 0;
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return [
          {
            title: `Similar to ${title}`,
            artist: 'Concurrent Artist',
            image: null,
            duration: null,
            lastfmId: null,
          },
        ];
      },
    );

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(3);
    expect(maxActive).toBe(2);
  });

  it('does not cache failed or empty seed results', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks
      .mockRejectedValueOnce(new Error('upstream down'))
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          title: 'Recovered Track',
          artist: 'Recovered Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ]);

    await expect(
      service.getRecommendationsForUser('user-1', 5),
    ).resolves.toEqual([]);
    await expect(
      service.getRecommendationsForUser('user-1', 5),
    ).resolves.toEqual([]);
    await expect(
      service.getRecommendationsForUser('user-1', 5),
    ).resolves.toEqual([
      {
        trackName: 'Recovered Track',
        artistName: 'Recovered Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 1,
      },
    ]);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(3);
  });

  it('keeps results from healthy seeds when one seed fails', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => {
        if (title === 'Seed One') throw new Error('upstream down');
        return [
          {
            title: 'Healthy Track',
            artist: 'Healthy Artist',
            image: null,
            duration: null,
            lastfmId: null,
          },
        ];
      },
    );

    await expect(
      service.getRecommendationsForUser('user-1', 10),
    ).resolves.toEqual([
      {
        trackName: 'Healthy Track',
        artistName: 'Healthy Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 0.5,
      },
    ]);
  });

  it('excludes and dedupes by title and primary artist', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed Song', 'Seed Artist', false, {
        artists: ['Seed Artist', 'Other Artist'],
      }),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
    ] as any);

    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => {
        if (title === 'Seed Song') {
          return [
            {
              title: 'Seed Song',
              artist: 'Seed Artist, Someone Else',
              image: null,
              duration: null,
              lastfmId: null,
            },
            {
              title: 'Hit Song',
              artist: 'Star Artist, Guest Artist',
              image: null,
              duration: null,
              lastfmId: null,
            },
          ];
        }
        return [
          {
            title: 'Hit Song',
            artist: 'Star Artist',
            image: null,
            duration: null,
            lastfmId: null,
          },
        ];
      },
    );

    await expect(
      service.getRecommendationsForUser('user-1', 10),
    ).resolves.toEqual([
      {
        trackName: 'Hit Song',
        artistName: 'Star Artist, Guest Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 0.8821,
      },
    ]);
  });

  it('drops tracks with an empty normalized title or artist', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      {
        title: '',
        artist: 'Some Artist',
        image: null,
        duration: null,
        lastfmId: null,
      },
      {
        title: 'Some Title',
        artist: '',
        image: null,
        duration: null,
        lastfmId: null,
      },
      {
        title: '!!!',
        artist: '???',
        image: null,
        duration: null,
        lastfmId: null,
      },
      {
        title: 'Kept Track',
        artist: 'Kept Artist',
        image: null,
        duration: null,
        lastfmId: null,
      },
    ]);

    await expect(
      service.getRecommendationsForUser('user-1', 10),
    ).resolves.toEqual([
      {
        trackName: 'Kept Track',
        artistName: 'Kept Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 0.5,
      },
    ]);
  });

  it('returns an empty queue when there are no recent songs', async () => {
    listeningService.getUserHistory.mockResolvedValue([]);

    await expect(
      service.getRecommendationsForUser('user-1', 5),
    ).resolves.toEqual([]);
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalled();
  });

  it('prioritizes the latest song only when it is manual while still blending recent history', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('manual-seed', 'Manual Seed', 'Manual Artist', true),
      historyEvent('auto-seed', 'Auto Seed', 'Auto Artist', false),
    ] as any);

    ytMusicService.getSimilarTracks
      .mockResolvedValueOnce([
        {
          title: 'Manual Similar',
          artist: 'Manual Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          title: 'Auto Similar',
          artist: 'Auto Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ]);

    await expect(
      service.getRecommendationsForUser('user-1', 10),
    ).resolves.toEqual([
      {
        trackName: 'Manual Similar',
        artistName: 'Manual Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 1,
      },
      {
        trackName: 'Auto Similar',
        artistName: 'Auto Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 0.5,
      },
    ]);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(2);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Manual Seed',
      'Manual Artist',
      25,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Auto Seed',
      'Auto Artist',
      25,
    );
  });

  it('keeps normal recency order when the latest song is autoplayed even if older songs were manual', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('auto-seed', 'Auto Seed', 'Auto Artist', false),
      historyEvent('manual-seed', 'Manual Seed', 'Manual Artist', true),
    ] as any);

    ytMusicService.getSimilarTracks
      .mockResolvedValueOnce([
        {
          title: 'Auto Similar',
          artist: 'Auto Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          title: 'Manual Similar',
          artist: 'Manual Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ]);

    await expect(
      service.getRecommendationsForUser('user-1', 10),
    ).resolves.toEqual([
      {
        trackName: 'Auto Similar',
        artistName: 'Auto Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 1,
      },
      {
        trackName: 'Manual Similar',
        artistName: 'Manual Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 0.5,
      },
    ]);

    expect(ytMusicService.getSimilarTracks).toHaveBeenNthCalledWith(
      1,
      'Auto Seed',
      'Auto Artist',
      25,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenNthCalledWith(
      2,
      'Manual Seed',
      'Manual Artist',
      25,
    );
  });

  it('boosts recommendation scores for completed songs with high listened duration', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('strong-seed', 'Strong Seed', 'Strong Artist', false, {
        completed: true,
        durationListenedSeconds: 180,
        songDuration: 200,
      }),
      historyEvent('normal-seed', 'Normal Seed', 'Normal Artist'),
    ] as any);

    ytMusicService.getSimilarTracks
      .mockResolvedValueOnce([
        {
          title: 'Strong Similar',
          artist: 'Strong Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          title: 'Normal Similar',
          artist: 'Normal Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ]);

    await expect(
      service.getRecommendationsForUser('user-1', 10),
    ).resolves.toEqual([
      {
        trackName: 'Strong Similar',
        artistName: 'Strong Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 1.4,
      },
      {
        trackName: 'Normal Similar',
        artistName: 'Normal Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 0.5,
      },
    ]);
  });

  it('uses the anchor song as the first seed and excludes it from results', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('history-1', 'History Song', 'History Artist'),
    ] as any);

    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => {
        if (title === 'Anchor Song') {
          return [
            {
              title: 'Anchor Similar',
              artist: 'Similar Artist',
              image: null,
              duration: null,
              lastfmId: null,
            },
            {
              title: 'Anchor Song',
              artist: 'Anchor Artist',
              image: null,
              duration: null,
              lastfmId: null,
            },
          ];
        }
        return [
          {
            title: 'History Similar',
            artist: 'History Similar Artist',
            image: null,
            duration: null,
            lastfmId: null,
          },
        ];
      },
    );

    await expect(
      service.getRecommendationsForUser('user-1', 10, 'anchor-song-id'),
    ).resolves.toEqual([
      {
        trackName: 'Anchor Similar',
        artistName: 'Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 3,
      },
      {
        trackName: 'History Similar',
        artistName: 'History Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 0.5,
      },
    ]);

    expect(songCatalogService.findById).toHaveBeenCalledWith('anchor-song-id');
    expect(ytMusicService.getSimilarTracks).toHaveBeenNthCalledWith(
      1,
      'Anchor Song',
      'Anchor Artist',
      25,
    );
  });

  it('returns anchor results when the user has no history or taste signals', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getUserHistory.mockResolvedValue([]);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      {
        title: 'Anchor Similar',
        artist: 'Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
      },
    ]);

    await expect(
      service.getRecommendationsForUser('user-1', 10, 'anchor-song-id'),
    ).resolves.toEqual([
      {
        trackName: 'Anchor Similar',
        artistName: 'Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 3,
      },
    ]);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
  });

  it('counts the anchor against the seed limit', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
      historyEvent('seed-3', 'Seed Three', 'Artist Three'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10, 'anchor-song-id');

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(3);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Anchor Song',
      'Anchor Artist',
      25,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed Two',
      'Artist Two',
      25,
    );
  });

  it('adds no history seed once taste signals fill the seed limit', async () => {
    listeningService.getRecentTasteSignals.mockResolvedValue([
      historyEvent('signal-1', 'Signal One', 'Signal Artist One'),
      historyEvent('signal-2', 'Signal Two', 'Signal Artist Two'),
      historyEvent('signal-3', 'Signal Three', 'Signal Artist Three'),
    ] as any);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(3);
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
    );
  });

  it('adds no history seed once the anchor and taste signals fill the seed limit', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getRecentTasteSignals.mockResolvedValue([
      historyEvent('signal-1', 'Signal One', 'Signal Artist One'),
      historyEvent('signal-2', 'Signal Two', 'Signal Artist Two'),
    ] as any);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10, 'anchor-song-id');

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(3);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Anchor Song',
      'Anchor Artist',
      25,
    );
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
    );
  });

  it('falls back to history when the anchor id is unknown', async () => {
    songCatalogService.findById.mockResolvedValue(null);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      {
        title: 'History Similar',
        artist: 'Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
      },
    ]);

    await expect(
      service.getRecommendationsForUser('user-1', 10, 'unknown-id'),
    ).resolves.toEqual([
      {
        trackName: 'History Similar',
        artistName: 'Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
        score: 1,
      },
    ]);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
    );
  });

  it('falls back to history when the anchor lookup fails', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      songCatalogService.findById.mockRejectedValue(new Error('db down'));
      listeningService.getUserHistory.mockResolvedValue([
        historyEvent('seed-1', 'Seed One', 'Artist One'),
      ] as any);
      ytMusicService.getSimilarTracks.mockResolvedValue([
        {
          title: 'History Similar',
          artist: 'Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ]);

      await expect(
        service.getRecommendationsForUser('user-1', 10, 'anchor-song-id'),
      ).resolves.toEqual([
        {
          trackName: 'History Similar',
          artistName: 'Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
          score: 1,
        },
      ]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('anchor-song-id'),
      );
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
        'Seed One',
        'Artist One',
        25,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('logs the cause code and message without SQL or params when the anchor lookup fails', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      songCatalogService.findById.mockRejectedValue(
        Object.assign(
          new Error(
            'Failed query: select * from "songs" where "id" = $1\nparams: secret-song-id',
          ),
          {
            cause: Object.assign(new Error('connection refused'), {
              code: 'ECONNREFUSED',
            }),
          },
        ),
      );
      listeningService.getUserHistory.mockResolvedValue([
        historyEvent('seed-1', 'Seed One', 'Artist One'),
      ] as any);
      ytMusicService.getSimilarTracks.mockResolvedValue([
        {
          title: 'History Similar',
          artist: 'Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ]);

      await service.getRecommendationsForUser('user-1', 10, 'anchor-song-id');

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = String(warnSpy.mock.calls[0][0]);
      expect(message).toContain('anchor-song-id');
      expect(message).toContain('ECONNREFUSED');
      expect(message).toContain('connection refused');
      expect(message).not.toContain('Failed query');
      expect(message).not.toContain('select * from');
      expect(message).not.toContain('secret-song-id');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('ignores an anchor song with no usable title or artist', async () => {
    songCatalogService.findById
      .mockResolvedValueOnce({
        id: 'anchor-no-artists',
        trackName: 'Anchor Song',
        duration: 200,
        artists: [],
      } as any)
      .mockResolvedValueOnce({
        id: 'anchor-empty-names',
        trackName: '!!!',
        duration: 200,
        artists: [{ name: '???', normalizedName: '???' }],
      } as any);
    listeningService.getUserHistory
      .mockResolvedValueOnce([
        historyEvent('seed-1', 'Seed One', 'Artist One'),
      ] as any)
      .mockResolvedValueOnce([
        historyEvent('seed-2', 'Seed Two', 'Artist Two'),
      ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      {
        title: 'History Similar',
        artist: 'Similar Artist',
        image: null,
        duration: null,
        lastfmId: null,
      },
    ]);

    const cases = [
      {
        seedSongId: 'anchor-no-artists',
        title: 'Seed One',
        artist: 'Artist One',
      },
      {
        seedSongId: 'anchor-empty-names',
        title: 'Seed Two',
        artist: 'Artist Two',
      },
    ];
    for (const { seedSongId, title, artist } of cases) {
      ytMusicService.getSimilarTracks.mockClear();
      const results = await service.getRecommendationsForUser(
        'user-1',
        10,
        seedSongId,
      );
      expect(results).toEqual([
        {
          trackName: 'History Similar',
          artistName: 'Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
          score: 1,
        },
      ]);
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
        title,
        artist,
        25,
      );
    }
  });

  it('uses an anchor that duplicates a history song only once', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Dup Song', 'Dup Artist') as any,
    );
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('dup', 'Dup Song', 'Dup Artist'),
      historyEvent('other', 'Other Song', 'Other Artist'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          lastfmId: null,
        },
      ],
    );

    const results = await service.getRecommendationsForUser(
      'user-1',
      10,
      'anchor-song-id',
    );

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(2);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Dup Song',
      'Dup Artist',
      25,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Other Song',
      'Other Artist',
      25,
    );
    expect(results.map((track) => track.trackName)).toEqual([
      'Similar to Dup Song',
      'Similar to Other Song',
    ]);
  });
});

function anchorSong(trackName: string, artistName: string) {
  return {
    id: 'anchor-song-id',
    trackName,
    duration: 200,
    artists: [
      {
        name: artistName,
        normalizedName: artistName.toLowerCase(),
      },
    ],
  };
}

function historyEvent(
  id: string,
  trackName: string,
  artistName: string,
  isManualAdd = false,
  options: {
    completed?: boolean;
    durationListenedSeconds?: number;
    songDuration?: number;
    artists?: string[];
  } = {},
) {
  return {
    id: `event-${id}`,
    isManualAdd,
    completed: options.completed ?? false,
    durationListenedSeconds: options.durationListenedSeconds ?? 0,
    song: {
      id,
      trackName,
      duration: options.songDuration ?? 200,
      artists: (options.artists ?? [artistName]).map((name) => ({
        name,
        normalizedName: name.toLowerCase(),
      })),
    },
  };
}
