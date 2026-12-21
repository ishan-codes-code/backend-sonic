import { HttpService } from '@nestjs/axios';
import { Injectable } from '@nestjs/common';
import { lastValueFrom } from 'rxjs';

export const LRCLIB_BASE_URL = 'https://lrclib.net/api';
export const LRCLIB_USER_AGENT = 'sonic-jam (github.com/ishan-codes-code)';

const REQUEST_TIMEOUT_MS = 8000;
const MIN_SPACING_MS = 500;
const RETRY_AFTER_CAP_MS = 3000;
const RETRY_AFTER_DEFAULT_MS = 1000;

/** LRCLIB could not be reached or answered unusably; never cached. */
export class LrclibTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LrclibTransientError';
  }
}

export interface LrclibTrack {
  id: number | null;
  trackName: string;
  artistName: string;
  albumName: string | null;
  durationSec: number | null;
  instrumental: boolean;
  plainLyrics: string | null;
  syncedLyrics: string | null;
}

export interface LrclibClientLike {
  getTrack(params: {
    trackName: string;
    artistName: string;
    albumName?: string;
    durationSec?: number;
  }): Promise<LrclibTrack | null>;
  searchTracks(params: {
    trackName: string;
    artistName: string;
  }): Promise<LrclibTrack[]>;
}

interface LrclibResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  data: unknown;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(
  headers: Record<string, string | string[] | undefined>,
): number {
  const raw = headers['retry-after'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === '') return RETRY_AFTER_DEFAULT_MS;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, RETRY_AFTER_CAP_MS);
  }

  const at = Date.parse(value);
  if (Number.isFinite(at)) {
    return Math.min(Math.max(0, at - Date.now()), RETRY_AFTER_CAP_MS);
  }
  return RETRY_AFTER_DEFAULT_MS;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function normalizeTrack(raw: unknown): LrclibTrack | null {
  if (!raw || typeof raw !== 'object') return null;
  const track = raw as Record<string, unknown>;
  if (typeof track.trackName !== 'string' || !track.trackName) return null;

  return {
    id:
      typeof track.id === 'number' && Number.isFinite(track.id)
        ? Math.trunc(track.id)
        : null,
    trackName: track.trackName,
    artistName: typeof track.artistName === 'string' ? track.artistName : '',
    albumName: nonEmptyString(track.albumName),
    durationSec:
      typeof track.duration === 'number' && Number.isFinite(track.duration)
        ? Math.round(track.duration)
        : null,
    instrumental: track.instrumental === true,
    plainLyrics: nonEmptyString(track.plainLyrics),
    syncedLyrics: nonEmptyString(track.syncedLyrics),
  };
}

@Injectable()
export class LrclibClientService implements LrclibClientLike {
  private tail: Promise<unknown> = Promise.resolve();
  private nextRequestAt = 0;

  constructor(private readonly httpService: HttpService) {}

  async getTrack(params: {
    trackName: string;
    artistName: string;
    albumName?: string;
    durationSec?: number;
  }): Promise<LrclibTrack | null> {
    const query: Record<string, string | number> = {
      track_name: params.trackName,
      artist_name: params.artistName,
    };
    if (params.albumName) query.album_name = params.albumName;
    if (params.durationSec !== undefined) {
      query.duration = params.durationSec;
    }

    const response = await this.request('/get', query);
    if (response.status === 404) return null;
    if (response.status !== 200) {
      throw new LrclibTransientError(
        `LRCLIB get failed with status ${response.status}`,
      );
    }
    const track = normalizeTrack(response.data);
    if (!track) {
      throw new LrclibTransientError('LRCLIB get returned an unusable body');
    }
    return track;
  }

  async searchTracks(params: {
    trackName: string;
    artistName: string;
  }): Promise<LrclibTrack[]> {
    const response = await this.request('/search', {
      track_name: params.trackName,
      artist_name: params.artistName,
    });
    if (response.status === 404) return [];
    if (response.status !== 200) {
      throw new LrclibTransientError(
        `LRCLIB search failed with status ${response.status}`,
      );
    }

    let list: unknown[] | null = null;
    if (Array.isArray(response.data)) {
      list = response.data;
    } else if (
      response.data &&
      typeof response.data === 'object' &&
      Array.isArray((response.data as { tracks?: unknown }).tracks)
    ) {
      list = (response.data as { tracks: unknown[] }).tracks;
    }
    if (!list) {
      throw new LrclibTransientError('LRCLIB search returned an unusable body');
    }
    return list
      .map(normalizeTrack)
      .filter((track): track is LrclibTrack => track !== null);
  }

  /** Serialize every HTTP call behind the previous one with minimum spacing. */
  private request(
    path: string,
    params: Record<string, string | number>,
  ): Promise<LrclibResponse> {
    const run = this.tail.then(() => this.doRequest(path, params));
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async doRequest(
    path: string,
    params: Record<string, string | number>,
  ): Promise<LrclibResponse> {
    for (let attempt = 0; ; attempt++) {
      const waitMs = Math.max(0, this.nextRequestAt - Date.now());
      if (waitMs > 0) await sleep(waitMs);
      this.nextRequestAt = Date.now() + MIN_SPACING_MS;

      let status: number;
      let headers: Record<string, string | string[] | undefined> = {};
      let data: unknown;
      try {
        const response = await lastValueFrom(
          this.httpService.get(`${LRCLIB_BASE_URL}${path}`, {
            params,
            headers: {
              'User-Agent': LRCLIB_USER_AGENT,
              Accept: 'application/json',
            },
            timeout: REQUEST_TIMEOUT_MS,
            validateStatus: () => true,
          }),
        );
        status = response.status;
        headers = (response.headers ?? {}) as Record<
          string,
          string | string[] | undefined
        >;
        data = response.data;
      } catch (error) {
        throw new LrclibTransientError(
          `LRCLIB request failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (status === 429) {
        if (attempt >= 1) {
          throw new LrclibTransientError('LRCLIB rate limited after retry');
        }
        await sleep(retryAfterMs(headers));
        continue;
      }
      if (status >= 500) {
        throw new LrclibTransientError(`LRCLIB failed with status ${status}`);
      }
      return { status, headers, data };
    }
  }
}
