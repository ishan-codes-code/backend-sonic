import {
  Injectable,
  HttpException,
  HttpStatus,
  OnModuleInit,
} from '@nestjs/common';
import * as fs from 'fs-extra';
import * as path from 'path';
import * as os from 'os';
import { execSync, spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { getDefaultYtDlpCookiesPath } from '../../infrastructure/config/runtime-config';
import { R2Service } from '../../infrastructure/r2/r2.service';
import { YTDLP_FAILURE_MARKER } from './song-job.constants';
import {
  buildLocalR2Key,
  closeValidatedMusicDir,
  copyFileIntoMusicDir,
  ensureLocalMusicDir,
  getLocalSongPath,
  isValidYoutubeId,
  openValidatedMusicDir,
  parseLocalR2Key,
  renameInMusicDir,
  unlinkInMusicDir,
} from '../../infrastructure/storage/local-storage';

const YTDlpWrap = require('yt-dlp-wrap').default;
const ffmpegStatic = require('ffmpeg-static');

const MAX_SONG_DURATION_SECONDS = 600;
const MIN_SONG_DURATION_SECONDS = 30;

/** Only a tail of yt-dlp stderr is kept, for the service log and failures. */
const MAX_YTDLP_STDERR_TAIL = 8192;

/**
 * App-specific parent for per-download temp folders: `<os.tmpdir()>/sonic-downloads/`.
 * Every download gets its own folder inside it; stale folders from crashed
 * jobs are removed on service startup. Nothing outside this parent is touched.
 */
export const DOWNLOAD_TEMP_PARENT_NAME = 'sonic-downloads';

export function getDownloadTempParent(): string {
  return path.join(os.tmpdir(), DOWNLOAD_TEMP_PARENT_NAME);
}

/**
 * Reject an unsafe download temp parent: a symlink, a non-directory, or —
 * where ownership is available — one owned by another user or writable by
 * group/other. Never chmods or deletes the parent; callers decide whether
 * to skip (cleanup) or fail (job creation).
 */
export function assertDownloadTempParentSafe(
  parent: string,
  stats: fs.Stats,
): void {
  if (stats.isSymbolicLink()) {
    throw new Error(`Unsafe download temp parent (symlink): ${parent}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Unsafe download temp parent (not a directory): ${parent}`);
  }
  if (typeof process.getuid === 'function') {
    if (stats.uid !== process.getuid()) {
      throw new Error(`Unsafe download temp parent (owner mismatch): ${parent}`);
    }
    if ((stats.mode & 0o022) !== 0) {
      throw new Error(
        `Unsafe download temp parent (group/other writable): ${parent}`,
      );
    }
  }
}

/**
 * Return the validated download temp parent, creating a missing one with
 * mode 0o700 (and validating it too). An already-existing parent — including
 * one created concurrently — is validated instead of failing. Throws when
 * the parent is unsafe, without writing anything.
 */
export async function ensureDownloadTempParent(): Promise<string> {
  const parent = getDownloadTempParent();
  let stats: fs.Stats;
  try {
    stats = await fs.lstat(parent);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
    try {
      await fs.mkdir(parent, { mode: 0o700 });
    } catch (mkdirErr: any) {
      if (mkdirErr?.code !== 'EEXIST') throw mkdirErr;
    }
    stats = await fs.lstat(parent);
  }
  assertDownloadTempParentSafe(parent, stats);
  return parent;
}

/**
 * Remove leftover per-download folders from a previous run. Only deletes
 * entries directly inside the app-specific parent. Never throws: startup and
 * jobs must not fail because of stale temp cleanup. An unsafe parent is
 * warned about and skipped — never chmodded or deleted.
 */
export async function cleanupStaleDownloadDirs(): Promise<void> {
  const parent = getDownloadTempParent();
  try {
    const stats = await fs.lstat(parent);
    assertDownloadTempParentSafe(parent, stats);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    console.warn(
      'Skipping stale download temp cleanup (unsafe parent):',
      err?.message ?? err,
    );
    return;
  }
  let entries: string[];
  try {
    entries = await fs.readdir(parent);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    console.warn(
      'Failed to list stale download temp dir:',
      err?.message ?? err,
    );
    return;
  }
  const resolvedParent = path.resolve(parent);
  for (const entry of entries) {
    if (entry === '.' || entry === '..' || entry.length === 0) continue;
    const candidate = path.resolve(resolvedParent, entry);
    if (
      candidate !== resolvedParent &&
      !candidate.startsWith(resolvedParent + path.sep)
    ) {
      continue;
    }
    try {
      await fs.remove(candidate);
    } catch (err: any) {
      console.warn(
        `Failed to remove stale download temp dir ${entry}:`,
        err?.message ?? err,
      );
    }
  }
}

/**
 * Stop a child process and everything it spawned. On POSIX the download child
 * is started detached (its own process group), so SIGKILL to the group stops
 * yt-dlp and its FFmpeg children together; this works on Termux, which is
 * Linux. Falls back to a direct SIGKILL (and taskkill /T on Windows) when the
 * group kill is unavailable. Never throws.
 */
export function killProcessTree(child: Pick<ChildProcess, 'pid' | 'kill'>): void {
  const pid = child?.pid;
  if (typeof pid === 'number' && pid > 0 && process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Already exited, or no process group: fall through to a direct kill.
    }
  }
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
      return;
    } catch {
      // Fall through to a direct kill.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already exited.
  }
}

