import { HttpException, HttpStatus } from '@nestjs/common';
import {
  DOWNLOAD_FAILED_BLOCKED,
  DOWNLOAD_FAILED_GENERAL,
  DOWNLOAD_FAILED_STORAGE,
  DOWNLOAD_FAILED_TIMEOUT,
  DOWNLOAD_FAILED_TOO_LONG,
  DOWNLOAD_FAILED_TOO_SHORT,
  DOWNLOAD_FAILED_UNAVAILABLE,
  DOWNLOAD_FAILED_WRONG_AUDIO,
  DOWNLOAD_FAILURE_MESSAGES,
  JOB_TIMEOUT_MS,
  PENDING_JOB_EXPIRY_MS,
  classifyDownloadError,
  isDownloadFailureMessage,
  toSafeFailureMessage,
} from './song-job.constants';

describe('song job limits', () => {
  it('expires a pending job 30s after the 180s job limit', () => {
    expect(JOB_TIMEOUT_MS).toBe(180_000);
    expect(PENDING_JOB_EXPIRY_MS).toBe(210_000);
  });
});

describe('toSafeFailureMessage', () => {
  it.each(DOWNLOAD_FAILURE_MESSAGES)('keeps the list message %p', (message) => {
    expect(toSafeFailureMessage(message)).toBe(message);
    expect(isDownloadFailureMessage(message)).toBe(true);
  });

  it.each([
    ['raw error', 'Video unavailable: /tmp/x'],
    ['stack trace', 'Error: boom\n    at /app/song-files.service.ts:1:1'],
    ['command output', 'ffmpeg faststart failed with code 1: /tmp/audio.m4a'],
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['object', { message: 'x' }],
    ['near miss', 'Download timed out. Please try again!'],
  ])('replaces %s with the general message', (_label, value) => {
    expect(toSafeFailureMessage(value)).toBe(DOWNLOAD_FAILED_GENERAL);
    expect(isDownloadFailureMessage(value)).toBe(false);
  });
});

