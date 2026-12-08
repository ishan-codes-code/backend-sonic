/**
 * Shared download-job limits and failure messages.
 *
 * The worker (SongProcessorService) and the API (SongJobsService) both import
 * from here so the timeout and the pending-job expiry can never drift apart.
 */

/** Hard limit for one download job on the worker. Abort fires at this age. */
export const JOB_TIMEOUT_MS = 180_000;

/**
 * A pending API job is treated as expired (stuck worker, lost callback) after
 * the job limit plus this grace period. Checked lazily on status polls and new
 * requests; there is no background timer.
 */
export const PENDING_JOB_EXPIRY_MS = JOB_TIMEOUT_MS + 30_000;

/**
 * Wait estimates stay on the old snappy values so queued songs keep showing
 * short retry-after hints. Never use JOB_TIMEOUT_MS for estimates.
 */
export const ESTIMATE_ACTIVE_JOB_MS = 60_000;
export const ESTIMATE_WAITING_JOB_MS = 45_000;

// ── Safe failure messages ────────────────────────────────────────────────────
// The only download-failure texts the app ever sees. The worker classifies
// every download error into this list; the API accepts only these values and
// replaces anything else with the general message. Raw errors, command output
// and paths stay in the worker log.

export const DOWNLOAD_FAILED_TIMEOUT =
  'Download timed out. Please try again.';
export const DOWNLOAD_FAILED_UNAVAILABLE = 'This video is unavailable.';
export const DOWNLOAD_FAILED_BLOCKED =
  'YouTube blocked this download. Please try again later.';
export const DOWNLOAD_FAILED_TOO_LONG = 'This song is too long.';
export const DOWNLOAD_FAILED_TOO_SHORT = 'This song is too short.';
export const DOWNLOAD_FAILED_WRONG_AUDIO = "This video doesn't match the song.";
export const DOWNLOAD_FAILED_STORAGE =
  'Storage failed. Please try again later.';
export const DOWNLOAD_FAILED_GENERAL = 'Download failed. Please try again.';

export const DOWNLOAD_FAILURE_MESSAGES = [
  DOWNLOAD_FAILED_TIMEOUT,
  DOWNLOAD_FAILED_UNAVAILABLE,
  DOWNLOAD_FAILED_BLOCKED,
  DOWNLOAD_FAILED_TOO_LONG,
  DOWNLOAD_FAILED_TOO_SHORT,
  DOWNLOAD_FAILED_WRONG_AUDIO,
  DOWNLOAD_FAILED_STORAGE,
  DOWNLOAD_FAILED_GENERAL,
] as const;

export type DownloadFailureMessage =
  (typeof DOWNLOAD_FAILURE_MESSAGES)[number];

/**
 * Marks a yt-dlp process failure in its error message. The launcher puts it
 * there and downloadAudio's wrap preserves message text, so the classifier
 * can reliably tell yt-dlp failures from our own errors even after wrapping.
 */
export const YTDLP_FAILURE_MARKER = 'yt-dlp failed';

export function isDownloadFailureMessage(
  value: unknown,
): value is DownloadFailureMessage {
  return (
    typeof value === 'string' &&
    (DOWNLOAD_FAILURE_MESSAGES as readonly string[]).includes(value)
  );
}

/** Keep list members, replace everything else with the general message. */
export function toSafeFailureMessage(value: unknown): DownloadFailureMessage {
  return isDownloadFailureMessage(value)
    ? value
    : DOWNLOAD_FAILED_GENERAL;
}

/**
 * Classify a worker download error into one safe message. Our own errors
 * (timeout, duration, storage) match on the full error text; yt-dlp output
 * is classified only from stderr lines starting with "ERROR:", so the
 * command, arguments, paths, and warnings can never misclassify (e.g. a path
 * containing "429" stays general). Anything unrecognized becomes the general
 * message.
 */
