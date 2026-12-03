import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Agent, fetch as undiciFetch } from 'undici';
import { Innertube } from 'youtubei.js';
import { buildLastFmTrackId, LastFmTrackMetadata } from './lastfm.service';

const YTMUSIC_TIMEOUT_MS = 8000;
// YouTube response headers exceed Node's 16 KB default fetch limit
// (UND_ERR_HEADERS_OVERFLOW), so Innertube gets a large-header dispatcher.
const YTMUSIC_MAX_HEADER_SIZE = 1024 * 1024;

interface UpNextVideo {
  video_id?: unknown;
  title?: string | { toString(): string };
  artists?: unknown;
  thumbnail?: unknown;
  duration?: { seconds?: unknown } | null;
}

function createYtMusicFetch(): typeof fetch {
  const dispatcher = new Agent({ maxHeaderSize: YTMUSIC_MAX_HEADER_SIZE });
  const customFetch = (input: any, init?: any) => {
    // youtubei.js calls fetch with a platform Request object carrying the
    // URL and method (body/headers travel in init). The undici package
    // fetch cannot consume that foreign Request, so unwrap it.
    if (
      typeof input === 'object' &&
      input !== null &&
      !(input instanceof URL)
    ) {
      return undiciFetch(input.url, {
        method: input.method,
        headers: init?.headers,
        body: init?.body,
        redirect: init?.redirect,
        credentials: init?.credentials,
        dispatcher,
      });
    }
    return undiciFetch(input, { ...init, dispatcher });
  };
  return customFetch as unknown as typeof fetch;
}

function findFirstSongId(search: { contents?: unknown }): string | null {
  const shelves = search.contents;
  if (!Array.isArray(shelves)) return null;
  for (const shelf of shelves) {
    const items = (shelf as { contents?: unknown })?.contents;
    if (!Array.isArray(items)) continue;
    const id = (items[0] as { id?: unknown })?.id;
    if (typeof id === 'string' && id) return id;
  }
  return null;
}

function unwrapUpNextItem(item: unknown): UpNextVideo | null {
  if (!item || typeof item !== 'object') return null;
  if ('primary' in item) {
    const primary = (item as { primary?: unknown }).primary;
    return primary && typeof primary === 'object'
      ? (primary as UpNextVideo)
      : null;
  }
  return 'video_id' in item ? (item as UpNextVideo) : null;
}

function pickBestThumbnail(thumbnails: unknown): string | null {
  if (!Array.isArray(thumbnails)) return null;
  let bestUrl: string | null = null;
  let bestWidth = -1;
  for (const thumbnail of thumbnails) {
    const url = (thumbnail as { url?: unknown } | null)?.url;
    if (typeof url !== 'string' || !url) continue;
    const width = (thumbnail as { width?: unknown })?.width;
    const numericWidth = typeof width === 'number' ? width : 0;
    if (numericWidth > bestWidth) {
      bestWidth = numericWidth;
      bestUrl = url;
    }
  }
  return bestUrl;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`YtMusic request timed out after ${ms}ms`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

@Injectable()
export class YtMusicService implements OnModuleInit {
  private readonly logger = new Logger(YtMusicService.name);
  private innertubePromise: Promise<Innertube> | null = null;

  onModuleInit(): void {
    try {
      this.getInnertube().catch((error: unknown) => {
        this.logger.warn(`YtMusic warm-up failed: ${this.errorMessage(error)}`);
      });
    } catch (error: unknown) {
      this.logger.warn(`YtMusic warm-up failed: ${this.errorMessage(error)}`);
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private getInnertube(): Promise<Innertube> {
    if (!this.innertubePromise) {
      const promise = Innertube.create({
        fetch: createYtMusicFetch(),
      }).catch((error) => {
        if (this.innertubePromise === promise) this.innertubePromise = null;
        throw error;
      });
      this.innertubePromise = promise;
    }
    return this.innertubePromise;
  }

  async getSimilarTracks(
    title: string,
    artist: string,
    limit: number,
  ): Promise<LastFmTrackMetadata[]> {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const sessionPromise = this.getInnertube();
    try {
      return await withTimeout(
        this.fetchSimilarTracks(sessionPromise, title, artist, limit),
        YTMUSIC_TIMEOUT_MS,
      );
    } catch (error) {
      if (this.innertubePromise === sessionPromise) {
        this.innertubePromise = null;
      }
      throw error;
    }
  }

  private async fetchSimilarTracks(
    sessionPromise: Promise<Innertube>,
    title: string,
    artist: string,
    limit: number,
  ): Promise<LastFmTrackMetadata[]> {
    const safeLimit = Math.floor(limit);

    const yt = await sessionPromise;
    const search = await yt.music.search(`${title} ${artist}`, {
      type: 'song',
    });
    const seedId = findFirstSongId(search);
    if (!seedId) return [];

    const upNext = await yt.music.getUpNext(seedId);
    const results: LastFmTrackMetadata[] = [];

    for (const item of upNext.contents ?? []) {
      if (results.length >= safeLimit) break;
      const video = unwrapUpNextItem(item);
      if (!video || video.video_id === seedId) continue;

      const rawTitle = video.title;
      const mappedTitle = rawTitle
        ? typeof rawTitle === 'string'
          ? rawTitle
          : rawTitle.toString()
        : '';
      const artists = Array.isArray(video.artists) ? video.artists : [];
      const mappedArtist = artists
        .map((entry) => (entry as { name?: unknown })?.name)
        .filter((name): name is string => typeof name === 'string' && !!name)
        .join(', ');
      if (!mappedTitle || !mappedArtist) continue;

      results.push({
        title: mappedTitle,
        artist: mappedArtist,
        image: pickBestThumbnail(video.thumbnail),
        duration:
          typeof video.duration?.seconds === 'number'
            ? video.duration.seconds
            : null,
        lastfmId: buildLastFmTrackId(mappedTitle, mappedArtist),
      });
    }

    return results;
  }
}
