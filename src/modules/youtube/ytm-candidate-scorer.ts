import { splitArtists } from '../../shared/utils/artist.utils';
import type { YtmSongCandidate } from '../../services/ytmusic.service';

// ── Thresholds (exported so the eval can tune them) ───────────────────────────

export const TITLE_MIN = 0.8;
export const DURATION_REJECT_SEC = 15;
export const MIN_ACCEPT_SCORE = 60;
export const ARTIST_MATCH_MIN = 0.8;
export const ALBUM_MATCH_MIN = 0.5;
export const TIE_BREAK_POINTS = 3;

export const TITLE_WEIGHT = 40;
export const ARTIST_WEIGHT = 25;
export const ALBUM_WEIGHT = 20;
export const ALBUM_NEUTRAL_SCORE = 10;
export const DURATION_UNKNOWN_SCORE = 8;

export const DURATION_CLOSE_SEC = 2;
export const DURATION_CLOSE_SCORE = 15;
export const DURATION_NEAR_SEC = 5;
export const DURATION_NEAR_SCORE = 10;
export const DURATION_FAR_SEC = 10;
export const DURATION_FAR_SCORE = 5;
export const DURATION_EDGE_SCORE = 0;

export const RANK_BONUS = [3, 2, 1];

export const COMPILATION_PENALTY = 10;
export const SOFT_TAG_PENALTY = 8;
export const SOFT_TAG_PENALTY_CAP = 16;

/** A compilation pick is fine only when the requested album matches it. */
export const COMPILATION_ALBUM_PATTERN =
  /greatest hits|best of|\bhits\b|top \d+|collection|compilation|jukebox|essentials|various|desi songs/i;

/** Hard reject when present in the candidate but absent from the requested title. */
export const BAD_TAG_PATTERNS: RegExp[] = [
  /\bkaraoke\b/,
  /\binstrumental\b/,
  /\bcover\b/,
  /\bslowed\b/,
  /\breverb\b/,
  /\blo[\s-]?fi\b/,
  /\b8\s*d\b/,
  /\bnightcore\b/,
  /\bmashup\b/,
  /\bteaser\b/,
  /\btrailer\b/,
  /first look/,
  /sped[\s-]+up/,
  /\btribute\b/,
];

/** Soft penalty when present in the candidate but absent from the requested title. */
export const SOFT_TAG_PATTERNS: RegExp[] = [
  /\bremix\b/,
  /\blive\b/,
  /\bacoustic\b/,
  /\bunplugged\b/,
  /\breprise\b/,
  /\bedit\b/,
  /\bversion\b/,
  /\bmix\b/,
];

const FEAT_SPLIT_PATTERN = /\b(?:feat\.?|ft\.?|featuring)\b/i;

// ── Types ─────────────────────────────────────────────────────────────────────

export interface YtmExpectedTrack {
  track: string;
  artists: string[];
  album?: string;
  durationSec?: number;
}

export interface YtmCandidateScore {
  candidate: YtmSongCandidate;
  rank: number;
  accepted: boolean;
  rejectReason: string | null;
  titleSim: number;
  artistFraction: number;
  albumSim: number;
  titleScore: number;
  artistScore: number;
  albumScore: number;
  durationScore: number;
  rankBonus: number;
  penalty: number;
  score: number;
}

export interface YtmMatchResult {
  best: YtmSongCandidate | null;
  scored: YtmCandidateScore[];
}

// ── Small pure helpers ────────────────────────────────────────────────────────

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

/**
 * Matching-only normalizer: like normalizeString, but preserves non-Latin
 * letters instead of erasing them, so distinct mixed-script titles cannot
 * collapse to the same key (e.g. 'Song One الأخرى' vs 'Song One تم هى هو').
 * Database keys keep using legacy normalizeString; only matching uses this.
 */
export function matchNormalize(value: string): string {
  if (!value) return '';
  return value
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/\(.*?\)/g, '')
    .replace(/\[.*?\]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokens(value: string): string[] {
  return matchNormalize(value ?? '')
    .split(' ')
    .filter((token) => token.length > 0);
}

export function tokensMatch(a: string, b: string): boolean {
  if (a === b) return true;
  return a.length >= 5 && b.length >= 5 && levenshtein(a, b) <= 1;
}

/** Dice coefficient over greedily matched tokens. */
export function diceSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const used = new Array<boolean>(b.length).fill(false);
  let matched = 0;
  for (const tokenA of a) {
    for (let i = 0; i < b.length; i++) {
      if (!used[i] && tokensMatch(tokenA, b[i])) {
        used[i] = true;
        matched++;
        break;
      }
    }
  }
  return (2 * matched) / (a.length + b.length);
}

export function artistNamesMatch(a: string, b: string): boolean {
  const normA = matchNormalize(a ?? '');
  const normB = matchNormalize(b ?? '');
  if (!normA || !normB) return false;
  const maxLen = Math.max(normA.length, normB.length);
  return 1 - levenshtein(normA, normB) / maxLen >= ARTIST_MATCH_MIN;
}

/**
 * Split a raw artist string on commas/& (splitArtists) and additionally on
 * feat./ft./featuring boundaries. Idempotent for already-split names.
 */
export function splitExpectedArtists(raw: string): string[] {
  const out: string[] = [];
  for (const part of splitArtists(raw ?? '')) {
    for (const sub of part.split(FEAT_SPLIT_PATTERN)) {
      const name = sub.trim().replace(/^[\s,.;:&-]+|[\s,.;:&-]+$/g, '');
      if (
        name &&
        !out.some((known) => known.toLowerCase() === name.toLowerCase())
      ) {
        out.push(name);
      }
    }
  }
  return out;
}