/** Name of the cookies copy staged into each download's temp folder. */
export const STAGED_COOKIES_FILENAME = 'cookies.txt';

/**
 * Redact the userinfo (credentials) of a proxy URL, keeping scheme and host.
 * URLs without userinfo are returned unchanged.
 */
export function redactProxyUrl(proxy: string): string {
  const schemeEnd = proxy.indexOf('://');
  const start = schemeEnd < 0 ? 0 : schemeEnd + 3;
  const rest = proxy.slice(start);
  // The authority ends at the first '/', '?' or '#'; an '@' past that
  // point is path/query/fragment data, never a userinfo delimiter.
  let authorityEnd = rest.length;
  for (const sep of ['/', '?', '#']) {
    const idx = rest.indexOf(sep);
    if (idx >= 0 && idx < authorityEnd) authorityEnd = idx;
  }
  const authority = rest.slice(0, authorityEnd);
  // The last '@' fails safe: a raw '@' inside the password still redacts
  // fully, and the worst case is over-redacting the host, never a leak.
  const at = authority.lastIndexOf('@');
  if (at <= 0) return proxy;
  return `${proxy.slice(0, start)}***${rest.slice(at)}`;
}

/** Extract the userinfo part of a proxy URL, when it carries credentials. */
function getProxyUserinfo(proxy: string): string | undefined {
  const schemeEnd = proxy.indexOf('://');
  const rest = schemeEnd < 0 ? proxy : proxy.slice(schemeEnd + 3);
  // Same authority boundary as redactProxyUrl: first '/', '?' or '#'.
  let authorityEnd = rest.length;
  for (const sep of ['/', '?', '#']) {
    const idx = rest.indexOf(sep);
    if (idx >= 0 && idx < authorityEnd) authorityEnd = idx;
  }
  const authority = rest.slice(0, authorityEnd);
  const at = authority.lastIndexOf('@');
  if (at <= 0) return undefined;
  return authority.slice(0, at);
}

/**
 * Redact proxy credentials from free text (yt-dlp stderr tails, errors).
 * Replaces the full configured URL with its redacted form plus any bare
 * `userinfo@` echo, using literal matching so credential characters are never
 * treated as a pattern. Without a proxy the text is returned unchanged.
 */
export function redactProxyCredentials(text: string, proxy?: string): string {
  if (!proxy) return text;
  let redacted = text.split(proxy).join(redactProxyUrl(proxy));
  const userinfo = getProxyUserinfo(proxy);
  if (userinfo) {
    redacted = redacted.split(`${userinfo}@`).join('***@');
  }
  return redacted;
}

/**
 * Rebuild a spawn failure without the properties that carry the yt-dlp
 * argument list: spawnargs includes --proxy credentials. Keeps the redacted
 * message and the errno code only.
 */
function toRedactedSpawnError(error: Error, proxy?: string): Error {
  const rebuilt = new Error(redactProxyCredentials(error.message, proxy));
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === 'string') {
    (rebuilt as NodeJS.ErrnoException).code = code;
  }
  return rebuilt;
}

/** The rejection used when an abort wins: the signal reason, else a timeout. */
function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason as unknown;
  if (reason instanceof Error) return reason;
  // controller.abort() with no argument rejects with a DOMException AbortError,
  // which is not an Error instance in Node but carries the standard name.
  if (
    reason !== null &&
    typeof reason === 'object' &&
    (reason as { name?: unknown }).name === 'AbortError'
  ) {
    return reason as Error;
  }
  return new Error('Job timed out');
}

