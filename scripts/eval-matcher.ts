/**
 * Offline eval for the YouTube Music matcher (Phase 2a).
 *
 * Read-only: SELECTs the songs catalog, queries iTunes + YouTube Music, writes
 * one CSV file. It never writes to the database and never calls the YouTube
 * Data API (no quota spent).
 *
 * Usage:
 *   DATABASE_URL=<url> npx ts-node -r tsconfig-paths/register scripts/eval-matcher.ts --limit 100 --out eval.csv
 *
 * For each song (artists joined in position order), iTunes' top hit provides
 * the "expected" album + duration (as the app does); when iTunes returns
 * nothing the song is evaluated without album/duration. The new matcher
 * (YTM search + pure scorer, same two-query flow as the resolver) picks a
 * video, which is compared against the stored youtube_id:
 *
 *   SAME — new pick equals the stored youtube_id
 *   DIFF — new pick differs (inspect the row to judge which side is right)
 *   NONE — no acceptable candidate
 *
 * Requires DATABASE_URL in the environment (or the runtime config file).
 */
import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import { writeFileSync } from 'fs';
import * as schema from '../src/infrastructure/database/schema';
import { loadRuntimeConfig } from '../src/infrastructure/config/runtime-config';
import { YtMusicService } from '../src/services/ytmusic.service';
import {
  scoreCandidates,
  splitExpectedArtists,
} from '../src/modules/youtube/ytm-candidate-scorer';
import type { YtmSongCandidate } from '../src/services/ytmusic.service';

const BETWEEN_SONGS_MS = 500;

interface ExpectedFromItunes {
  album?: string;
  durationSec?: number;
}

interface EvalRow {
  verdict: 'SAME' | 'DIFF' | 'NONE' | 'ERROR';
  track: string;
  artist: string;
  storedYoutubeId: string;
  storedYoutubeTitle: string;
  storedDuration: number;
  newId: string;
  newTitle: string;
  newArtists: string;
  newAlbum: string;
  newDuration: string;
  newScore: string;
  expectedAlbum: string;
  expectedDuration: string;
  top3: string;
}

function parseArgs(argv: string[]): { limit?: number; out: string } {
  let limit: number | undefined;
  let out = 'eval.csv';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--limit' && argv[i + 1] !== undefined) {
      limit = Number(argv[i + 1]);
      i++;
    } else if (argv[i] === '--out' && argv[i + 1] !== undefined) {
      out = argv[i + 1];
      i++;
    }
  }
  if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
    throw new Error('--limit must be a positive number');
  }
  return { limit, out };
}