function flattenArtists(names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    for (const sub of splitExpectedArtists(name)) {
      if (!out.some((known) => known.toLowerCase() === sub.toLowerCase())) {
        out.push(sub);
      }
    }
  }
  return out;
}

function hasFiniteDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// ── Scoring ───────────────────────────────────────────────────────────────────

export function scoreCandidates(
  expected: YtmExpectedTrack,
  candidates: YtmSongCandidate[],
  excludeIds: Set<string> = new Set(),
): YtmMatchResult {
  const requestedArtists = flattenArtists(expected.artists ?? []);
  const expectedTokens = tokens(expected.track ?? '');
  const expectedAlbum = (expected.album ?? '').trim();
  const expectedAlbumTokens = expectedAlbum ? tokens(expectedAlbum) : [];
  const requestedTitleLower = (expected.track ?? '').toLowerCase();
  const expectedDuration = hasFiniteDuration(expected.durationSec)
    ? expected.durationSec
    : null;

  const scored: YtmCandidateScore[] = candidates.map((candidate, rank) => {
    const entry: YtmCandidateScore = {
      candidate,
      rank,
      accepted: false,
      rejectReason: null,
      titleSim: 0,
      artistFraction: 0,
      albumSim: 0,
      titleScore: 0,
      artistScore: 0,
      albumScore: 0,
      durationScore: 0,
      rankBonus: 0,
      penalty: 0,
      score: 0,
    };

    // ── Hard rejects ──
    if (excludeIds.has(candidate.videoId)) {
      entry.rejectReason = 'excluded';
      return entry;
    }

    entry.titleSim = diceSimilarity(expectedTokens, tokens(candidate.title));
    if (entry.titleSim < TITLE_MIN) {
      entry.rejectReason = 'title';
      return entry;
    }

    const candidateArtists = flattenArtists(candidate.artists ?? []);
    const matchedArtists = requestedArtists.filter((requested) =>
      candidateArtists.some((name) => artistNamesMatch(requested, name)),
    );
    entry.artistFraction =
      requestedArtists.length > 0
        ? matchedArtists.length / requestedArtists.length
        : 0;
    if (requestedArtists.length > 0 && matchedArtists.length === 0) {
      entry.rejectReason = 'artist';
      return entry;
    }

    const candidateDuration = hasFiniteDuration(candidate.durationSec)
      ? candidate.durationSec
      : null;
    if (
      expectedDuration !== null &&
      candidateDuration !== null &&
      Math.abs(candidateDuration - expectedDuration) > DURATION_REJECT_SEC
    ) {
      entry.rejectReason = 'duration';
      return entry;
    }

    const candidateText =
      `${candidate.title ?? ''} ${candidate.album ?? ''}`.toLowerCase();
    const badTag = BAD_TAG_PATTERNS.find(
      (pattern) =>
        pattern.test(candidateText) && !pattern.test(requestedTitleLower),
    );
    if (badTag) {
      entry.rejectReason = `bad-tag:${badTag.source}`;
      return entry;
    }

    // ── Component scores ──
    entry.titleScore = TITLE_WEIGHT * entry.titleSim;
    entry.artistScore = ARTIST_WEIGHT * entry.artistFraction;

    if (expectedAlbum) {
      entry.albumSim = diceSimilarity(
        expectedAlbumTokens,
        tokens(candidate.album ?? ''),
      );
      entry.albumScore = ALBUM_WEIGHT * entry.albumSim;
    } else {
      entry.albumSim = 0;
      entry.albumScore = ALBUM_NEUTRAL_SCORE;
    }

    if (expectedDuration !== null && candidateDuration !== null) {
      const delta = Math.abs(candidateDuration - expectedDuration);
      entry.durationScore =
        delta <= DURATION_CLOSE_SEC
          ? DURATION_CLOSE_SCORE
          : delta <= DURATION_NEAR_SEC
            ? DURATION_NEAR_SCORE
            : delta <= DURATION_FAR_SEC
              ? DURATION_FAR_SCORE
              : DURATION_EDGE_SCORE;
    } else {
      entry.durationScore = DURATION_UNKNOWN_SCORE;
    }

    entry.rankBonus = RANK_BONUS[rank] ?? 0;

    // ── Penalties ──
    let penalty = 0;
    if (
      expectedAlbum &&
      candidate.album &&
      COMPILATION_ALBUM_PATTERN.test(candidate.album) &&
      entry.albumSim < ALBUM_MATCH_MIN
    ) {
      penalty -= COMPILATION_PENALTY;
    }
    const softHits = SOFT_TAG_PATTERNS.filter(
      (pattern) =>
        pattern.test(candidateText) && !pattern.test(requestedTitleLower),
    ).length;
    if (softHits > 0) {
      penalty -= Math.min(softHits * SOFT_TAG_PENALTY, SOFT_TAG_PENALTY_CAP);
    }
    entry.penalty = penalty;

    entry.score =
      entry.titleScore +
      entry.artistScore +
      entry.albumScore +
      entry.durationScore +
      entry.rankBonus +
      entry.penalty;
    entry.accepted = entry.score >= MIN_ACCEPT_SCORE;
    return entry;
  });

  const accepted = scored
    .filter((entry) => entry.accepted)
    .sort((a, b) => b.score - a.score);
  let best: YtmCandidateScore | null = accepted[0] ?? null;
  if (best) {
    const contenders = accepted.filter(
      (entry) => best!.score - entry.score <= TIE_BREAK_POINTS,
    );
    contenders.sort((a, b) => b.albumSim - a.albumSim || a.rank - b.rank);
    best = contenders[0];
  }

  return { best: best?.candidate ?? null, scored };
}