@Injectable()
export class SongFilesService implements OnModuleInit {
  private readonly uploadsDir = path.join(process.cwd(), 'uploads');
  private ytDlpWrap: any;

  constructor(
    private readonly r2Service: R2Service,
    private readonly configService: ConfigService,
  ) {
    fs.ensureDirSync(this.uploadsDir);
  }

  private getFfmpegPath(): string {
    return this.configService.get<string>('TERMUX_PREFIX')
      ? 'ffmpeg'
      : (ffmpegStatic as string);
  }

  private isTermux(): boolean {
    return !!this.configService.get<string>('TERMUX_PREFIX');
  }

  private buildYtDlpArgs(
    url: string,
    tempFilePath: string,
    stagedCookiesPath?: string,
  ): string[] {
    const proxy = this.configService.get<string>('YTDLP_PROXY');
    return [
      url,
      '-f',
      'ba/b',
      '-x',
      '--audio-format',
      'aac',
      '--audio-quality',
      '128K',
      // On Termux, let yt-dlp find ffmpeg on PATH. Elsewhere, use ffmpeg-static.
      ...(this.isTermux()
        ? []
        : ['--ffmpeg-location', this.getFfmpegPath()]),
      '--no-check-certificate',
      '-4',
      '--cache-dir',
      os.tmpdir(),
      '--js-runtimes',
      'node',
      '--remote-components',
      'ejs:github',
      // Only the staged copy is ever passed, never the raw source file.
      ...(stagedCookiesPath ? ['--cookies', stagedCookiesPath] : []),
      ...(proxy ? ['--proxy', proxy] : []),
      '-o',
      tempFilePath,
    ];
  }

