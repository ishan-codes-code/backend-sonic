import { Logger } from '@nestjs/common';
import {
  pickBestThumbnail,
  upscaleYtmThumbnailUrl,
  YtMusicService,
} from './ytmusic.service';
import { Innertube } from 'youtubei.js';

jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/unbound-method
const mockCreate = Innertube.create as unknown as jest.Mock;

describe('YtMusicService', () => {
  let service: YtMusicService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new YtMusicService();
  });

  function mockMusic(searchResult: unknown, upNextResult: unknown) {
    const search = jest.fn().mockResolvedValue(searchResult);
    const getUpNext = jest.fn().mockResolvedValue(upNextResult);
    mockCreate.mockResolvedValue({ music: { search, getUpNext } });
    return { search, getUpNext };
  }

  function searchResult(seedId: string) {
    return { contents: [{ contents: [{ id: seedId, title: 'Seed Song' }] }] };
  }

  it('searches the seed song and maps up-next items to similar tracks', async () => {
    const { search, getUpNext } = mockMusic(searchResult('seed1'), {
      contents: [
        {
          video_id: 'seed1',
          title: 'Seed Song',
          artists: [{ name: 'Seed Artist' }],
          thumbnail: [{ url: 'https://img/seed.png', width: 60 }],
          duration: { text: '3:00', seconds: 180 },
        },
        {
          video_id: 'vid1',
          title: { toString: () => 'Mapped Title' },
          artists: [{ name: 'A One' }, { name: 'A Two' }],
          thumbnail: [
            { url: 'https://img/small.png', width: 60 },
            { url: 'https://img/big.png', width: 544 },
          ],
          duration: { text: '4:15', seconds: 255 },
        },
        {
          primary: {
            video_id: 'vid2',
            title: 'Wrapped Title',
            artists: [{ name: 'Solo Artist' }],
            thumbnail: [{ url: 'https://img/wrapped.png', width: 120 }],
            duration: { text: '2:00', seconds: 120 },
          },
        },
      ],
    });

    await expect(
      service.getSimilarTracks('Seed Song', 'Seed Artist', 10),
    ).resolves.toEqual([
      {
        title: 'Mapped Title',
        artist: 'A One, A Two',
        image: 'https://img/big.png',
        duration: 255,
        trackKey: 'mapped title-a one a two',
        youtubeId: 'vid1',
      },
      {
        title: 'Wrapped Title',
        artist: 'Solo Artist',
        image: 'https://img/wrapped.png',
        duration: 120,
        trackKey: 'wrapped title-solo artist',
        youtubeId: 'vid2',
      },
    ]);
    expect(search).toHaveBeenCalledWith('Seed Song Seed Artist', {
      type: 'song',
    });
    expect(getUpNext).toHaveBeenCalledWith('seed1');
  });

  it('returns at most limit tracks', async () => {
    mockMusic(searchResult('seed1'), {
      contents: [
        { video_id: 'seed1', title: 'Seed', artists: [{ name: 'A' }] },
        { video_id: 'v1', title: 'One', artists: [{ name: 'A' }] },
        { video_id: 'v2', title: 'Two', artists: [{ name: 'B' }] },
        { video_id: 'v3', title: 'Three', artists: [{ name: 'C' }] },
      ],
    });

    const tracks = await service.getSimilarTracks('Seed', 'A', 2);

    expect(tracks.map((track) => track.title)).toEqual(['One', 'Two']);
  });

  it('excludes items with an empty title or artist', async () => {
    mockMusic(searchResult('seed1'), {
      contents: [
        { video_id: 'v1', artists: [{ name: 'Has Artist' }] },
        { video_id: 'v2', title: '', artists: [{ name: 'Has Artist' }] },
        { video_id: 'v3', title: 'Has Title' },
        { video_id: 'v4', title: 'Has Title', artists: [] },
        { video_id: 'v5', title: 'Has Title', artists: [{ name: '' }] },
        { video_id: 'v6', title: 'Valid', artists: [{ name: 'Valid Artist' }] },
      ],
    });

    const tracks = await service.getSimilarTracks('Seed', 'A', 10);

    expect(tracks.map((track) => track.title)).toEqual(['Valid']);
  });

  it('tolerates missing thumbnail, duration, and wrapper fields', async () => {
    mockMusic(searchResult('seed1'), {
      contents: [
        { primary: null },
        { playlist_video: {} },
        {
          video_id: 'v1',
          title: 'No Extras',
          artists: [{ name: 'Bare Artist' }],
        },
        {
          video_id: 'v2',
          title: 'Empty Extras',
          artists: [{ name: 'Bare Artist' }],
          thumbnail: [],
          duration: null,
        },
        {
          video_id: 'v3',
          title: 'Partial Extras',
          artists: [{ name: 'Bare Artist' }],
          thumbnail: [{ width: 100 }, { url: '', width: 200 }],
          duration: { text: '1:00' },
        },
      ],
    });

    await expect(service.getSimilarTracks('Seed', 'A', 10)).resolves.toEqual([
      {
        title: 'No Extras',
        artist: 'Bare Artist',
        image: null,
        duration: null,
        trackKey: 'no extras-bare artist',
        youtubeId: 'v1',
      },
      {
        title: 'Empty Extras',
        artist: 'Bare Artist',
        image: null,
        duration: null,
        trackKey: 'empty extras-bare artist',
        youtubeId: 'v2',
      },
      {
        title: 'Partial Extras',
        artist: 'Bare Artist',
        image: null,
        duration: null,
        trackKey: 'partial extras-bare artist',
        youtubeId: 'v3',
      },
    ]);
  });

  it('returns an empty list when search finds no song', async () => {
    const { getUpNext } = mockMusic({ contents: [] }, { contents: [] });

    await expect(
      service.getSimilarTracks('Unknown', 'Nobody', 10),
    ).resolves.toEqual([]);
    expect(getUpNext).not.toHaveBeenCalled();
  });

  it('returns an empty list for a non-positive limit without calling upstream', async () => {
    const { search } = mockMusic(searchResult('seed1'), { contents: [] });

    await expect(service.getSimilarTracks('Seed', 'A', 0)).resolves.toEqual([]);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it('propagates upstream errors', async () => {
    const search = jest.fn().mockRejectedValue(new Error('yt is down'));
    mockCreate.mockResolvedValue({ music: { search, getUpNext: jest.fn() } });

    await expect(service.getSimilarTracks('Seed', 'A', 10)).rejects.toThrow(
      'yt is down',
    );
  });

  it('times out slow upstream calls', async () => {
    jest.useFakeTimers();
    try {
      const search = jest.fn().mockReturnValue(new Promise(() => {}));
      mockCreate.mockResolvedValue({ music: { search, getUpNext: jest.fn() } });

      const promise = service.getSimilarTracks('Seed', 'A', 10);
      const assertion = expect(promise).rejects.toThrow(/timed out/);
      await jest.advanceTimersByTimeAsync(8000);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not cache a failed Innertube creation', async () => {
    mockCreate
      .mockRejectedValueOnce(new Error('create failed'))
      .mockResolvedValue({
        music: {
          search: jest.fn().mockResolvedValue(searchResult('seed1')),
          getUpNext: jest.fn().mockResolvedValue({
            contents: [
              {
                video_id: 'v1',
                title: 'Recovered',
                artists: [{ name: 'Comeback Artist' }],
              },
            ],
          }),
        },
      });

    await expect(service.getSimilarTracks('Seed', 'A', 10)).rejects.toThrow(
      'create failed',
    );
    await expect(service.getSimilarTracks('Seed', 'A', 10)).resolves.toEqual([
      {
        title: 'Recovered',
        artist: 'Comeback Artist',
        image: null,
        duration: null,
        trackKey: 'recovered-comeback artist',
        youtubeId: 'v1',
      },
    ]);
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('resets the session after a mid-call failure so the next call starts fresh', async () => {
    const search = jest
      .fn()
      .mockRejectedValueOnce(new Error('search down'))
      .mockResolvedValue(searchResult('seed1'));
    const getUpNext = jest.fn().mockResolvedValue({
      contents: [
        {
          video_id: 'v1',
          title: 'Fresh Start',
          artists: [{ name: 'New Session Artist' }],
        },
      ],
    });
    mockCreate.mockResolvedValue({ music: { search, getUpNext } });

    await expect(service.getSimilarTracks('Seed', 'A', 10)).rejects.toThrow(
      'search down',
    );
    await expect(service.getSimilarTracks('Seed', 'A', 10)).resolves.toEqual([
      {
        title: 'Fresh Start',
        artist: 'New Session Artist',
        image: null,
        duration: null,
        trackKey: 'fresh start-new session artist',
        youtubeId: 'v1',
      },
    ]);
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('does not let a stale call wipe a newer session', async () => {
    let rejectFirstSearch!: (error: Error) => void;
    const firstSearch = new Promise<never>((_, reject) => {
      rejectFirstSearch = reject;
    });
    const search = jest
      .fn()
      .mockReturnValueOnce(firstSearch)
      .mockRejectedValueOnce(new Error('fast failure'))
      .mockResolvedValue({ contents: [] });
    mockCreate.mockResolvedValue({
      music: { search, getUpNext: jest.fn() },
    });

    const staleCall = service.getSimilarTracks('Stale', 'A', 5);
    await new Promise((resolve) => setImmediate(resolve));
    await expect(service.getSimilarTracks('Fast', 'B', 5)).rejects.toThrow(
      'fast failure',
    );
    await expect(service.getSimilarTracks('Next', 'C', 5)).resolves.toEqual([]);
    rejectFirstSearch(new Error('stale failure'));
    await expect(staleCall).rejects.toThrow('stale failure');
    await expect(service.getSimilarTracks('Last', 'D', 5)).resolves.toEqual([]);

    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('warm-up swallows a rejected creation and warns once', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      const search = jest.fn().mockResolvedValue(searchResult('seed1'));
      mockCreate
        .mockRejectedValueOnce(new Error('warmup down'))
        .mockResolvedValue({
          music: {
            search,
            getUpNext: jest.fn().mockResolvedValue({ contents: [] }),
          },
        });

      service.onModuleInit();
      expect(mockCreate).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setImmediate(resolve));

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('warmup down'),
      );

      await expect(service.getSimilarTracks('Seed', 'A', 10)).resolves.toEqual(
        [],
      );
      expect(mockCreate).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('warm-up swallows a synchronous throw and warns once', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      mockCreate
        .mockImplementationOnce(() => {
          throw new Error('sync boom');
        })
        .mockResolvedValue({
          music: {
            search: jest.fn().mockResolvedValue(searchResult('seed1')),
            getUpNext: jest.fn().mockResolvedValue({ contents: [] }),
          },
        });

      service.onModuleInit();

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('sync boom'),
      );

      await expect(service.getSimilarTracks('Seed', 'A', 10)).resolves.toEqual(
        [],
      );
      expect(mockCreate).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('does not let a late creation failure wipe a newer session', async () => {
    jest.useFakeTimers();
    try {
      let rejectFirstCreation!: (error: Error) => void;
      const firstCreation = new Promise<never>((_, reject) => {
        rejectFirstCreation = reject;
      });
      mockCreate.mockReturnValueOnce(firstCreation).mockResolvedValue({
        music: {
          search: jest.fn().mockResolvedValue(searchResult('seed1')),
          getUpNext: jest.fn().mockResolvedValue({ contents: [] }),
        },
      });

      const timedOut = service.getSimilarTracks('Slow', 'A', 5);
      const timeoutAssertion = expect(timedOut).rejects.toThrow(/timed out/);
      await jest.advanceTimersByTimeAsync(8000);
      await timeoutAssertion;

      await expect(service.getSimilarTracks('Next', 'B', 5)).resolves.toEqual(
        [],
      );
      expect(mockCreate).toHaveBeenCalledTimes(2);

      rejectFirstCreation(new Error('late creation failure'));
      // Reactions run in attach order and the service attached first, so
      // awaiting our own branch guarantees its handler has already run.
      await firstCreation.catch(() => undefined);
      await expect(service.getSimilarTracks('Last', 'C', 5)).resolves.toEqual(
        [],
      );
      expect(mockCreate).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  describe('getSimilarTracks with seedVideoId', () => {
    it('skips the text search and reads up-next directly', async () => {
      const search = jest.fn();
      const getUpNext = jest.fn().mockResolvedValue({
        contents: [
          {
            video_id: 'seed9',
            title: 'Seed Song',
            artists: [{ name: 'Seed Artist' }],
          },
          {
            video_id: 'sim1',
            title: 'Similar One',
            artists: [{ name: 'Other Artist' }],
          },
        ],
      });
      mockCreate.mockResolvedValue({ music: { search, getUpNext } });

      await expect(
        service.getSimilarTracks('Seed Song', 'Seed Artist', 10, 'seed9'),
      ).resolves.toEqual([
        {
          title: 'Similar One',
          artist: 'Other Artist',
          image: null,
          duration: null,
          trackKey: 'similar one-other artist',
          youtubeId: 'sim1',
        },
      ]);
      expect(search).not.toHaveBeenCalled();
      expect(getUpNext).toHaveBeenCalledWith('seed9');
    });

    it('falls back to the search path when direct up-next fails', async () => {
      const { search, getUpNext } = mockMusic(searchResult('seed1'), {
        contents: [
          {
            video_id: 'v1',
            title: 'Fallback Hit',
            artists: [{ name: 'A' }],
          },
        ],
      });
      getUpNext.mockRejectedValueOnce(new Error('up-next down'));

      const tracks = await service.getSimilarTracks('Seed', 'A', 10, 'badseed');

      expect(tracks.map((track) => track.title)).toEqual(['Fallback Hit']);
      expect(search).toHaveBeenCalledWith('Seed A', { type: 'song' });
      expect(getUpNext).toHaveBeenCalledWith('badseed');
      expect(getUpNext).toHaveBeenCalledWith('seed1');
    });

    it('falls back to search when the direct up-next attempt hangs', async () => {
      jest.useFakeTimers();
      try {
        const search = jest.fn().mockResolvedValue(searchResult('seed1'));
        const getUpNext = jest
          .fn()
          .mockReturnValueOnce(new Promise(() => {}))
          .mockResolvedValue({
            contents: [
              {
                video_id: 'v1',
                title: 'Fallback Hit',
                artists: [{ name: 'A' }],
              },
            ],
          });
        mockCreate.mockResolvedValue({ music: { search, getUpNext } });

        const pending = service.getSimilarTracks('Seed', 'A', 10, 'hangseed');
        await jest.advanceTimersByTimeAsync(4000);
        const tracks = await pending;

        expect(tracks.map((track) => track.title)).toEqual(['Fallback Hit']);
        expect(search).toHaveBeenCalledTimes(1);
        expect(getUpNext).toHaveBeenCalledWith('hangseed');
        expect(getUpNext).toHaveBeenCalledWith('seed1');
      } finally {
        jest.useRealTimers();
      }
    });

    it('falls back to the search path when direct up-next is empty', async () => {
      const search = jest.fn().mockResolvedValue(searchResult('seed1'));
      const getUpNext = jest
        .fn()
        .mockResolvedValueOnce({ contents: [] })
        .mockResolvedValue({
          contents: [
            {
              video_id: 'v1',
              title: 'Fallback Hit',
              artists: [{ name: 'A' }],
            },
          ],
        });
      mockCreate.mockResolvedValue({ music: { search, getUpNext } });

      const tracks = await service.getSimilarTracks(
        'Seed',
        'A',
        10,
        'emptyseed',
      );

      expect(tracks.map((track) => track.title)).toEqual(['Fallback Hit']);
      expect(search).toHaveBeenCalledTimes(1);
    });

    it('maps a missing video id to a null youtubeId', async () => {
      mockMusic(searchResult('seed1'), {
        contents: [
          {
            video_id: '',
            title: 'No Video Id',
            artists: [{ name: 'A' }],
          },
        ],
      });

      await expect(service.getSimilarTracks('Seed', 'A', 10)).resolves.toEqual([
        {
          title: 'No Video Id',
          artist: 'A',
          image: null,
          duration: null,
          trackKey: 'no video id-a',
          youtubeId: null,
        },
      ]);
    });
  });

  describe('searchSongs', () => {
    it('maps song items and drops non-songs or incomplete items', async () => {
      const search = jest.fn().mockResolvedValue({
        contents: [
          {
            contents: [
              {
                item_type: 'song',
                id: 'vid1',
                title: 'Tum Hi Ho',
                artists: [{ name: 'Arijit Singh' }],
                album: { name: 'Aashiqui 2' },
                duration: { text: '4:22', seconds: 262 },
                thumbnail: [{ url: 'https://img/1.png', width: 60 }],
              },
              {
                item_type: 'album',
                id: 'alb1',
                title: 'Some Album',
                artists: [{ name: 'X' }],
              },
              {
                item_type: 'song',
                id: 'vid2',
                title: { text: 'Tu Hi Hai' },
                artists: [{ name: 'A' }],
                album: null,
                duration: null,
              },
              { item_type: 'song', id: 'vid3', artists: [{ name: 'A' }] },
              { item_type: 'song', id: 'vid4', title: 'No Artists' },
              {
                item_type: 'song',
                title: 'No Id',
                artists: [{ name: 'A' }],
              },
              null,
              'junk',
            ],
          },
        ],
      });
      mockCreate.mockResolvedValue({ music: { search } });

      await expect(
        service.searchSongs('Tum Hi Ho Arijit Singh', 10),
      ).resolves.toEqual([
        {
          videoId: 'vid1',
          title: 'Tum Hi Ho',
          artists: ['Arijit Singh'],
          album: 'Aashiqui 2',
          durationSec: 262,
          thumbnail: 'https://img/1.png',
        },
        {
          videoId: 'vid2',
          title: 'Tu Hi Hai',
          artists: ['A'],
          album: null,
          durationSec: null,
          thumbnail: null,
        },
      ]);
      expect(search).toHaveBeenCalledWith('Tum Hi Ho Arijit Singh', {
        type: 'song',
      });
    });

    it('respects the limit and guards empty input', async () => {
      const search = jest.fn().mockResolvedValue({
        contents: [
          {
            contents: [
              {
                item_type: 'song',
                id: 'v1',
                title: 'One',
                artists: [{ name: 'A' }],
              },
              {
                item_type: 'song',
                id: 'v2',
                title: 'Two',
                artists: [{ name: 'B' }],
              },
            ],
          },
        ],
      });
      mockCreate.mockResolvedValue({ music: { search } });

      const results = await service.searchSongs('q', 1);

      expect(results.map((candidate) => candidate.videoId)).toEqual(['v1']);
      await expect(service.searchSongs('   ')).resolves.toEqual([]);
      await expect(service.searchSongs('q', 0)).resolves.toEqual([]);
    });

    it('resets the session after a searchSongs failure', async () => {
      const search = jest
        .fn()
        .mockRejectedValueOnce(new Error('search down'))
        .mockResolvedValue({ contents: [] });
      mockCreate.mockResolvedValue({ music: { search } });

      await expect(service.searchSongs('q')).rejects.toThrow('search down');
      await expect(service.searchSongs('q')).resolves.toEqual([]);
      expect(mockCreate).toHaveBeenCalledTimes(2);
    });
  });
});

describe('pickBestThumbnail', () => {
  const small = { url: 'https://img/small.png', width: 60 };
  const big = { url: 'https://img/big.png', width: 500 };

  it('picks the widest entry from a plain array', () => {
    expect(pickBestThumbnail([small, big])).toBe('https://img/big.png');
    expect(pickBestThumbnail([big, small])).toBe('https://img/big.png');
  });

  it('reads the array from .contents on MusicThumbnail objects', () => {
    expect(pickBestThumbnail({ type: 'MusicThumbnail', contents: [small, big] })).toBe(
      'https://img/big.png',
    );
  });

  it('reads the array from .thumbnails objects', () => {
    expect(pickBestThumbnail({ thumbnails: [small, big] })).toBe(
      'https://img/big.png',
    );
  });

  it.each([[undefined], [null], ['nope'], [42], [[]], [{}], [{ contents: [] }], [[{ noUrl: true }]], [[{ url: 42 }]], [[{ url: '' }]]])(
    'returns null for empty or garbage input %p',
    (input) => {
      expect(pickBestThumbnail(input)).toBeNull();
    },
  );

  it('skips entries without a usable url', () => {
    expect(
      pickBestThumbnail([{ url: 42 }, null, 'junk', small] as any),
    ).toBe('https://img/small.png');
  });

  it('upscales YTM size suffixes to w544-h544', () => {
    expect(
      pickBestThumbnail([
        {
          url: 'https://yt3.googleusercontent.com/abc=w120-h120-l90-rj',
          width: 120,
        },
      ]),
    ).toBe('https://yt3.googleusercontent.com/abc=w544-h544-l90-rj');
  });

  it('leaves i.ytimg.com URLs untouched', () => {
    expect(
      pickBestThumbnail([
        { url: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg', width: 480 },
      ]),
    ).toBe('https://i.ytimg.com/vi/abc123/hqdefault.jpg');
  });
});

describe('upscaleYtmThumbnailUrl', () => {
  it('rewrites =w123-h123 suffixes and leaves other URLs alone', () => {
    expect(upscaleYtmThumbnailUrl('https://x/y=w60-h60-p')).toBe(
      'https://x/y=w544-h544-p',
    );
    expect(upscaleYtmThumbnailUrl('https://x/y=w544-h544-p')).toBe(
      'https://x/y=w544-h544-p',
    );
    expect(
      upscaleYtmThumbnailUrl('https://i.ytimg.com/vi/abc123/hqdefault.jpg'),
    ).toBe('https://i.ytimg.com/vi/abc123/hqdefault.jpg');
    expect(upscaleYtmThumbnailUrl('https://img/big.png')).toBe(
      'https://img/big.png',
    );
  });
});
