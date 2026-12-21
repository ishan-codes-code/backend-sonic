import { ServiceUnavailableException } from '@nestjs/common';
import type { YtmSongCandidate } from '../../services/ytmusic.service';
import { SearchService } from './search.service';

jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
}));

function candidate(
  overrides: Partial<YtmSongCandidate> = {},
): YtmSongCandidate {
  return {
    videoId: 'vid1',
    title: 'Tum Hi Ho',
    artists: ['Arijit Singh'],
    album: 'Aashiqui 2',
    durationSec: 262,
    thumbnail: 'https://img/1.png',
    ...overrides,
  };
}

describe('SearchService', () => {
  let service: SearchService;
  let ytMusicService: { searchSongs: jest.Mock };

  beforeEach(() => {
    ytMusicService = { searchSongs: jest.fn() };
    service = new SearchService(ytMusicService as any);
  });

  it('maps candidates to search results', async () => {
    ytMusicService.searchSongs.mockResolvedValue([
      candidate({ videoId: 'vid1' }),
      candidate({
        videoId: 'vid2',
        album: null,
        durationSec: null,
        thumbnail: null,
      }),
    ]);

    await expect(service.search('tum hi ho', 10)).resolves.toEqual([
      {
        youtubeId: 'vid1',
        trackName: 'Tum Hi Ho',
        artistName: 'Arijit Singh',
        albumName: 'Aashiqui 2',
        durationSec: 262,
        image: 'https://img/1.png',
        source: 'ytm',
      },
      {
        youtubeId: 'vid2',
        trackName: 'Tum Hi Ho',
        artistName: 'Arijit Singh',
        albumName: null,
        durationSec: null,
        image: null,
        source: 'ytm',
      },
    ]);
    expect(ytMusicService.searchSongs).toHaveBeenCalledWith('tum hi ho', 15);
  });

  it('joins multiple artists and drops implausible known durations', async () => {
    ytMusicService.searchSongs.mockResolvedValue([
      candidate({ videoId: 'ok', artists: ['A', 'B'], durationSec: 200 }),
      candidate({ videoId: 'short', durationSec: 12 }),
      candidate({ videoId: 'long', durationSec: 5000 }),
      candidate({ videoId: 'unknown', durationSec: null }),
    ]);

    const results = await service.search('q', 10);

    expect(results.map((item) => item.youtubeId)).toEqual(['ok', 'unknown']);
    expect(results[0].artistName).toBe('A, B');
  });

  it('over-fetches so the duration filter cannot starve a limit-1 page', async () => {
    ytMusicService.searchSongs.mockResolvedValue([
      candidate({ videoId: 'short', durationSec: 12 }),
      candidate({ videoId: 'good', durationSec: 200 }),
    ]);

    const results = await service.search('q', 1);

    expect(results.map((item) => item.youtubeId)).toEqual(['good']);
    expect(ytMusicService.searchSongs).toHaveBeenCalledWith('q', 6);
  });

  it('returns an empty array when YTM finds nothing', async () => {
    ytMusicService.searchSongs.mockResolvedValue([]);

    await expect(service.search('zzzqqq', 10)).resolves.toEqual([]);
  });

  it('caches hits for identical queries regardless of case or padding', async () => {
    ytMusicService.searchSongs.mockResolvedValue([candidate()]);

    const first = await service.search('Tum Hi Ho', 10);
    const second = await service.search('  tum HI ho ', 10);

    expect(second).toEqual(first);
    expect(ytMusicService.searchSongs).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight promise for concurrent identical requests', async () => {
    let resolveSearch!: (value: YtmSongCandidate[]) => void;
    ytMusicService.searchSongs.mockReturnValue(
      new Promise<YtmSongCandidate[]>((resolve) => {
        resolveSearch = resolve;
      }),
    );

    const pending = [service.search('q', 10), service.search('q', 10)];
    resolveSearch([candidate()]);
    const [first, second] = await Promise.all(pending);

    expect(first).toEqual(second);
    expect(ytMusicService.searchSongs).toHaveBeenCalledTimes(1);
  });

  it('never caches failures', async () => {
    ytMusicService.searchSongs
      .mockRejectedValueOnce(new Error('YTM down'))
      .mockResolvedValue([candidate()]);

    await expect(service.search('q', 10)).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(service.search('q', 10)).resolves.toHaveLength(1);
    expect(ytMusicService.searchSongs).toHaveBeenCalledTimes(2);
  });

  it('throws 503 with a safe message when YTM errors', async () => {
    ytMusicService.searchSongs.mockRejectedValue(new Error('inner boom'));

    const error = await service.search('q', 10).catch((err) => err);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error.message).toBe('Search is temporarily unavailable');
  });
});