describe('classifyDownloadError', () => {
  it.each([
    ['abort', Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })],
    ['timeout error', Object.assign(new Error('x'), { name: 'TimeoutError' })],
    ['job timed out', new Error('Job timed out')],
    ['yt-dlp timeout', new Error('ERROR: Timed out')],
  ])('maps %s to the timeout message', (_label, error) => {
    expect(classifyDownloadError(error)).toBe(DOWNLOAD_FAILED_TIMEOUT);
  });

  it('maps duration rejections to the too long / too short messages', () => {
    expect(
      classifyDownloadError(
        new Error(
          'The processed audio duration (999s) exceeds the maximum allowed limit of 600s.',
        ),
      ),
    ).toBe(DOWNLOAD_FAILED_TOO_LONG);
    expect(
      classifyDownloadError(
        new Error(
          'The processed audio duration (5s) is less than the minimum allowed limit of 30s.',
        ),
      ),
    ).toBe(DOWNLOAD_FAILED_TOO_SHORT);
  });

  it('maps a duration mismatch to the wrong-audio message', () => {
    expect(
      classifyDownloadError(
        new Error(
          'The processed audio duration (120s) does not match the expected song duration (200s).',
        ),
      ),
    ).toBe(DOWNLOAD_FAILED_WRONG_AUDIO);
    expect(
      classifyDownloadError(
        new HttpException(
          'Failed to process audio: The processed audio duration (120s) does not match the expected song duration (200s).',
          HttpStatus.INTERNAL_SERVER_ERROR,
        ),
      ),
    ).toBe(DOWNLOAD_FAILED_WRONG_AUDIO);
  });

  it.each([
    ['r2 upload', new Error('R2 upload failed')],
    ['storage check', new Error('Storage check failed: socket hang up')],
    ['missing after upload', new Error('Storage file missing after upload for r2Key=songs/a.m4a')],
    ['local folder', new Error('Local music folder at /x is a symlink; refusing to follow it.')],
    ['disk full', Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })],
  ])('maps %s to the storage message', (_label, error) => {
    expect(classifyDownloadError(error)).toBe(DOWNLOAD_FAILED_STORAGE);
  });

  it.each([
    ['unavailable', new Error('ERROR: [youtube] abc: Video unavailable')],
    ['private', new Error('ERROR: Private video')],
    ['removed', new Error('ERROR: [youtube] abc: This video has been removed by the uploader')],
  ])('maps %s to the unavailable message', (_label, error) => {
    expect(classifyDownloadError(error)).toBe(DOWNLOAD_FAILED_UNAVAILABLE);
  });

  it.each([
    ['429', new Error('ERROR: HTTP Error 429: Too Many Requests')],
    ['sign-in wall', new Error('ERROR: Sign in to confirm you’re not a bot')],
    ['captcha', new Error('ERROR: captcha required')],
  ])('maps %s to the blocked message', (_label, error) => {
    expect(classifyDownloadError(error)).toBe(DOWNLOAD_FAILED_BLOCKED);
  });

  it('ignores commands, paths, and warnings outside ERROR: lines', () => {
    const err = new Error(
      'yt-dlp failed (code 1):\n' +
        '[download] /tmp/job-429/audio.m4a: 50%\n' +
        'WARNING: retrying after 429\n' +
        'ERROR: Something unexpected happened',
    );
    expect(classifyDownloadError(err)).toBe(DOWNLOAD_FAILED_GENERAL);
  });

  it.each([
    ['503 service unavailable', 'ERROR: HTTP Error 503: Service Unavailable'],
    ['missing format', 'ERROR: Requested format is not available'],
    ['warnings only', '[download] 50%\nWARNING: video unavailable soon'],
  ])('maps %s to the general message', (_label, message) => {
    expect(classifyDownloadError(new Error(message))).toBe(
      DOWNLOAD_FAILED_GENERAL,
    );
  });

  it('checks bot blocks before video unavailability', () => {
    const err = new Error(
      'ERROR: [youtube] abc: Video unavailable\n' +
        'ERROR: Sign in to confirm you’re not a bot',
    );
    expect(classifyDownloadError(err)).toBe(DOWNLOAD_FAILED_BLOCKED);
  });

  it('classifies a wrapped yt-dlp failure from its ERROR: lines only', () => {
    // As produced by downloadAudio wrapping an execYtDlp failure: the
    // "timed out" warning must not win over the ERROR: line.
    const err = new HttpException(
      'Failed to process audio: yt-dlp failed (code 1):\n' +
        'WARNING: connection timed out, retrying\n' +
        'ERROR: [youtube] abc: Private video',
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
    expect(classifyDownloadError(err)).toBe(DOWNLOAD_FAILED_UNAVAILABLE);
  });

  it('maps a wrapped yt-dlp failure without ERROR: lines to general', () => {
    const err = new HttpException(
      'Failed to process audio: yt-dlp failed (code 1):\n' +
        '[download] 50%\n' +
        'WARNING: connection timed out, retrying',
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
    expect(classifyDownloadError(err)).toBe(DOWNLOAD_FAILED_GENERAL);
  });

  it('maps ENOSPC in a yt-dlp ERROR: line to storage', () => {
    const err = new HttpException(
      'Failed to process audio: yt-dlp failed (code 1):\n' +
        'ERROR: [download] ENOSPC: no space left on device',
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
    expect(classifyDownloadError(err)).toBe(DOWNLOAD_FAILED_STORAGE);
  });

  it('reads the cause chain and falls back to the general message', () => {
    const wrapped = new Error('Failed to process audio: boom', {
      cause: new Error('ERROR: [youtube] abc: Video unavailable'),
    });
    expect(classifyDownloadError(wrapped)).toBe(DOWNLOAD_FAILED_UNAVAILABLE);

    expect(classifyDownloadError(new Error('something weird'))).toBe(
      DOWNLOAD_FAILED_GENERAL,
    );
    expect(classifyDownloadError(null)).toBe(DOWNLOAD_FAILED_GENERAL);
    expect(classifyDownloadError('plain string')).toBe(
      DOWNLOAD_FAILED_GENERAL,
    );
  });
});
