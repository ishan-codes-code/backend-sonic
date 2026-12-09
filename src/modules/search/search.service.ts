import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { YtMusicService } from '../../services/ytmusic.service';

export interface SearchResultItem {
  youtubeId: string;
  trackName: string;
  artistName: string;
  albumName: string | null;
  durationSec: number | null;
  image: string | null;
  source: 'ytm';
}

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES = 200;
const MIN_SONG_DURATION_SEC = 30;
const MAX_SONG_DURATION_SEC = 1200;
// Over-fetch so the duration filter below cannot starve the page.
const SEARCH_OVERFETCH = 5;
const SEARCH_FETCH_MAX = 25;

interface SearchCacheEntry {
  expiresAt: number;
  results: SearchResultItem[];
}

@Injectable()
export class SearchService {
  private readonly logger = new Logger(SearchService.name);
  private readonly cache = new Map<string, SearchCacheEntry>();
  private readonly inFlight = new Map<string, Promise<SearchResultItem[]>>();

  constructor(private readonly ytMusicService: YtMusicService) {}

  async search(q: string, limit: number): Promise<SearchResultItem[]> {
    const key = `${q.trim().toLowerCase()}::${limit}`;
    const cached = this.cache.get(key);
    if (cached) {
      if (cached.expiresAt > Date.now()) return cached.results;
      this.cache.delete(key);
    }

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const promise = this.fetchAndCache(key, q, limit).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  private async fetchAndCache(
    key: string,
    q: string,
    limit: number,
  ): Promise<SearchResultItem[]> {
    let results: SearchResultItem[];
    try {
      const candidates = await this.ytMusicService.searchSongs(
        q,
        Math.min(limit + SEARCH_OVERFETCH, SEARCH_FETCH_MAX),
      );
      results = candidates
        .filter(
          (candidate) =>
            candidate.durationSec === null ||
            (candidate.durationSec >= MIN_SONG_DURATION_SEC &&
              candidate.durationSec <= MAX_SONG_DURATION_SEC),
        )
        .map((candidate) => ({
          youtubeId: candidate.videoId,
          trackName: candidate.title,
          artistName: candidate.artists.join(', '),
          albumName: candidate.album,
          durationSec: candidate.durationSec,
          image: candidate.thumbnail,
          source: 'ytm' as const,
        }))
        .slice(0, limit);
    } catch (error) {
      this.logger.warn(
        `YTM search failed (query length ${q.length}): ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException(
        'Search is temporarily unavailable',
      );
    }

    this.cache.set(key, {
      expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
      results,
    });
    while (this.cache.size > SEARCH_CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
    return results;
  }
}
