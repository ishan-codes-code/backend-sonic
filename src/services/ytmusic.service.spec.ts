import { YtMusicService } from './ytmusic.service';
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
        lastfmId: 'mapped title-a one a two',
      },
      {
        title: 'Wrapped Title',
        artist: 'Solo Artist',
        image: 'https://img/wrapped.png',
        duration: 120,
        lastfmId: 'wrapped title-solo artist',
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
        lastfmId: 'no extras-bare artist',
      },
      {
        title: 'Empty Extras',
        artist: 'Bare Artist',
        image: null,
        duration: null,
        lastfmId: 'empty extras-bare artist',
      },
      {
        title: 'Partial Extras',
        artist: 'Bare Artist',
        image: null,
        duration: null,
        lastfmId: 'partial extras-bare artist',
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
        lastfmId: 'recovered-comeback artist',
      },
    ]);
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });
});
