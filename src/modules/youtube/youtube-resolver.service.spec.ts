import { HttpStatus } from '@nestjs/common';
import { of } from 'rxjs';
import type { YtmSongCandidate } from '../../services/ytmusic.service';
import { YoutubeResolverService } from './youtube-resolver.service';
import { YoutubeScorerService } from './youtube-scorer.service';

jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
}));

const YTM_HIT: YtmSongCandidate = {
  videoId: 'fsiPzT50ZiM',
  title: 'Tum Hi Ho',
  artists: ['Arijit Singh'],
  album: 'Aashiqui 2',
  durationSec: 262,
  thumbnail: null,
};

function dataApiItem(videoId: string, title: string, channelTitle: string) {
  return { id: { videoId }, snippet: { title, channelTitle } };
}

function createService(opts: { apiKey?: string } = {}) {
  const ytMusicService = { searchSongs: jest.fn() } as any;
  const httpService = { get: jest.fn() } as any;
  const configService = {
    get: (key: string) => {
      if (key === 'NODE_ENV') return 'test';
      if (key === 'YOUTUBE_API_KEY') return opts.apiKey;
      return undefined;
    },
  } as any;
  const service = new YoutubeResolverService(
    httpService,
    new YoutubeScorerService(),
    configService,
    ytMusicService,
  );
  return { service, ytMusicService, httpService };
}

function mockDataApi(httpService: any, items: unknown[]) {
  httpService.get.mockReturnValue(of({ data: { items } }));
}