function csvCell(value: string | number): string {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Hostname only — never user, password, or the full URL. */
function databaseHost(databaseUrl: string): string {
  try {
    return new URL(databaseUrl).hostname || '(unknown)';
  } catch {
    return '(unparseable)';
  }
}

async function fetchItunesExpected(
  track: string,
  artist: string,
): Promise<ExpectedFromItunes> {
  try {
    const url =
      `https://itunes.apple.com/search?term=${encodeURIComponent(`${track} ${artist}`)}` +
      `&media=music&entity=song&country=in&limit=3`;
    const response = await fetch(url);
    if (!response.ok) return {};
    const body = (await response.json()) as {
      results?: Array<{
        collectionName?: string;
        trackTimeMillis?: number;
      }>;
    };
    const hit = body.results?.[0];
    if (!hit) return {};
    return {
      album:
        typeof hit.collectionName === 'string' && hit.collectionName
          ? hit.collectionName
          : undefined,
      durationSec:
        typeof hit.trackTimeMillis === 'number' && hit.trackTimeMillis > 0
          ? Math.round(hit.trackTimeMillis / 1000)
          : undefined,
    };
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  const { limit, out } = parseArgs(process.argv.slice(2));
  const databaseUrl =
    process.env.DATABASE_URL ??
    loadRuntimeConfig({ readOnly: true }).DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is missing (env or runtime config file)');
  }
  console.log(`Database host: ${databaseHost(databaseUrl)}`);

  const db = drizzle(neon(databaseUrl), { schema });
  const songs = await db.query.songs.findMany({
    ...(limit !== undefined ? { limit } : {}),
    orderBy: (table, { asc }) => [asc(table.createdAt)],
    with: {
      artists: {
        with: { artist: true },
        orderBy: (sa, { asc }) => [asc(sa.position)],
      },
    },
  });
  console.log(`Evaluating ${songs.length} song(s)...`);

  const ytm = new YtMusicService();
  const rows: EvalRow[] = [];

  for (const song of songs) {
    const track = song.trackName;
    const artistNames = song.artists.map((entry) => entry.artist.name);
    const artist = artistNames.join(', ');
    const expected = await fetchItunesExpected(track, artist);

    // Same two-query flow as YoutubeResolverService (YTM only, no Data API).
    const artists = splitExpectedArtists(artist);
    const primary = artists[0] ?? artist.trim();
    const queries = [`${track} ${primary}`.trim()];
    if (
      artist.trim() &&
      artist.trim().toLowerCase() !== primary.toLowerCase()
    ) {
      queries.push(`${track} ${artist.trim()}`.trim());
    }

    let best: YtmSongCandidate | null = null;
    let bestScore = '';
    let top3 = '';
    let queryFailed = false;
    for (const query of queries) {
      let candidates: YtmSongCandidate[] = [];
      try {
        candidates = await ytm.searchSongs(query);
      } catch (error) {
        queryFailed = true;
        console.warn(
          `  YTM search failed for "${query}": ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      const result = scoreCandidates(
        {
          track,
          artists,
          album: expected.album,
          durationSec: expected.durationSec,
        },
        candidates,
        new Set(),
      );
      const ranked = [...result.scored].sort((a, b) => b.score - a.score);
      top3 = ranked
        .slice(0, 3)
        .map(
          (entry) =>
            `${entry.candidate.videoId}:${entry.score.toFixed(1)}:${entry.accepted ? 'ok' : (entry.rejectReason ?? 'low')}`,
        )
        .join(' | ');
      if (result.best) {
        best = result.best;
        bestScore =
          ranked
            .find((entry) => entry.candidate.videoId === best!.videoId)
            ?.score.toFixed(1) ?? '';
        break;
      }
    }

    const verdict: EvalRow['verdict'] =
      best === null
        ? queryFailed
          ? 'ERROR'
          : 'NONE'
        : best.videoId === song.youtubeId
          ? 'SAME'
          : 'DIFF';
    const row: EvalRow = {
      verdict,
      track,
      artist,
      storedYoutubeId: song.youtubeId,
      storedYoutubeTitle: song.youtubeTitle ?? '',
      storedDuration: song.duration,
      newId: best?.videoId ?? '',
      newTitle: best?.title ?? '',
      newArtists: best?.artists.join(', ') ?? '',
      newAlbum: best?.album ?? '',
      newDuration: best?.durationSec?.toString() ?? '',
      newScore: bestScore,
      expectedAlbum: expected.album ?? '',
      expectedDuration: expected.durationSec?.toString() ?? '',
      top3,
    };
    rows.push(row);
    console.log(
      `[${verdict}] "${track}" — ${artist} | stored=${song.youtubeId} new=${row.newId || '?'} score=${bestScore || '?'} | ${top3 || 'no candidates'}`,
    );
    await sleep(BETWEEN_SONGS_MS);
  }

  const header = [
    'verdict',
    'track',
    'artist',
    'stored_youtube_id',
    'stored_youtube_title',
    'stored_duration',
    'new_id',
    'new_title',
    'new_artists',
    'new_album',
    'new_duration',
    'new_score',
    'expected_album',
    'expected_duration',
    'top3',
  ];
  const csv = [
    header.map(csvCell).join(','),
    ...rows.map((row) =>
      [
        row.verdict,
        row.track,
        row.artist,
        row.storedYoutubeId,
        row.storedYoutubeTitle,
        row.storedDuration,
        row.newId,
        row.newTitle,
        row.newArtists,
        row.newAlbum,
        row.newDuration,
        row.newScore,
        row.expectedAlbum,
        row.expectedDuration,
        row.top3,
      ]
        .map(csvCell)
        .join(','),
    ),
  ].join('\n');
  writeFileSync(out, csv);
  console.log(`\nWrote ${rows.length} row(s) to ${out}`);

  const same = rows.filter((row) => row.verdict === 'SAME').length;
  const diff = rows.filter((row) => row.verdict === 'DIFF');
  const none = rows.filter((row) => row.verdict === 'NONE').length;
  const errors = rows.filter((row) => row.verdict === 'ERROR').length;
  console.log(
    `\nSummary: SAME=${same} DIFF=${diff.length} NONE=${none} ERROR=${errors}`,
  );
  if (diff.length > 0) {
    console.log('DIFF list (mark which side is right):');
    for (const row of diff) {
      console.log(
        `  "${row.track}" — ${row.artist}: stored=${row.storedYoutubeId} new=${row.newId} (score ${row.newScore})`,
      );
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
