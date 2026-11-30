import { neon, neonConfig, Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import * as schema from './schema';
import { SongCatalogService } from '../../modules/song/song-catalog.service';
import {
  buildWsPoolOptions,
  createTimeoutFetch,
  DB_QUERY_TIMEOUT_MS,
  installHttpQueryTimeout,
} from './database.module';

/** Never resolves on its own; rejects when the passed signal aborts. */
function hangingFetch(_url: any, init?: any): Promise<any> {
  return new Promise((_, reject) => {
    const signal = init?.signal as AbortSignal | undefined;
    if (!signal) return;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

describe('database query timeout', () => {
  let prevFetchFunction: unknown;

  beforeEach(() => {
    prevFetchFunction = (neonConfig as any).fetchFunction;
  });

  afterEach(() => {
    (neonConfig as any).fetchFunction = prevFetchFunction;
    jest.restoreAllMocks();
  });

  it('shares one 30-second timeout', () => {
    expect(DB_QUERY_TIMEOUT_MS).toBe(30_000);
  });

  it('sets query_timeout on the WebSocket Pool', () => {
    const options = buildWsPoolOptions('postgresql://u:p@host/db');
    expect(options).toEqual({
      connectionString: 'postgresql://u:p@host/db',
      query_timeout: DB_QUERY_TIMEOUT_MS,
    });
    const pool = new Pool(options);
    try {
      expect((pool as any).options.query_timeout).toBe(DB_QUERY_TIMEOUT_MS);
    } finally {
      void pool.end().catch(() => {});
    }
  });

  it('passes successful HTTP requests through with a live signal', async () => {
    const seen: AbortSignal[] = [];
    const baseFetch = jest.fn(async (_url: any, init?: any) => {
      seen.push(init.signal as AbortSignal);
      return { ok: true } as any;
    });
    const wrapped = createTimeoutFetch(baseFetch as any);

    await expect(wrapped('http://db/sql' as any, {} as any)).resolves.toEqual({
      ok: true,
    });
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0].aborted).toBe(false);
  });

  it('aborts a stalled HTTP request', async () => {
    const wrapped = createTimeoutFetch(hangingFetch as any, 20);
    const start = Date.now();
    await expect(
      wrapped('http://db/sql' as any, { method: 'POST' } as any),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(Date.now() - start).toBeLessThan(5_000);
  });

  it('gives a later HTTP request a fresh deadline', async () => {
    const signals: AbortSignal[] = [];
    const baseFetch = jest.fn(async (_url: any, init?: any) => {
      signals.push(init.signal as AbortSignal);
      return hangingFetch(_url, init);
    });
    const wrapped = createTimeoutFetch(baseFetch as any, 20);

    await expect(wrapped('http://db/1' as any)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);

    // A second request after the first timed out still starts un-aborted:
    // the deadline signal is per-request, never shared from startup.
    const okFetch = jest.fn(async (_url: any, init?: any) => {
      signals.push(init.signal as AbortSignal);
      return { ok: true } as any;
    });
    const wrappedOk = createTimeoutFetch(okFetch as any, 20);
    await expect(wrappedOk('http://db/2' as any)).resolves.toEqual({
      ok: true,
    });
    expect(signals).toHaveLength(2);
    expect(signals[1].aborted).toBe(false);
    expect(signals[0]).not.toBe(signals[1]);
  });

  it('still honours a caller abort before the deadline', async () => {
    const wrapped = createTimeoutFetch(hangingFetch as any, 30_000);
    const controller = new AbortController();
    const pending = wrapped(
      'http://db/sql' as any,
      { signal: controller.signal } as any,
    );
    controller.abort(new Error('caller stopped'));
    await expect(pending).rejects.toThrow('caller stopped');
  });

  it('installs via neonConfig.fetchFunction without double-wrapping', () => {
    const holder: { fetchFunction?: unknown } = {};
    installHttpQueryTimeout(holder);
    const first = holder.fetchFunction;
    expect(typeof first).toBe('function');
    installHttpQueryTimeout(holder);
    expect(holder.fetchFunction).toBe(first);
  });

  it('a stalled findByYoutubeId rejects', async () => {
    installHttpQueryTimeout(
      neonConfig as any,
      hangingFetch as any,
      20,
    );
    const sql = neon('postgresql://user:pass@localhost:5432/db');
    const db = drizzle(sql, { schema });
    const catalog = new SongCatalogService(db as any);

    // Rejects (drizzle wraps the abort) instead of hanging: the existing
    // processJob/executeJobWithTimeout failure path handles it as a normal
    // job failure, and the queue slot is released in order there.
    await expect(catalog.findByYoutubeId('dQw4w9WgXcQ')).rejects.toThrow();
  });

  it('a later drizzle query still works after a stall', async () => {
    installHttpQueryTimeout(
      neonConfig as any,
      hangingFetch as any,
      20,
    );
    const sql = neon('postgresql://user:pass@localhost:5432/db');
    const db = drizzle(sql, { schema });

    await expect(db.query.songs.findFirst()).rejects.toThrow();

    // Fresh deadline, healthy backend: the next query goes through.
    (neonConfig as any).fetchFunction = createTimeoutFetch(
      (async () => ({
        ok: true,
        json: async () => ({ fields: [], rows: [] }),
      })) as any,
      5_000,
    );
    await expect(db.query.songs.findFirst()).resolves.toBeUndefined();
  });
});
