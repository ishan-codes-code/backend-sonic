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
          trackKey: 'shared track-shared artist',
        },
        {
          title: 'Seed Two',
          artist: 'Artist Two',
          image: null,
          duration: null,
          trackKey: 'seed two-artist two',
        },
      ])
      .mockResolvedValueOnce([
        {
          title: 'Shared Track ',
          artist: ' Shared Artist',
          image: null,
          duration: 181,
          trackKey: 'shared track-shared artist',
        },
        {
          title: 'Fresh Track',
          artist: 'Fresh Artist',
          image: null,
          duration: null,
          trackKey: null,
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
        trackKey: 'shared track-shared artist',
        youtubeId: null,
        score: 0.675,
      },
      {
        trackName: 'Fresh Track',
        artistName: 'Fresh Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.3536,
      },
    ]);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(2);
  });

  it('passes seed youtubeIds to getSimilarTracks', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One', false, {
        youtubeId: 'seedvid1',
      }),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([]);

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
      'seedvid1',
    );
  });

  it('carries youtubeId on tracks with first-seen winning on merge', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
    ] as any);
    ytMusicService.getSimilarTracks
      .mockResolvedValueOnce([
        {
          title: 'Shared Track',
          artist: 'Shared Artist',
          image: null,
          duration: null,
          trackKey: 'shared track-shared artist',
          youtubeId: 'firstvid',
        },
      ])
      .mockResolvedValueOnce([
        {
          title: 'Shared Track',
          artist: 'Shared Artist',
          image: null,
          duration: null,
          trackKey: 'shared track-shared artist',
          youtubeId: 'secondvid',
        },
      ]);

    const tracks = await service.getRecommendationsForUser('user-1', 10);

    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({
      trackName: 'Shared Track',
      youtubeId: 'firstvid',
    });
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
        trackKey: 'track one-artist one',
      },
      {
        title: 'Track Two',
        artist: 'Artist Two',
        image: null,
        duration: null,
        trackKey: null,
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
        trackKey: 'track one-artist one',
        youtubeId: null,
        score: 0.5,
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
        trackKey: null,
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
          trackKey: null,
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
                  trackKey: null,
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
                    trackKey: null,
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
            trackKey: null,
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
          trackKey: null,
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
        trackKey: null,
        youtubeId: null,
        score: 0.5,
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
            trackKey: null,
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
        trackKey: null,
        youtubeId: null,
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
              trackKey: null,
            },
            {
              title: 'Hit Song',
              artist: 'Star Artist, Guest Artist',
              image: null,
              duration: null,
              trackKey: null,
            },
          ];
        }
        return [
          {
            title: 'Hit Song',
            artist: 'Star Artist',
            image: null,
            duration: null,
            trackKey: null,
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
        trackKey: null,
        youtubeId: null,
        score: 0.5286,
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
        trackKey: null,
      },
      {
        title: 'Some Title',
        artist: '',
        image: null,
        duration: null,
        trackKey: null,
      },
      {
        title: '!!!',
        artist: '???',
        image: null,
        duration: null,
        trackKey: null,
      },
      {
        title: 'Kept Track',
        artist: 'Kept Artist',
        image: null,
        duration: null,
        trackKey: null,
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
        trackKey: null,
        youtubeId: null,
        score: 0.25,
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
          trackKey: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          title: 'Auto Similar',
          artist: 'Auto Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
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
        trackKey: null,
        youtubeId: null,
        score: 0.5,
      },
      {
        trackName: 'Auto Similar',
        artistName: 'Auto Similar Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.5,
      },
    ]);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(2);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Manual Seed',
      'Manual Artist',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Auto Seed',
      'Auto Artist',
      25,
      undefined,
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
          trackKey: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          title: 'Manual Similar',
          artist: 'Manual Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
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
        trackKey: null,
        youtubeId: null,
        score: 0.5,
      },
      {
        trackName: 'Manual Similar',
        artistName: 'Manual Similar Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.5,
      },
    ]);

    expect(ytMusicService.getSimilarTracks).toHaveBeenNthCalledWith(
      1,
      'Auto Seed',
      'Auto Artist',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenNthCalledWith(
      2,
      'Manual Seed',
      'Manual Artist',
      25,
      undefined,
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
          trackKey: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          title: 'Normal Similar',
          artist: 'Normal Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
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
        trackKey: null,
        youtubeId: null,
        score: 0.7,
      },
      {
        trackName: 'Normal Similar',
        artistName: 'Normal Similar Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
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
              trackKey: null,
            },
            {
              title: 'Anchor Song',
              artist: 'Anchor Artist',
              image: null,
              duration: null,
              trackKey: null,
            },
          ];
        }
        return [
          {
            title: 'History Similar',
            artist: 'History Similar Artist',
            image: null,
            duration: null,
            trackKey: null,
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
        trackKey: null,
        youtubeId: null,
        score: 1,
      },
      {
        trackName: 'History Similar',
        artistName: 'History Similar Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.5,
      },
    ]);

    expect(songCatalogService.findById).toHaveBeenCalledWith('anchor-song-id');
    expect(ytMusicService.getSimilarTracks).toHaveBeenNthCalledWith(
      1,
      'Anchor Song',
      'Anchor Artist',
      25,
      undefined,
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
        trackKey: null,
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
        trackKey: null,
        youtubeId: null,
        score: 1,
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
      historyEvent('seed-4', 'Seed Four', 'Artist Four'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10, 'anchor-song-id');

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(4);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Anchor Song',
      'Anchor Artist',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed Two',
      'Artist Two',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed Three',
      'Artist Three',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Seed Four',
      'Artist Four',
      25,
      undefined,
    );
  });

  it('caps taste signals at 2 and fills remaining slots with history', async () => {
    listeningService.getRecentTasteSignals.mockResolvedValue([
      tasteSignal('signal-1', 'Signal One', 'Signal Artist One'),
      tasteSignal('signal-2', 'Signal Two', 'Signal Artist Two'),
      tasteSignal('signal-3', 'Signal Three', 'Signal Artist Three'),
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
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(3);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Signal One',
      'Signal Artist One',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Signal Two',
      'Signal Artist Two',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Signal Three',
      'Signal Artist Three',
      25,
      undefined,
    );
  });

  it('caps total seeds at 4 with anchor, taste, and history', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getRecentTasteSignals.mockResolvedValue([
      tasteSignal('signal-1', 'Signal One', 'Signal Artist One'),
      tasteSignal('signal-2', 'Signal Two', 'Signal Artist Two'),
    ] as any);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10, 'anchor-song-id');

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(4);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Anchor Song',
      'Anchor Artist',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Seed Two',
      'Artist Two',
      25,
      undefined,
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
        trackKey: null,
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
        trackKey: null,
        youtubeId: null,
        score: 0.5,
      },
    ]);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
      undefined,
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
          trackKey: null,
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
          trackKey: null,
          youtubeId: null,
          score: 0.5,
        },
      ]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('anchor-song-id'),
      );
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
        'Seed One',
        'Artist One',
        25,
        undefined,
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
          trackKey: null,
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
        trackKey: null,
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
          trackKey: null,
          youtubeId: null,
          score: 0.5,
        },
      ]);
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
        title,
        artist,
        25,
        undefined,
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
          trackKey: null,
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
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Other Song',
      'Other Artist',
      25,
      undefined,
    );
    expect(results.map((track) => track.trackName)).toEqual([
      'Similar to Dup Song',
      'Similar to Other Song',
    ]);
  });

  it('qualifies history at 30s but not at 29s', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('just-below', 'Below Song', 'Below Artist', false, {
        durationListenedSeconds: 29,
        songDuration: 200,
      }),
      historyEvent('boundary', 'Boundary Song', 'Boundary Artist', false, {
        durationListenedSeconds: 30,
        songDuration: 200,
      }),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Boundary Song',
      'Boundary Artist',
      25,
      undefined,
    );
  });

  it('qualifies history at exactly half the song duration', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('just-below-half', 'Below Half', 'Half Artist', false, {
        durationListenedSeconds: 19,
        songDuration: 40,
      }),
      historyEvent('exact-half', 'Exact Half', 'Half Artist', false, {
        durationListenedSeconds: 20,
        songDuration: 40,
      }),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Exact Half',
      'Half Artist',
      25,
      undefined,
    );
  });

  it('requires 30s when song duration is missing or zero', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('short-no-duration', 'No Duration', 'No Artist', false, {
        durationListenedSeconds: 10,
        songDuration: 0,
      }),
      historyEvent('long-no-duration', 'Long No Duration', 'No Artist', false, {
        durationListenedSeconds: 30,
        songDuration: 0,
      }),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Long No Duration',
      'No Artist',
      25,
      undefined,
    );
  });

  it('does not filter taste signals or the anchor by listen duration', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getRecentTasteSignals.mockResolvedValue([
      {
        id: 'signal-short',
        durationListenedSeconds: 0,
        song: {
          id: 'taste-1',
          trackName: 'Taste Song',
          duration: 200,
          artists: [{ name: 'Taste Artist', normalizedName: 'taste artist' }],
        },
      },
    ] as any);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('short', 'Short Song', 'Short Artist', false, {
        durationListenedSeconds: 5,
        songDuration: 200,
      }),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10, 'anchor-song-id');

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(2);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Anchor Song',
      'Anchor Artist',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Taste Song',
      'Taste Artist',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Short Song',
      'Short Artist',
      25,
      undefined,
    );
  });

  it('fills up to 4 history seeds without anchor or taste signals', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
      historyEvent('seed-3', 'Seed Three', 'Artist Three'),
      historyEvent('seed-4', 'Seed Four', 'Artist Four'),
      historyEvent('seed-5', 'Seed Five', 'Artist Five'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(4);
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Seed Five',
      'Artist Five',
      25,
      undefined,
    );
  });

  it('uses 1 taste signal plus history to fill 4 seeds', async () => {
    listeningService.getRecentTasteSignals.mockResolvedValue([
      tasteSignal('signal-1', 'Signal One', 'Signal Artist One'),
    ] as any);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
      historyEvent('seed-3', 'Seed Three', 'Artist Three'),
      historyEvent('seed-4', 'Seed Four', 'Artist Four'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(4);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Signal One',
      'Signal Artist One',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed Three',
      'Artist Three',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Seed Four',
      'Artist Four',
      25,
      undefined,
    );
  });

  it('caps 5 taste signals at the 2 newest and fills with history', async () => {
    listeningService.getRecentTasteSignals.mockResolvedValue([
      tasteSignal('signal-1', 'Signal One', 'Signal Artist One'),
      tasteSignal('signal-2', 'Signal Two', 'Signal Artist Two'),
      tasteSignal('signal-3', 'Signal Three', 'Signal Artist Three'),
      tasteSignal('signal-4', 'Signal Four', 'Signal Artist Four'),
      tasteSignal('signal-5', 'Signal Five', 'Signal Artist Five'),
    ] as any);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10);

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(4);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Signal One',
      'Signal Artist One',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Signal Two',
      'Signal Artist Two',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Signal Three',
      'Signal Artist Three',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed Two',
      'Artist Two',
      25,
      undefined,
    );
  });

  it('fills anchor plus 5 taste signals plus history to 4 seeds', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getRecentTasteSignals.mockResolvedValue([
      tasteSignal('signal-1', 'Signal One', 'Signal Artist One'),
      tasteSignal('signal-2', 'Signal Two', 'Signal Artist Two'),
      tasteSignal('signal-3', 'Signal Three', 'Signal Artist Three'),
      tasteSignal('signal-4', 'Signal Four', 'Signal Artist Four'),
      tasteSignal('signal-5', 'Signal Five', 'Signal Artist Five'),
    ] as any);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10, 'anchor-song-id');

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(4);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Anchor Song',
      'Anchor Artist',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Signal One',
      'Signal Artist One',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Signal Two',
      'Signal Artist Two',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Seed One',
      'Artist One',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalledWith(
      'Seed Two',
      'Artist Two',
      25,
      undefined,
    );
  });

  it('skips duplicate songs across anchor, taste, and history slots', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Dup Song', 'Dup Artist') as any,
    );
    listeningService.getRecentTasteSignals.mockResolvedValue([
      tasteSignal('dup', 'Dup Song', 'Dup Artist'),
      tasteSignal('taste-1', 'Taste Song', 'Taste Artist'),
      tasteSignal('taste-1-dup', 'Taste Song', 'Taste Artist'),
      tasteSignal('taste-2', 'Taste Two', 'Taste Artist Two'),
    ] as any);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('dup', 'Dup Song', 'Dup Artist'),
      historyEvent('taste-dup', 'Taste Song', 'Taste Artist'),
      historyEvent('history-1', 'History Song', 'History Artist'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await service.getRecommendationsForUser('user-1', 10, 'anchor-song-id');

    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(4);
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Dup Song',
      'Dup Artist',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Taste Song',
      'Taste Artist',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'Taste Two',
      'Taste Artist Two',
      25,
      undefined,
    );
    expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
      'History Song',
      'History Artist',
      25,
      undefined,
    );
  });

  it('applies fixed seed weights of 1.0, 0.8, and 0.5', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getRecentTasteSignals.mockResolvedValue([
      tasteSignal('signal-1', 'Taste Song', 'Taste Artist'),
    ] as any);
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('history-1', 'History Song', 'History Artist'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => [
        {
          title: `Similar to ${title}`,
          artist: `${title} Artist`,
          image: null,
          duration: null,
          trackKey: null,
        },
      ],
    );

    await expect(
      service.getRecommendationsForUser('user-1', 10, 'anchor-song-id'),
    ).resolves.toEqual([
      {
        trackName: 'Similar to Anchor Song',
        artistName: 'Anchor Song Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 1,
      },
      {
        trackName: 'Similar to Taste Song',
        artistName: 'Taste Song Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.8,
      },
      {
        trackName: 'Similar to History Song',
        artistName: 'History Song Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.5,
      },
    ]);
  });

  it('scales history seeds by half the listening-signal weight', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('low', 'Low Song', 'Low Artist', false, {
        durationListenedSeconds: 30,
        songDuration: 200,
      }),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      {
        title: 'Low Similar',
        artist: 'Low Similar Artist',
        image: null,
        duration: null,
        trackKey: null,
      },
    ]);

    await expect(
      service.getRecommendationsForUser('user-1', 10),
    ).resolves.toEqual([
      {
        trackName: 'Low Similar',
        artistName: 'Low Similar Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.4,
      },
    ]);
  });

  it('decays scores by 1/sqrt(resultRank+1) within a seed', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getUserHistory.mockResolvedValue([]);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      { title: 'First', artist: 'First Artist', image: null, duration: null, trackKey: null },
      { title: 'Second', artist: 'Second Artist', image: null, duration: null, trackKey: null },
      { title: 'Third', artist: 'Third Artist', image: null, duration: null, trackKey: null },
    ]);

    await expect(
      service.getRecommendationsForUser('user-1', 10, 'anchor-song-id'),
    ).resolves.toEqual([
      {
        trackName: 'First',
        artistName: 'First Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 1,
      },
      {
        trackName: 'Second',
        artistName: 'Second Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.7071,
      },
      {
        trackName: 'Third',
        artistName: 'Third Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.5774,
      },
    ]);
  });

  it('keeps the 35% bonus for tracks found by several seeds', async () => {
    songCatalogService.findById.mockResolvedValue(
      anchorSong('Anchor Song', 'Anchor Artist') as any,
    );
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('history-1', 'History Song', 'History Artist'),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(async (title: string) => {
      if (title === 'Anchor Song') {
        return [
          {
            title: 'Shared Track',
            artist: 'Shared Artist',
            image: null,
            duration: null,
            trackKey: null,
          },
        ];
      }
      return [
        {
          title: 'Shared Track',
          artist: 'Shared Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
        {
          title: 'History Only',
          artist: 'History Only Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ];
    });

    await expect(
      service.getRecommendationsForUser('user-1', 10, 'anchor-song-id'),
    ).resolves.toEqual([
      {
        trackName: 'Shared Track',
        artistName: 'Shared Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 1.175,
      },
      {
        trackName: 'History Only',
        artistName: 'History Only Artist',
        image: null,
        duration: null,
        trackKey: null,
        youtubeId: null,
        score: 0.3536,
      },
    ]);
  });

  it('excludes candidates matching non-seed and non-qualifying history rows', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('seed-2', 'Seed Two', 'Artist Two'),
      historyEvent('seed-3', 'Seed Three', 'Artist Three'),
      historyEvent('seed-4', 'Seed Four', 'Artist Four'),
      historyEvent('seed-5', 'Seed Five', 'Artist Five'),
      historyEvent('short', 'Short Song', 'Short Artist', false, {
        durationListenedSeconds: 5,
        songDuration: 200,
      }),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(
      async (title: string) => {
        if (title === 'Seed One') {
          return [
            {
              title: 'Seed Five',
              artist: 'Artist Five',
              image: null,
              duration: null,
              trackKey: null,
            },
            {
              title: 'Short Song',
              artist: 'Short Artist',
              image: null,
              duration: null,
              trackKey: null,
            },
            {
              title: 'Fresh Track',
              artist: 'Fresh Artist',
              image: null,
              duration: null,
              trackKey: null,
            },
          ];
        }
        return [
          {
            title: `Similar to ${title}`,
            artist: `${title} Artist`,
            image: null,
            duration: null,
            trackKey: null,
          },
        ];
      },
    );

    const results = await service.getRecommendationsForUser('user-1', 10);

    const keys = results.map((t) => `${t.trackName}:${t.artistName}`);
    expect(keys).not.toContain('Seed Five:Artist Five');
    expect(keys).not.toContain('Short Song:Short Artist');
    expect(keys).toContain('Fresh Track:Fresh Artist');
    expect(listeningService.getUserHistory).toHaveBeenCalledTimes(1);
    expect(listeningService.getUserHistory).toHaveBeenCalledWith(
      'user-1',
      40,
      0,
    );
  });

  it('excludes history matches by primary artist', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
      historyEvent('feat', 'Feat Song', 'Feat Artist', false, {
        durationListenedSeconds: 5,
        songDuration: 200,
        artists: ['Feat Artist', 'Guest Artist'],
      }),
    ] as any);
    ytMusicService.getSimilarTracks.mockImplementation(async () => [
      {
        title: 'Feat Song',
        artist: 'Feat Artist, Someone Else',
        image: null,
        duration: null,
        trackKey: null,
      },
      {
        title: 'Fresh Track',
        artist: 'Fresh Artist',
        image: null,
        duration: null,
        trackKey: null,
      },
    ]);

    const results = await service.getRecommendationsForUser('user-1', 10);

    expect(results.map((t) => t.trackName)).toEqual(['Fresh Track']);
  });

  it('limits each primary artist to 3 tracks and appends the rest', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      { title: 'Same One', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Two', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Three', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Four', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Other One', artist: 'Other Artist', image: null, duration: null, trackKey: null },
    ]);

    const results = await service.getRecommendationsForUser('user-1', 10);

    expect(results.map((t) => t.trackName)).toEqual([
      'Same One',
      'Same Two',
      'Same Three',
      'Other One',
      'Same Four',
    ]);
    expect(results.map((t) => t.score)).toEqual([
      0.5, 0.3536, 0.2887, 0.2236, 0.25,
    ]);
  });

  it('groups featured artist spellings under the primary artist', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      { title: 'Same One', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Two', artist: 'Same Artist, Guest', image: null, duration: null, trackKey: null },
      { title: 'Same Three', artist: 'Same Artist & Other', image: null, duration: null, trackKey: null },
      { title: 'Same Four', artist: 'same artist', image: null, duration: null, trackKey: null },
      { title: 'Other One', artist: 'Other Artist', image: null, duration: null, trackKey: null },
    ]);

    const results = await service.getRecommendationsForUser('user-1', 10);

    expect(results.map((t) => t.trackName)).toEqual([
      'Same One',
      'Same Two',
      'Same Three',
      'Other One',
      'Same Four',
    ]);
  });

  it('keeps the batch full when one artist exceeds the limit', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      { title: 'Same One', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Two', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Three', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Four', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Five', artist: 'Same Artist', image: null, duration: null, trackKey: null },
    ]);

    const results = await service.getRecommendationsForUser('user-1', 5);

    expect(results).toHaveLength(5);
    expect(results.map((t) => t.trackName)).toEqual([
      'Same One',
      'Same Two',
      'Same Three',
      'Same Four',
      'Same Five',
    ]);
  });

  it('applies the artist limit before slicing to the requested batch', async () => {
    listeningService.getUserHistory.mockResolvedValue([
      historyEvent('seed-1', 'Seed One', 'Artist One'),
    ] as any);
    ytMusicService.getSimilarTracks.mockResolvedValue([
      { title: 'Same One', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Two', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Three', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Same Four', artist: 'Same Artist', image: null, duration: null, trackKey: null },
      { title: 'Other One', artist: 'Other Artist', image: null, duration: null, trackKey: null },
      { title: 'Other Two', artist: 'Other Artist', image: null, duration: null, trackKey: null },
    ]);

    const results = await service.getRecommendationsForUser('user-1', 4);

    expect(results.map((t) => t.trackName)).toEqual([
      'Same One',
      'Same Two',
      'Same Three',
      'Other One',
    ]);
  });

  describe('getRecommendationsForSingleSeed', () => {
    it('uses only the anchor seed, excludes it, and dedupes', async () => {
      songCatalogService.findById.mockResolvedValue(
        anchorSong('Anchor Song', 'Anchor Artist') as any,
      );
      listeningService.getUserHistory.mockResolvedValue([
        historyEvent('history-1', 'History Song', 'History Artist'),
      ] as any);
      ytMusicService.getSimilarTracks.mockResolvedValue([
        {
          title: 'Anchor Similar',
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
        {
          title: 'Anchor Song',
          artist: 'Anchor Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
        {
          title: ' Anchor Similar ',
          artist: 'Similar Artist',
          image: null,
          duration: null,
          trackKey: null,
        },
      ]);

      const tracks = await service.getRecommendationsForSingleSeed(
        'anchor-song-id',
        10,
      );

      expect(tracks.map((t) => t.trackName)).toEqual(['Anchor Similar']);
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledTimes(1);
      expect(ytMusicService.getSimilarTracks).toHaveBeenCalledWith(
        'Anchor Song',
        'Anchor Artist',
        25,
        undefined,
      );
      expect(listeningService.getUserHistory).not.toHaveBeenCalled();
      expect(listeningService.getRecentTasteSignals).not.toHaveBeenCalled();
    });

    it('propagates similar-track fetch failures', async () => {
      songCatalogService.findById.mockResolvedValue(
        anchorSong('Anchor Song', 'Anchor Artist') as any,
      );
      ytMusicService.getSimilarTracks.mockRejectedValue(
        new Error('youtube unavailable'),
      );

      await expect(
        service.getRecommendationsForSingleSeed('anchor-song-id', 10),
      ).rejects.toThrow('youtube unavailable');
    });

    it('returns [] without fetching when the anchor song is missing', async () => {
      songCatalogService.findById.mockResolvedValue(null);

      await expect(
        service.getRecommendationsForSingleSeed('missing-id', 10),
      ).resolves.toEqual([]);
      expect(ytMusicService.getSimilarTracks).not.toHaveBeenCalled();
    });

    it('applies the per-artist limit before slicing', async () => {
      songCatalogService.findById.mockResolvedValue(
        anchorSong('Anchor Song', 'Anchor Artist') as any,
      );
      ytMusicService.getSimilarTracks.mockResolvedValue([
        { title: 'Same One', artist: 'Same Artist', image: null, duration: null, trackKey: null },
        { title: 'Same Two', artist: 'Same Artist', image: null, duration: null, trackKey: null },
        { title: 'Same Three', artist: 'Same Artist', image: null, duration: null, trackKey: null },
        { title: 'Same Four', artist: 'Same Artist', image: null, duration: null, trackKey: null },
        { title: 'Other One', artist: 'Other Artist', image: null, duration: null, trackKey: null },
      ]);

      const tracks = await service.getRecommendationsForSingleSeed(
        'anchor-song-id',
        4,
      );

      expect(tracks.map((t) => t.trackName)).toEqual([
        'Same One',
        'Same Two',
        'Same Three',
        'Other One',
      ]);
    });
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
    youtubeId?: string;
  } = {},
) {
  return {
    id: `event-${id}`,
    isManualAdd,
    completed: options.completed ?? false,
    durationListenedSeconds: options.durationListenedSeconds ?? 60,
    song: {
      id,
      trackName,
      duration: options.songDuration ?? 200,
      youtubeId: options.youtubeId,
      artists: (options.artists ?? [artistName]).map((name) => ({
        name,
        normalizedName: name.toLowerCase(),
      })),
    },
  };
}

function tasteSignal(id: string, trackName: string, artistName: string) {
  return {
    id: `signal-${id}`,
    song: {
      id,
      trackName,
      duration: 200,
      artists: [
        {
          name: artistName,
          normalizedName: artistName.toLowerCase(),
        },
      ],
    },
  };
}
