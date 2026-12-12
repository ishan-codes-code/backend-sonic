/**
 * LRCLIB hit-rate eval for the lyrics matcher. Read-only: it runs the same
 * matcher the API uses and prints one line per song plus a summary. It never
 * writes to the database.
 *
 * Usage:
 *   # From a JSON file: [{ "title", "artist", "album", "duration" }]
 *   # (duration in whole seconds, as stored in songs.duration)
 *   npx ts-node -r tsconfig-paths/register scripts/eval-lyrics.ts --file songs.json
 *
 *   # From the database (all songs, or only the given ids)
 *   DATABASE_URL=<url> npx ts-node -r tsconfig-paths/register scripts/eval-lyrics.ts --db --limit 100
 *   DATABASE_URL=<url> npx ts-node -r tsconfig-paths/register scripts/eval-lyrics.ts --db --ids <id,id,...>
 */
import { HttpService } from '@nestjs/axios';
import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import { inArray } from 'drizzle-orm';
import { readFileSync } from 'fs';
import * as schema from '../src/infrastructure/database/schema';
import { loadRuntimeConfig } from '../src/infrastructure/config/runtime-config';
import { LrclibClientService } from '../src/modules/song/lrclib-client.service';
import {
  matchLyrics,
  type LyricsMatchInput,
  type LyricsStatus,
} from '../src/modules/song/lyrics-matcher';

interface EvalInput extends LyricsMatchInput {
  title: string;
  artist: string;
}

function parseArgs(argv: string[]): {
  file?: string;
  ids?: string[];
  limit?: number;
  db: boolean;
} {
  let file: string | undefined;
  let ids: string[] | undefined;
  let limit: number | undefined;
  let db = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file' && argv[i + 1] !== undefined) {
      file = argv[++i];
    } else if (argv[i] === '--ids' && argv[i + 1] !== undefined) {
      ids = argv[++i]
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      db = true;
    } else if (argv[i] === '--limit' && argv[i + 1] !== undefined) {
      limit = Number(argv[++i]);
    } else if (argv[i] === '--db') {
      db = true;
    }
  }
  if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
    throw new Error('--limit must be a positive number');
  }
  if (!file && !db) {
    throw new Error(
      'Pass --file <path.json> or --db (optionally with --ids/--limit)',
    );
  }
  return { file, ids, limit, db };
}

/** Hostname only — never user, password, or the full URL. */
function databaseHost(databaseUrl: string): string {
  try {
    return new URL(databaseUrl).hostname || '(unknown)';
  } catch {
    return '(unparseable)';
  }
}

function readFileInputs(path: string): EvalInput[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON array of songs`);
  }
  return parsed.map((entry, index) => {
    const row = entry as Record<string, unknown>;
    if (typeof row.title !== 'string' || typeof row.artist !== 'string') {
      throw new Error(
        `Entry ${index} in ${path} needs string title and artist`,
      );
    }
    return {
      title: row.title,
      artist: row.artist,
      album: typeof row.album === 'string' ? row.album : undefined,
      durationSec: typeof row.duration === 'number' ? row.duration : undefined,
    };
  });
}

async function readDbInputs(
  ids?: string[],
  limit?: number,
): Promise<EvalInput[]> {
  const databaseUrl =
    process.env.DATABASE_URL ??
    loadRuntimeConfig({ readOnly: true }).DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is missing (env or runtime config file)');
  }
  console.log(`Database host: ${databaseHost(databaseUrl)}`);

  const db = drizzle(neon(databaseUrl), { schema });
  const songs = await db.query.songs.findMany({
    ...(ids ? { where: inArray(schema.songs.id, ids) } : {}),
    ...(limit !== undefined ? { limit } : {}),
    orderBy: (table, { asc }) => [asc(table.createdAt)],
    with: {
      artists: {
        with: { artist: true },
        orderBy: (sa, { asc }) => [asc(sa.position)],
      },
    },
  });
  return songs.map((song) => ({
    title: song.trackName,
    artist: song.artists.map((entry) => entry.artist.name).join(', '),
    album: song.albumName ?? undefined,
    durationSec: song.duration,
  }));
}

function kindLabel(status: LyricsStatus): string {
  if (status === 'synced') return 'synced';
  if (status === 'plain') return 'plain';
  return '-';
}

async function main(): Promise<void> {
  const { file, ids, limit } = parseArgs(process.argv.slice(2));
  const inputs = file ? readFileInputs(file) : await readDbInputs(ids, limit);
  console.log(`Evaluating ${inputs.length} song(s)...`);

  const client = new LrclibClientService(new HttpService());
  const counts: Record<LyricsStatus, number> = {
    synced: 0,
    plain: 0,
    instrumental: 0,
    none: 0,
  };
  let errors = 0;

  for (const input of inputs) {
    try {
      const result = await matchLyrics(client, input);
      counts[result.status] += 1;
      const diff =
        result.durationDiffSec === null
          ? '-'
          : `${result.durationDiffSec > 0 ? '+' : ''}${result.durationDiffSec}s`;
      console.log(
        `[${result.status}] "${input.title}" — ${input.artist} | step=${result.step} diff=${diff} kind=${kindLabel(result.status)}`,
      );
    } catch (error) {
      errors += 1;
      console.log(
        `[ERROR] "${input.title}" — ${input.artist} | ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const total = inputs.length;
  const pct = (count: number): string =>
    total > 0 ? `${((count / total) * 100).toFixed(1)}%` : '0.0%';
  console.log(
    `\nSummary (${total} song(s)): synced=${counts.synced} (${pct(counts.synced)}) ` +
      `plain=${counts.plain} (${pct(counts.plain)}) ` +
      `instrumental=${counts.instrumental} (${pct(counts.instrumental)}) ` +
      `none=${counts.none} (${pct(counts.none)}) errors=${errors}`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
