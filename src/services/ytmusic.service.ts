import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Agent, fetch as undiciFetch } from 'undici';
import { Innertube } from 'youtubei.js';
import { buildLastFmTrackId, LastFmTrackMetadata } from './lastfm.service';

const YTMUSIC_TIMEOUT_MS = 8000;
const YTMUSIC_UPNEXT_TIMEOUT_MS = 4000;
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

function looksLikeSearchItem(node: unknown): boolean {
  return (
    !!node &&
    typeof node === 'object' &&
    ('item_type' in node || 'video_id' in node)
  );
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

/**
 * Rewrite a YTM thumbnail size suffix (=w123-h123...) to 544px square.
 * Non-YTM URLs (e.g. i.ytimg.com) have no such suffix and pass through.
 */
export function upscaleYtmThumbnailUrl(url: string): string {
  return /=w\d+-h\d+/.test(url)
    ? url.replace(/=w\d+-h\d+/, '=w544-h544')
    : url;
}

function thumbnailEntries(input: unknown): unknown[] {
  if (Array.isArray(input)) return input;
  if (input && typeof input === 'object') {
    const holder = input as { contents?: unknown; thumbnails?: unknown };
    if (Array.isArray(holder.contents)) return holder.contents;
    if (Array.isArray(holder.thumbnails)) return holder.thumbnails;
  }
  return [];
}

/**
 * Pick the widest thumbnail URL. Accepts a plain array (up-next items) or a
 * MusicThumbnail-style object holding the array at .contents or .thumbnails
 * (music search items). Returns null only when no entry has a string url.
 */
export function pickBestThumbnail(thumbnails: unknown): string | null {
  let bestUrl: string | null = null;
  let bestWidth = -1;
  for (const thumbnail of thumbnailEntries(thumbnails)) {
    const url = (thumbnail as { url?: unknown } | null)?.url;
    if (typeof url !== 'string' || !url) continue;
    const width = (thumbnail as { width?: unknown })?.width;
    const numericWidth = typeof width === 'number' ? width : 0;
    if (numericWidth > bestWidth) {
      bestWidth = numericWidth;
      bestUrl = url;
    }
  }
  return bestUrl ? upscaleYtmThumbnailUrl(bestUrl) : null;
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

export interface YtmSongCandidate {
  videoId: string;
  title: string;
  artists: string[];
  album: string | null;
  durationSec: number | null;
  thumbnail: string | null;
}

interface YtmSearchItemShape {
  item_type?: unknown;
  id?: unknown;
  title?: unknown;
  artists?: unknown;
  album?: unknown;
  duration?: unknown;
  thumbnail?: unknown;
  thumbnails?: unknown;
}

function asText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const text = (value as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return null;
}

function mapSearchItem(item: unknown): YtmSongCandidate | null {
  if (!item || typeof item !== 'object') return null;
  const node = item as YtmSearchItemShape;
  if (node.item_type !== 'song') return null;
  if (typeof node.id !== 'string' || !node.id) return null;

  const title = asText(node.title)?.trim();
  const artists = (Array.isArray(node.artists) ? node.artists : [])
    .map((entry) =>
      typeof entry === 'string' ? entry : (entry as { name?: unknown })?.name,
    )
    .filter((name): name is string => typeof name === 'string' && !!name.trim())
    .map((name) => name.trim());
  if (!title || artists.length === 0) return null;

  const albumRaw = node.album;
  const album =
    typeof albumRaw === 'string'
      ? albumRaw.trim() || null
      : asText(
          (albumRaw as { name?: unknown } | null | undefined)?.name ?? null,
        )?.trim() || null;

  const durationRaw = node.duration as
    | { seconds?: unknown; text?: unknown }
    | null
    | undefined;
  const durationSec =
    typeof durationRaw?.seconds === 'number' ? durationRaw.seconds : null;

  return {
    videoId: node.id,
    title,
    artists,
    album,
    durationSec,
    thumbnail: pickBestThumbnail(node.thumbnail ?? node.thumbnails),
  };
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
    seedVideoId?: string,
  ): Promise<LastFmTrackMetadata[]> {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const sessionPromise = this.getInnertube();
    try {
      return await withTimeout(
        this.fetchSimilarTracks(
          sessionPromise,
          title,
          artist,
          limit,
          seedVideoId,
        ),
        YTMUSIC_TIMEOUT_MS,
      );
    } catch (error) {
      if (this.innertubePromise === sessionPromise) {
        this.innertubePromise = null;
      }
      throw error;
    }
  }

  async searchSongs(query: string, limit = 10): Promise<YtmSongCandidate[]> {
    if (!query?.trim() || !Number.isFinite(limit) || limit <= 0) return [];
    const sessionPromise = this.getInnertube();
    try {
      return await withTimeout(
        this.fetchSearchSongs(sessionPromise, query, limit),
        YTMUSIC_TIMEOUT_MS,
      );
    } catch (error) {
      if (this.innertubePromise === sessionPromise) {
        this.innertubePromise = null;
      }
      throw error;
    }
  }

  private async fetchSearchSongs(
    sessionPromise: Promise<Innertube>,
    query: string,
    limit: number,
  ): Promise<YtmSongCandidate[]> {
    const safeLimit = Math.floor(limit);
    const yt = await sessionPromise;
    const search = await yt.music.search(query, { type: 'song' });
    const results: YtmSongCandidate[] = [];

    const shelves = (search as { contents?: unknown }).contents;
    if (!Array.isArray(shelves)) return [];
    for (const shelf of shelves) {
      const items = (shelf as { contents?: unknown })?.contents;
      const nodes = Array.isArray(items)
        ? items
        : looksLikeSearchItem(shelf)
          ? [shelf]
          : [];
      for (const node of nodes) {
        if (results.length >= safeLimit) return results;
        const candidate = mapSearchItem(node);
        if (candidate) results.push(candidate);
      }
    }

    return results;
  }

  private async fetchSimilarTracks(
    sessionPromise: Promise<Innertube>,
    title: string,
    artist: string,
    limit: number,
    seedVideoId?: string,
  ): Promise<LastFmTrackMetadata[]> {
    const safeLimit = Math.floor(limit);

    const yt = await sessionPromise;

    // A known seed video skips the text search; on failure, timeout or
    // empty results the search-then-upNext path below still runs as a
    // fallback. The direct attempt has its own shorter deadline so a hang
    // cannot eat the overall timeout before the fallback runs.
    if (seedVideoId) {
      try {
        const direct = await withTimeout(
          yt.music.getUpNext(seedVideoId),
          YTMUSIC_UPNEXT_TIMEOUT_MS,
        );
        const directResults = this.mapUpNextItems(
          direct,
          seedVideoId,
          safeLimit,
        );
        if (directResults.length > 0) return directResults;
        this.logger.warn(
          `YtMusic up-next for seed ${seedVideoId} yielded no usable tracks; falling back to search`,
        );
      } catch (error) {
        this.logger.warn(
          `YtMusic up-next for seed ${seedVideoId} failed (${this.errorMessage(error)}); falling back to search`,
        );
      }
    }

    const search = await yt.music.search(`${title} ${artist}`, {
      type: 'song',
    });
    const seedId = findFirstSongId(search);
    if (!seedId) return [];

    const upNext = await yt.music.getUpNext(seedId);
    return this.mapUpNextItems(upNext, seedId, safeLimit);
  }

  private mapUpNextItems(
    upNext: { contents?: unknown },
    seedId: string,
    safeLimit: number,
  ): LastFmTrackMetadata[] {
    const results: LastFmTrackMetadata[] = [];

    for (const item of (upNext.contents ?? []) as unknown[]) {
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
        trackKey: buildLastFmTrackId(mappedTitle, mappedArtist),
        youtubeId:
          typeof video.video_id === 'string' && video.video_id
            ? video.video_id
            : null,
      });
    }

    return results;
  }
}