describe('YoutubeResolverService YTM-first flow', () => {
  it('accepts a YTM match without touching the Data API', async () => {
    const { service, ytMusicService, httpService } = createService({
      apiKey: 'key',
    });
    ytMusicService.searchSongs.mockResolvedValue([YTM_HIT]);

    const result = await service.resolveFromTrackAndArtist(
      'Tum Hi Ho',
      'Arijit Singh',
      { expectedDurationSec: 262, albumName: 'Aashiqui 2' },
    );

    expect(result).toEqual({
      youtubeId: 'fsiPzT50ZiM',
      youtubeTitle: 'Tum Hi Ho',
      normalizedTrackName: 'tum hi ho',
      normalizedArtistName: 'arijit singh',
      duration: 262,
      albumName: 'Aashiqui 2',
      matchSource: 'ytm_search',
    });
    expect(ytMusicService.searchSongs).toHaveBeenCalledTimes(1);
    expect(ytMusicService.searchSongs).toHaveBeenCalledWith(
      'Tum Hi Ho Arijit Singh',
    );
    expect(httpService.get).not.toHaveBeenCalled();
  });

  it('tries a second YTM query with all artists before falling back', async () => {
    const { service, ytMusicService, httpService } = createService({
      apiKey: 'key',
    });
    ytMusicService.searchSongs
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([YTM_HIT]);

    const result = await service.resolveFromTrackAndArtist(
      'Tum Hi Ho',
      'Arijit Singh, Mithoon',
    );

    expect(result.youtubeId).toBe('fsiPzT50ZiM');
    expect(ytMusicService.searchSongs).toHaveBeenCalledTimes(2);
    expect(ytMusicService.searchSongs).toHaveBeenNthCalledWith(
      1,
      'Tum Hi Ho Arijit Singh',
    );
    expect(ytMusicService.searchSongs).toHaveBeenNthCalledWith(
      2,
      'Tum Hi Ho Arijit Singh, Mithoon',
    );
    expect(httpService.get).not.toHaveBeenCalled();
  });

  it('falls back to the Data API when YTM throws', async () => {
    const { service, ytMusicService, httpService } = createService({
      apiKey: 'key',
    });
    ytMusicService.searchSongs.mockRejectedValue(new Error('YTM down'));
    mockDataApi(httpService, [
      dataApiItem('d1', 'Tum Hi Ho - Arijit Singh', 'T-Series'),
    ]);

    const result = await service.resolveFromTrackAndArtist(
      'Tum Hi Ho',
      'Arijit Singh',
    );

    expect(result.youtubeId).toBe('d1');
    expect(result.matchSource).toBe('data_api');
    expect(httpService.get).toHaveBeenCalled();
  });

  it('falls back to the Data API when nothing YTM returns is acceptable', async () => {
    const { service, ytMusicService, httpService } = createService({
      apiKey: 'key',
    });
    ytMusicService.searchSongs.mockResolvedValue([
      {
        videoId: 'karaoke1',
        title: 'Tum Hi Ho (Karaoke)',
        artists: ['Arijit Singh'],
        album: null,
        durationSec: 262,
        thumbnail: null,
      },
    ]);
    mockDataApi(httpService, [
      dataApiItem('d1', 'Tum Hi Ho - Arijit Singh', 'T-Series'),
    ]);

    const result = await service.resolveFromTrackAndArtist(
      'Tum Hi Ho',
      'Arijit Singh',
    );

    expect(result.youtubeId).toBe('d1');
    expect(result.matchSource).toBe('data_api');
  });

  it('honors excludeYoutubeIds on both paths', async () => {
    const { service, ytMusicService, httpService } = createService({
      apiKey: 'key',
    });
    ytMusicService.searchSongs.mockResolvedValue([YTM_HIT]);
    mockDataApi(httpService, [
      dataApiItem('fsiPzT50ZiM', 'Tum Hi Ho - Arijit Singh', 'T-Series'),
      dataApiItem('ok1', 'Tum Hi Ho (Audio) - Arijit Singh', 'T-Series'),
    ]);

    const result = await service.resolveFromTrackAndArtist(
      'Tum Hi Ho',
      'Arijit Singh',
      { excludeYoutubeIds: new Set(['fsiPzT50ZiM']) },
    );

    // YTM's only hit was excluded, and the Data API skipped it too.
    expect(result.youtubeId).toBe('ok1');
    expect(result.matchSource).toBe('data_api');
  });

  it('throws NotFound without a Data API key when YTM finds nothing', async () => {
    const { service, ytMusicService, httpService } = createService();
    ytMusicService.searchSongs.mockResolvedValue([]);

    const error = await service
      .resolveFromTrackAndArtist('Tum Hi Ho', 'Arijit Singh')
      .catch((err) => err);

    expect(error.status).toBe(HttpStatus.NOT_FOUND);
    expect(error.message).toBe('No playable YouTube match found for this song');
    expect(httpService.get).not.toHaveBeenCalled();
  });

  it('throws NotFound instead of guessing when the best Data API score is below 0', async () => {
    const { service, ytMusicService, httpService } = createService({
      apiKey: 'key',
    });
    ytMusicService.searchSongs.mockResolvedValue([]);
    mockDataApi(httpService, [
      dataApiItem('x1', 'Completely Different Words Here', 'random'),
    ]);

    const error = await service
      .resolveFromTrackAndArtist('Tum Hi Ho', 'Arijit Singh')
      .catch((err) => err);

    expect(error.status).toBe(HttpStatus.NOT_FOUND);
    expect(error.message).toBe('No playable YouTube match found for this song');
    // Pass 1 found nothing usable, pass 2 threw.
    expect(httpService.get).toHaveBeenCalledTimes(2);
  });

  it('matches Data API titles with punctuation the request normalized away', async () => {
    const { service, ytMusicService, httpService } = createService({
      apiKey: 'key',
    });
    ytMusicService.searchSongs.mockResolvedValue([]);
    mockDataApi(httpService, [
      dataApiItem('ap1', "Don't Panic (Official Video)", 'Coldplay'),
    ]);

    const result = await service.resolveFromTrackAndArtist(
      "Don't Panic",
      'Coldplay',
    );

    expect(result.youtubeId).toBe('ap1');
    expect(result.matchSource).toBe('data_api');
  });

  it('checks Data API hard rejects relative to the requested title', async () => {
    const withLive = createService({ apiKey: 'key' });
    withLive.ytMusicService.searchSongs.mockResolvedValue([]);
    mockDataApi(withLive.httpService, [
      dataApiItem('live1', 'Tum Hi Ho Live - Arijit Singh', 'T-Series'),
    ]);

    // The requested title contains "Live", so the bare-live reject is lifted.
    const result = await withLive.service.resolveFromTrackAndArtist(
      'Tum Hi Ho Live',
      'Arijit Singh',
    );
    expect(result.youtubeId).toBe('live1');

    const withoutLive = createService({ apiKey: 'key' });
    withoutLive.ytMusicService.searchSongs.mockResolvedValue([]);
    mockDataApi(withoutLive.httpService, [
      dataApiItem('live1', 'Tum Hi Ho Live - Arijit Singh', 'T-Series'),
    ]);

    // Same video, but the requested title lacks "Live": still rejected.
    const error = await withoutLive.service
      .resolveFromTrackAndArtist('Tum Hi Ho', 'Arijit Singh')
      .catch((err) => err);
    expect(error.status).toBe(HttpStatus.NOT_FOUND);
  });
});
