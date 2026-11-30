import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import * as schema from './schema';
import { DRIZZLE_PROVIDER } from './database.constants';

export { DRIZZLE_PROVIDER } from './database.constants';

/** Shared query deadline for both database drivers (WS and HTTP). */
export const DB_QUERY_TIMEOUT_MS = 30_000;

const TIMEOUT_FETCH_MARKER = '__sonicQueryTimeout';

/**
 * Wrap a fetch implementation so every request gets its own abort deadline.
 * A fresh `AbortSignal.timeout` is created per call (never shared), combined
 * with any caller signal. Driver-supported via `neonConfig.fetchFunction`
 * (@neondatabase/serverless 1.0.2): the HTTP driver calls it as
 * `fetchFunction(url, { method, body, headers, ...fetchOptions })`.
 */
export function createTimeoutFetch(
  baseFetch: typeof fetch = fetch,
  timeoutMs: number = DB_QUERY_TIMEOUT_MS,
): typeof fetch {
  const wrapped = (async (input: any, init?: any) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    let signal: AbortSignal = timeoutSignal;
    if (init?.signal) {
      const callerSignal = init.signal as AbortSignal;
      if (typeof (AbortSignal as any).any === 'function') {
        signal = AbortSignal.any([callerSignal, timeoutSignal]);
      } else {
        const controller = new AbortController();
        if (callerSignal.aborted) {
          controller.abort(callerSignal.reason);
        } else {
          const onCallerAbort = () =>
            controller.abort(callerSignal.reason);
          callerSignal.addEventListener('abort', onCallerAbort, {
            once: true,
          });
          timeoutSignal.addEventListener(
            'abort',
            () => {
              callerSignal.removeEventListener('abort', onCallerAbort);
              controller.abort(timeoutSignal.reason);
            },
            { once: true },
          );
        }
        signal = controller.signal;
      }
    }
    return baseFetch(input, { ...init, signal });
  }) as typeof fetch;
  (wrapped as any)[TIMEOUT_FETCH_MARKER] = true;
  return wrapped;
}

/**
 * Install the per-request HTTP timeout on the neon driver. Safe to call more
 * than once: an already-installed wrapper is left in place.
 */
export function installHttpQueryTimeout(
  neonConfig: { fetchFunction?: unknown },
  baseFetch?: typeof fetch,
  timeoutMs: number = DB_QUERY_TIMEOUT_MS,
): void {
  const current = neonConfig.fetchFunction;
  if (
    typeof current === 'function' &&
    (current as any)[TIMEOUT_FETCH_MARKER]
  ) {
    return;
  }
  const base =
    baseFetch ??
    (typeof current === 'function' ? (current as typeof fetch) : fetch);
  neonConfig.fetchFunction = createTimeoutFetch(base, timeoutMs);
}

/** WebSocket Pool options with the shared query timeout (milliseconds). */
export function buildWsPoolOptions(connectionString: string): {
  connectionString: string;
  query_timeout: number;
} {
  return { connectionString, query_timeout: DB_QUERY_TIMEOUT_MS };
}

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: DRIZZLE_PROVIDER,
      inject: [ConfigService],
      useFactory: async (configService: ConfigService) => {
        const connectionString = configService.get<string>('database.url');
        if (!connectionString) return undefined;

        const useWs = configService.get<string>('USE_WS_DB') === 'true';

        if (useWs) {
          console.log('running ws');
          // Worker on EC2/Docker — use WebSocket
          const { neonConfig, Pool } = await import('@neondatabase/serverless');
          const { drizzle } = await import('drizzle-orm/neon-serverless');
          const ws = await import('ws');
          neonConfig.webSocketConstructor = ws.default;
          const pool = new Pool(buildWsPoolOptions(connectionString));
          return drizzle(pool, { schema });
        } else {
          // API on Render — use HTTP (lightweight, serverless-friendly)
          const { neon, neonConfig } = await import(
            '@neondatabase/serverless'
          );
          const { drizzle } = await import('drizzle-orm/neon-http');
          // Every HTTP request gets its own abort deadline. No retries: a
          // timed-out write may still have committed on the server.
          installHttpQueryTimeout(neonConfig);
          const sql = neon(connectionString);
          return drizzle(sql, { schema });
        }
      },
    },
  ],
  exports: [DRIZZLE_PROVIDER],
})
export class DatabaseModule {}
