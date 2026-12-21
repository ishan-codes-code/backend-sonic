export interface DbErrorDetails {
  code?: string | number;
  message: string;
}

/**
 * Extract a log-safe code and one-line message from a query failure.
 *
 * Drizzle wraps driver errors: the outer message holds the full SQL and
 * params ("Failed query: ...") while `error.cause` carries the real code
 * and message. Prefer the cause when it exists.
 */
export function dbErrorDetails(error: unknown): DbErrorDetails {
  const outer = error as { cause?: unknown } | null;
  const source = (outer?.cause ?? error) as {
    code?: unknown;
    message?: unknown;
  } | null;
  const code = source?.code;
  const raw =
    typeof source === 'string'
      ? source
      : typeof source?.message === 'string'
        ? source.message
        : String(error);
  const firstLine = raw.split('\n')[0].trim();
  const message = firstLine.startsWith('Failed query')
    ? 'database query failed'
    : firstLine;
  return {
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    message,
  };
}
