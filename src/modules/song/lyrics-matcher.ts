import type { LrclibClientLike, LrclibTrack } from './lrclib-client.service';
import { parseLrc } from './lrc-parser';

export type LyricsStatus = 'synced' | 'plain' | 'instrumental' | 'none';
export type LyricsMatchStep = 'get' | 'search' | 'cleaned-title' | 'miss';

export interface LyricsMatchInput {
  title: string;
  artist: string;
  album?: string | null;
  durationSec?: number | null;
}

export interface LyricsMatchResult {
  status: LyricsStatus;
  step: LyricsMatchStep;
  track: LrclibTrack | null;
  durationDiffSec: number | null;
}

const MAX_DURATION_DIFF_SEC = 3;

function toWholeSeconds(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value)
    : undefined;
}

function hasUsableSynced(track: LrclibTrack): boolean {
  return track.syncedLyrics !== null && parseLrc(track.syncedLyrics).length > 0;
}

function classify(track: LrclibTrack): Exclude<LyricsStatus, 'none'> | null {
  if (track.instrumental) return 'instrumental';
  if (hasUsableSynced(track)) return 'synced';
  if (track.plainLyrics) return 'plain';
  return null;
}

function durationDiff(
  track: LrclibTrack,
  durationSec: number | undefined,
): number {
  if (durationSec === undefined || track.durationSec === null) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.abs(track.durationSec - durationSec);
}

function signedDiff(
  track: LrclibTrack,
  durationSec: number | undefined,
): number | null {
  if (durationSec === undefined || track.durationSec === null) return null;
  return track.durationSec - durationSec;
}

/** Strip "(...)", "[...]" and a trailing "feat./ft. ..." from a title. */
export function cleanTitle(title: string): string {
  return title
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\b(?:feat|ft)\.?\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickBest(
  candidates: LrclibTrack[],
  durationSec: number | undefined,
): LrclibTrack | null {
  const usable = candidates.filter((track) => classify(track) !== null);
  const withinDuration =
    durationSec === undefined
      ? usable
      : usable.filter(
          (track) =>
            track.durationSec === null ||
            durationDiff(track, durationSec) <= MAX_DURATION_DIFF_SEC,
        );

  const nonInstrumental = withinDuration.filter((track) => !track.instrumental);
  const pool = nonInstrumental.length > 0 ? nonInstrumental : withinDuration;
  if (pool.length === 0) return null;

  return [...pool].sort((a, b) => {
    const syncedA = hasUsableSynced(a) ? 0 : 1;
    const syncedB = hasUsableSynced(b) ? 0 : 1;
    if (syncedA !== syncedB) return syncedA - syncedB;
    const diffA = durationDiff(a, durationSec);
    const diffB = durationDiff(b, durationSec);
    if (diffA === diffB) return 0;
    if (!Number.isFinite(diffA)) return 1;
    if (!Number.isFinite(diffB)) return -1;
    return diffA - diffB;
  })[0];
}

export async function matchLyrics(
  client: LrclibClientLike,
  input: LyricsMatchInput,
): Promise<LyricsMatchResult> {
  const durationSec = toWholeSeconds(input.durationSec);
  const album = input.album?.trim() ? input.album.trim() : undefined;

  if (album) {
    const hit = await client.getTrack({
      trackName: input.title,
      artistName: input.artist,
      albumName: album,
      durationSec,
    });
    if (hit) {
      const status = classify(hit);
      if (status) {
        return {
          status,
          step: 'get',
          track: hit,
          durationDiffSec: signedDiff(hit, durationSec),
        };
      }
    }
  }

  const searched = await client.searchTracks({
    trackName: input.title,
    artistName: input.artist,
  });
  const picked = pickBest(searched, durationSec);
  if (picked) {
    return {
      status: classify(picked)!,
      step: 'search',
      track: picked,
      durationDiffSec: signedDiff(picked, durationSec),
    };
  }

  const cleaned = cleanTitle(input.title);
  if (cleaned && cleaned !== input.title.trim()) {
    const retried = await client.searchTracks({
      trackName: cleaned,
      artistName: input.artist,
    });
    const repicked = pickBest(retried, durationSec);
    if (repicked) {
      return {
        status: classify(repicked)!,
        step: 'cleaned-title',
        track: repicked,
        durationDiffSec: signedDiff(repicked, durationSec),
      };
    }
  }

  return { status: 'none', step: 'miss', track: null, durationDiffSec: null };
}