export function classifyDownloadError(error: unknown): DownloadFailureMessage {
  // A yt-dlp process failure is classified only from its stderr ERROR:
  // lines: every match below, including timeout and storage, reads those
  // lines, and without any ERROR: line the failure is general. Our own
  // errors keep matching on the full error text.
  const ytDlpFailure = isYtDlpProcessFailure(error);
  const errorLines = ytDlpFailure ? collectYtDlpErrorLines(error) : '';
  if (ytDlpFailure && !errorLines) {
    return DOWNLOAD_FAILED_GENERAL;
  }
  const text = ytDlpFailure ? errorLines : collectErrorText(error);

  if (
    hasErrorName(error, ['AbortError', 'TimeoutError']) ||
    includesAny(text, ['timed out', 'timeout', 'aborted', 'aborterror'])
  ) {
    return DOWNLOAD_FAILED_TIMEOUT;
  }
  if (includesAny(text, ['exceeds the maximum', 'too long'])) {
    return DOWNLOAD_FAILED_TOO_LONG;
  }
  if (includesAny(text, ['less than the minimum', 'too short'])) {
    return DOWNLOAD_FAILED_TOO_SHORT;
  }
  if (includesAny(text, ['does not match the expected'])) {
    return DOWNLOAD_FAILED_WRONG_AUDIO;
  }
  if (
    includesAny(text, [
      'r2 upload failed',
      'storage check failed',
      'missing after upload',
      'local music folder',
      'local file',
      'unsafemusicdir',
      'storage failed',
      'enospc',
      'no space left on device',
    ])
  ) {
    return DOWNLOAD_FAILED_STORAGE;
  }

  // yt-dlp failures: only ERROR: lines count, bot blocks before unavailability.
  // Without any ERROR: line the failure is not a recognized yt-dlp error.
  const ytDlpErrors = collectYtDlpErrorLines(error);
  if (!ytDlpErrors) {
    return DOWNLOAD_FAILED_GENERAL;
  }
  if (
    includesAny(ytDlpErrors, [
      'http error 429',
      'too many requests',
      'rate-limit',
      'rate limit',
      'sign in to confirm',
      'not a bot',
      'confirm you are not a bot',
      'bot detection',
      'captcha',
      'http error 403',
      'forbidden',
      'blocked',
    ])
  ) {
    return DOWNLOAD_FAILED_BLOCKED;
  }
  if (
    includesAny(ytDlpErrors, [
      'video unavailable',
      'private video',
      'this video is no longer',
      'has been removed',
      'has been deleted',
      'video has been removed',
      'account terminated',
    ])
  ) {
    return DOWNLOAD_FAILED_UNAVAILABLE;
  }
  return DOWNLOAD_FAILED_GENERAL;
}

function includesAny(text: string, needles: string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}

/** True when the error or its cause chain carries a yt-dlp failure marker. */
function isYtDlpProcessFailure(error: unknown): boolean {
  if (typeof error === 'string') {
    return error.includes(YTDLP_FAILURE_MARKER);
  }
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const record = current as { message?: unknown; cause?: unknown };
    if (
      typeof record.message === 'string' &&
      record.message.includes(YTDLP_FAILURE_MARKER)
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

function hasErrorName(error: unknown, names: string[]): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const record = current as { name?: unknown; cause?: unknown };
    if (typeof record.name === 'string' && names.includes(record.name)) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

/**
 * Lowercased stderr lines starting with "ERROR:" from the error and its
 * cause chain. Empty when there are none.
 */
function collectYtDlpErrorLines(error: unknown): string {
  const lines: string[] = [];
  const pushErrorLines = (message: string) => {
    for (const line of message.split('\n')) {
      if (line.trimStart().startsWith('ERROR:')) {
        lines.push(line);
      }
    }
  };
  if (typeof error === 'string') {
    pushErrorLines(error);
  } else {
    let current: unknown = error;
    const seen = new Set<unknown>();
    while (current && typeof current === 'object' && !seen.has(current)) {
      seen.add(current);
      const record = current as { message?: unknown; cause?: unknown };
      if (typeof record.message === 'string') pushErrorLines(record.message);
      current = record.cause;
    }
  }
  return lines.join('\n').toLowerCase();
}

/** Lowercased names + messages of the error and its cause chain. */
function collectErrorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const record = current as {
      name?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (typeof record.name === 'string') parts.push(record.name);
    if (typeof record.message === 'string') parts.push(record.message);
    current = record.cause;
  }
  if (typeof error === 'string') parts.push(error);
  return parts.join(' ').toLowerCase();
}