  /**
   * Copy the cookies file into the download's temp folder and return the copy.
   * The copy is mode 0o600 so yt-dlp can write cookies back even when the
   * source (e.g. a Render secret file) is read-only; it is removed with the
   * folder. copyFile follows symlinks, so a symlinked source becomes a real
   * file the service owns instead of a link back to the source. A missing or
   * unreadable file never fails the download: staging returns undefined (no
   * --cookies) and warns, without logging contents. Only an unset path with a
   * missing default stays silent, as before.
   */
  private async stageCookiesCopy(
    jobDir: string,
  ): Promise<string | undefined> {
    const configured = this.configService.get<string>('YTDLP_COOKIES_PATH');
    const explicit = configured !== undefined && configured !== '';
    const source = configured ?? getDefaultYtDlpCookiesPath();
    const staged = path.join(jobDir, STAGED_COOKIES_FILENAME);
    try {
      await fs.copyFile(source, staged);
    } catch (err: any) {
      if (!explicit && (err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return undefined;
      }
      console.warn(
        `yt-dlp cookies unavailable (${source}):`,
        err?.message ?? err,
      );
      return undefined;
    }
    try {
      await fs.chmod(staged, 0o600);
    } catch (err: any) {
      console.warn(
        `yt-dlp cookies copy is not writable (${staged}):`,
        err?.message ?? err,
      );
      return undefined;
    }
    return staged;
  }

  async onModuleInit() {
    // Before accepting jobs: drop temp folders left behind by crashed jobs.
    await cleanupStaleDownloadDirs();

    const isWindows = os.platform() === 'win32';

    // 1️⃣ Check if yt-dlp is already in the system path (e.g. Docker)
    let binaryPath = '';
    try {
      const { execSync } = require('child_process');
      const cmd = isWindows ? 'where yt-dlp' : 'which yt-dlp';
      binaryPath = execSync(cmd).toString().trim();
      console.log(`Using system yt-dlp found at: ${binaryPath}`);
    } catch (err) {
      // Not in path, fallback to local binary
      const binaryName = isWindows ? 'yt-dlp.exe' : 'yt-dlp';
      binaryPath = path.join(process.cwd(), binaryName);
    }

    if (!fs.existsSync(binaryPath)) {
      console.log('Downloading yt-dlp binary...');
      try {
        await YTDlpWrap.downloadFromGithub(binaryPath);
        if (!isWindows) {
          fs.chmodSync(binaryPath, '755');
        }
        console.log('yt-dlp downloaded successfully.');
      } catch (err) {
        // A failed boot download must not stop the API from starting:
        // downloads fail with a safe message until yt-dlp is available.
        console.warn(
          'yt-dlp is not available; downloads will fail until it is installed:',
          err instanceof Error ? err.message : err,
        );
        return;
      }
    }

    this.ytDlpWrap = new YTDlpWrap(binaryPath);
  }

  /**
   * Delete one stored audio object by r2_key in either storage mode.
   * Idempotent: an already-missing object is success, like R2 deletes.
   */
  async deleteAudio(r2Key: string): Promise<void> {
    // Metadata-only rows (playlist save-copy) have no stored file; their
    // deterministic placeholder key is a no-op in both storage modes.
    if (r2Key.startsWith('pending/')) {
      return;
    }
    if (this.configService.get<string>('STORAGE_MODE') === 'local') {
      const youtubeId = parseLocalR2Key(r2Key);
      if (!youtubeId) {
        throw new Error(`Invalid r2 key: ${r2Key}`);
      }
      const handle = openValidatedMusicDir();
      try {
        try {
          unlinkInMusicDir(handle, `${youtubeId}.m4a`);
        } catch (err: any) {
          if (err?.code === 'ENOENT') return;
          throw err;
        }
      } finally {
        closeValidatedMusicDir(handle);
      }
      return;
    }
    await this.r2Service.deleteFile(r2Key);
  }

  async downloadAudio(
    videoId: string,
    options?: { signal?: AbortSignal; expectedDuration?: number },
  ) {
    const signal = options?.signal;
    const expectedDuration = options?.expectedDuration;
    signal?.throwIfAborted();

    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const localMode =
      this.configService.get<string>('STORAGE_MODE') === 'local';

    // Fail fast before downloading: the ID becomes a filename in ~/songs.
    if (localMode && !isValidYoutubeId(videoId)) {
      throw new HttpException(
        'Failed to process audio: invalid video id.',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    // const filename = `${videoId}-${Date.now()}.m4a`
    const filename = `${videoId}.m4a`;

    // Every download gets its own folder: all yt-dlp and FFmpeg output
    // (partials, originals, converted audio) lands here and is removed below.
    const jobDir = await this.createJobDir(videoId);
    // Use a temporary file for more reliable extraction (ffmpeg often needs a seekable output for headers)
    const tempFilePath = path.join(jobDir, 'audio');
    const finalPath = `${tempFilePath}.m4a`;

    const stagedCookiesPath = await this.stageCookiesCopy(jobDir);
    const ytDlpArgs = this.buildYtDlpArgs(url, tempFilePath, stagedCookiesPath);






    console.log(`Starting download for ${videoId} to ${finalPath}...`);

    const faststartPath = `${tempFilePath}-faststart.m4a`;

    try {
      // Execute download and extraction to the temporary file
      await this.execYtDlp(ytDlpArgs, signal);

      if (!fs.existsSync(finalPath)) {
        throw new Error('Extraction finished but output file was not found.');
      }

      const duration = await this.extractDurationInSeconds(finalPath, signal);

      // 🛡️ Layer 4: Post-download Safety Net
      if (duration > MAX_SONG_DURATION_SECONDS) {
        console.warn(
          `[Layer 4] Audio too long for ${videoId}: ${duration}s. Rejecting...`,
        );
        throw new Error(
          `The processed audio duration (${duration}s) exceeds the maximum allowed limit of ${MAX_SONG_DURATION_SECONDS}s.`,
        );
      } else if (duration < MIN_SONG_DURATION_SECONDS) {
        console.warn(
          `[Layer 4] Audio too short for ${videoId}: ${duration}s. Rejecting...`,
        );
        throw new Error(
          `The processed audio duration (${duration}s) is less than the minimum allowed limit of ${MIN_SONG_DURATION_SECONDS}s.`,
        );
      }

      // 🛡️ Layer 5: the downloaded audio must match the expected song length.
      // Throws before faststart/upload, so a mismatch stores no file.
      if (
        typeof expectedDuration === 'number' &&
        Number.isFinite(expectedDuration) &&
        expectedDuration > 0 &&
        Math.abs(duration - expectedDuration) >
          Math.max(15, expectedDuration * 0.08)
      ) {
        console.warn(
          `[Layer 5] Audio duration mismatch for ${videoId}: got ${duration}s, expected ${expectedDuration}s. Rejecting...`,
        );
        throw new Error(
          `The processed audio duration (${duration}s) does not match the expected song duration (${expectedDuration}s).`,
        );
      }

      // ✅ ADD THIS — move moov atom to front for instant seek
      await this.applyFaststart(finalPath, faststartPath, signal);

      // Never store anything for an aborted job: temp cleanup below still runs.
      signal?.throwIfAborted();

      if (localMode) {
        return await this.saveToLocalMusicFolder(
          videoId,
          finalPath,
          faststartPath,
          duration,
          signal,
        );
      }


      console.log(`Extraction complete. Uploading ${finalPath} to R2...`);

      // Read the file into a buffer to avoid Stream/Multipart Cloudflare 502 bugs
      // const fileBuffer = fs.readFileSync(finalPath);
      const fileBuffer = fs.readFileSync(faststartPath); // ← read faststart file
      const key = await this.r2Service.uploadFileBuffer(fileBuffer, filename, {
        abortSignal: signal,
      });

      return {
        success: true,
        r2Key: key,
        duration,
      };
    } catch (err: any) {
      console.error('❌ Audio Download/Upload failed:', err.message);

      throw new HttpException(
        `Failed to process audio: ${err.message}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    } finally {
      // Runs only after the awaited processes above have stopped. A failed
      // cleanup must never replace the job result. Stored files (R2 object or
      // ~/songs file) are never deleted here, so a retry can find them.
      await fs
        .remove(jobDir)
        .catch((err) => console.warn('Failed to cleanup temp dir:', err));
    }
  }

  private async createJobDir(videoId: string): Promise<string> {
    const parent = await ensureDownloadTempParent();
    const safeId =
      videoId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'job';
    return fs.mkdtemp(path.join(parent, `job-${safeId}-`));
  }

  /**
   * Run yt-dlp detached (its own process group on POSIX) with our own abort
   * handling. yt-dlp-wrap is only used to fetch the binary and resolve its
   * path: its exec helpers are not used because execFile does not forward
   * `detached` to spawn, and its abortSignal only kills direct children
   * without waiting. An abort SIGKILLs the whole group (yt-dlp plus its
   * FFmpeg children), then this still awaits the process close so the caller
   * resumes only after everything stopped. stdout is ignored so the download
   * can never block on a full pipe; only a tail of stderr is kept, and it is
   * included in the failure message for the service log. Proxy credentials are
   * redacted from the tail before it reaches any log or error.
   */
  private async execYtDlp(
    args: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (!this.ytDlpWrap) {
      throw new Error(
        'yt-dlp binary is not available. Install yt-dlp and restart the API.',
      );
    }
    const child = spawn(this.ytDlpWrap.getBinaryPath(), args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const proxy = this.configService.get<string>('YTDLP_PROXY');
    // Rolling buffer keeps the visible tail plus headroom for one whole
    // proxy URL, so redaction at close still sees complete credentials
    // even when the visible cut would land inside the userinfo. Memory
    // stays bounded by the tail plus the configured proxy length.
    const bufferLimit = MAX_YTDLP_STDERR_TAIL + (proxy?.length ?? 0);
    let stderrTail = '';
    child.stderr?.on('data', (chunk) => {
      stderrTail = `${stderrTail}${chunk.toString()}`.slice(-bufferLimit);
    });
    child.stderr?.on('error', () => {});
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => killProcessTree(child);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (error) => {
        settle(() =>
          signal?.aborted
            ? reject(abortError(signal))
            : reject(
                toRedactedSpawnError(
                  error,
                  this.configService.get<string>('YTDLP_PROXY'),
                ),
              ),
        );
      });
      child.on('close', (code, closeSignal) => {
        settle(() => {
          // An abort wins over any exit error; otherwise report the
          // real failure.
          if (signal?.aborted) {
            reject(abortError(signal));
            return;
          }
          if (code === 0) {
            resolve();
            return;
          }
          const outcome =
            code === null ? `signal ${closeSignal}` : `code ${code}`;
          // Redact the whole rolling buffer first, then slice so the
          // visible tail stays within MAX_YTDLP_STDERR_TAIL.
          const tail = redactProxyCredentials(stderrTail, proxy)
            .trim()
            .slice(-MAX_YTDLP_STDERR_TAIL);
          reject(
            new Error(
              tail
                ? `${YTDLP_FAILURE_MARKER} (${outcome}):\n${tail}`
                : `${YTDLP_FAILURE_MARKER} (${outcome})`,
            ),
          );
        });
      });
    });
  }

  /**
   * Persist a finished (duration-checked, faststart-processed) file to
   * ~/songs: exclusively create a temporary file in the validated music
   * folder, then atomically rename it to the final name. The music folder
   * itself is validated (never a followed symlink) and re-checked across
   * both steps, so neither step can write outside it. The song is marked
   * ready (r2Key returned) only after the rename. Temporary files are
   * cleaned up on failure; an existing final file is left untouched unless
   * the rename replaces it. Makes no R2 calls.
   */
  private async saveToLocalMusicFolder(
    videoId: string,
    finalPath: string,
    faststartPath: string,
    duration: number,
    signal?: AbortSignal,
  ) {
    // Never store anything for an aborted job.
    signal?.throwIfAborted();
    ensureLocalMusicDir();
    const handle = openValidatedMusicDir();
    try {
      const finalLocalPath = getLocalSongPath(videoId);
      const r2Key = buildLocalR2Key(videoId);
      if (!finalLocalPath || !r2Key) {
        throw new Error(`Invalid video id: ${videoId}`);
      }

      console.log(
        `Extraction complete. Saving ${faststartPath} to ${finalLocalPath}...`,
      );

      const tmpName = `.${videoId}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      const finalName = `${videoId}.m4a`;
      try {
        copyFileIntoMusicDir(handle, faststartPath, tmpName);
        renameInMusicDir(handle, tmpName, finalName);
      } catch (err) {
        try {
          unlinkInMusicDir(handle, tmpName);
        } catch {
          // Best effort: report the save failure, not the cleanup.
        }
        throw err;
      }

      return {
        success: true,
        r2Key,
        duration,
      };
    } finally {
      closeValidatedMusicDir(handle);
      await fs
        .remove(finalPath)
        .catch((err) => console.warn('Failed to cleanup temp file:', err));
      await fs
        .remove(faststartPath)
        .catch((err) => console.warn('Failed to cleanup faststart file:', err));
    }
  }

  private async extractDurationInSeconds(
    filePath: string,
    signal?: AbortSignal,
  ): Promise<number> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const ffmpegProcess = spawn(this.getFfmpegPath(), ['-i', filePath]);
      let stderr = '';
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        try {
          ffmpegProcess.kill('SIGKILL');
        } catch {
          // Already exited; the close handler below still runs.
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      ffmpegProcess.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      ffmpegProcess.on('error', (error) => {
        settle(() =>
          signal?.aborted ? reject(abortError(signal)) : reject(error),
        );
      });

      ffmpegProcess.on('close', () => {
        settle(() => {
          // An abort wins even if ffmpeg already printed a duration.
          if (signal?.aborted) {
            reject(abortError(signal));
            return;
          }
          const match = stderr.match(
            /Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/,
          );

          if (!match) {
            reject(new Error('Failed to extract duration from processed audio.'));
            return;
          }

          const hours = Number(match[1]);
          const minutes = Number(match[2]);
          const seconds = Number(match[3]);

          resolve(Math.round(hours * 3600 + minutes * 60 + seconds));
        });
      });
    });
  }

  // ✅ ADD THIS METHOD
  private async applyFaststart(
    inputPath: string,
    outputPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const ffmpegProcess = spawn(this.getFfmpegPath(), [
        '-i', inputPath,
        '-c', 'copy',           // no re-encoding
        '-movflags', '+faststart', // move moov atom to front
        '-y',                   // overwrite if exists
        outputPath,
      ]);

      let stderr = '';
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        try {
          ffmpegProcess.kill('SIGKILL');
        } catch {
          // Already exited; the close handler below still runs.
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      ffmpegProcess.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      ffmpegProcess.on('error', (error) => {
        settle(() =>
          signal?.aborted ? reject(abortError(signal)) : reject(error),
        );
      });
      ffmpegProcess.on('close', (code) => {
        settle(() => {
          // An abort wins even if ffmpeg already exited 0.
          if (signal?.aborted) {
            reject(abortError(signal));
            return;
          }
          if (code === 0) {
            console.log(`[faststart] moov atom moved to front for ${outputPath}`);
            resolve();
          } else {
            reject(new Error(`ffmpeg faststart failed with code ${code}: ${stderr}`));
          }
        });
      });
    });
  }

}
