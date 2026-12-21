import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import type { Response } from 'express';
import { verifyLocalMusicDir } from '../storage/local-storage';
import {
  isValueMissing,
  type SetupConfigValues,
  type StorageMode,
} from './setup-requirements';

/**
 * Validation and save helpers shared by POST /setup/config and
 * POST /admin/storage. Responses and error shapes stay identical for setup;
 * the admin storage endpoint reuses the same checks with its own allowed keys.
 */

export const MAX_CONFIG_VALUE_LENGTH = 16_384;

/** A config patch body must be a plain JSON object. */
export function assertConfigPatchObject(
  body: unknown,
): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('Configuration body must be an object.');
  }
  return body as Record<string, unknown>;
}

/** Every patch key must be explicitly allowed. */
export function assertNoUnknownKeys(
  patch: Record<string, unknown>,
  allowedKeys: readonly string[],
): string[] {
  const allowed = new Set(allowedKeys);
  const keys = Object.keys(patch);
  const unknownKey = keys.find((key) => !allowed.has(key));
  if (unknownKey) {
    throw new BadRequestException(
      `Configuration key is not allowed: ${unknownKey}`,
    );
  }
  return keys;
}

/** First patch key that is set in the environment (and wins over the file). */
export function findEnvLockedKey(
  keys: readonly string[],
  envLocked: ReadonlySet<string>,
): string | undefined {
  return keys.find((key) => envLocked.has(key));
}

/** Every patch value must be a bounded string without null bytes. */
export function toStringPatch(
  patch: Record<string, unknown>,
): Record<string, string> {
  const stringPatch: Record<string, string> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (
      typeof value !== 'string' ||
      value.length > MAX_CONFIG_VALUE_LENGTH ||
      value.includes('\0')
    ) {
      throw new BadRequestException(
        `${key} must be a string of at most 16384 characters.`,
      );
    }
    stringPatch[key] = value;
  }
  return stringPatch;
}

export function assertValidStorageModeValue(
  value: string,
): asserts value is StorageMode {
  if (value !== 'local' && value !== 'r2') {
    throw new BadRequestException(
      'STORAGE_MODE must be either "local" or "r2".',
    );
  }
}

/**
 * Effective mode after a save. Environment wins over the file, and
 * environment-locked keys were already rejected above, so the patch (when
 * present) overrides only the stored file value. Missing means "r2".
 */
export function resolveEffectiveStorageMode(
  patchMode: string | undefined,
  currentConfig: SetupConfigValues,
): string {
  const raw = patchMode ?? currentConfig.STORAGE_MODE;
  return isValueMissing(raw) ? 'r2' : (raw as string);
}

/**
 * Local-mode handling shared by setup and admin storage: verify the music
 * folder, then ensure a playback secret without ever replacing an existing
 * one (generating and persisting it when missing everywhere). Mutates the
 * patch and returns the names of generated keys (never their values).
 */
export function prepareLocalStoragePatch(
  stringPatch: Record<string, string>,
  currentConfig: SetupConfigValues,
): string[] {
  const generatedKeys: string[] = [];

  try {
    verifyLocalMusicDir();
  } catch (error) {
    throw new BadRequestException(
      error instanceof Error
        ? error.message
        : 'Local storage setup failed: the music folder check failed.',
    );
  }

  if (
    stringPatch.JWT_PLAYBACK_SECRET !== undefined &&
    isValueMissing(stringPatch.JWT_PLAYBACK_SECRET)
  ) {
    throw new BadRequestException(
      'JWT_PLAYBACK_SECRET must be a non-blank string or omitted in local mode; omit it to have the API generate one.',
    );
  }

  // An environment value always wins, so a blank one cannot be repaired
  // here and must be fixed where the environment is defined.
  if (
    process.env.JWT_PLAYBACK_SECRET !== undefined &&
    isValueMissing(process.env.JWT_PLAYBACK_SECRET)
  ) {
    throw new BadRequestException(
      'JWT_PLAYBACK_SECRET is set but blank in the environment; unset it or set a non-blank value for local mode.',
    );
  }
  const hasPlaybackSecret =
    !isValueMissing(currentConfig.JWT_PLAYBACK_SECRET) ||
    !isValueMissing(stringPatch.JWT_PLAYBACK_SECRET);
  if (!hasPlaybackSecret) {
    stringPatch.JWT_PLAYBACK_SECRET = randomBytes(48).toString('hex');
    generatedKeys.push('JWT_PLAYBACK_SECRET');
  }

  return generatedKeys;
}

/** WORKER_STREAM_URL must be a valid http(s) URL. */
export function assertValidStreamUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new BadRequestException(
      'WORKER_STREAM_URL must be a valid http(s) URL.',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestException(
      'WORKER_STREAM_URL must be a valid http(s) URL.',
    );
  }
}

/** Restart the process shortly after the response finishes sending. */
export function scheduleRestartOnFinish(response: Response): void {
  response.once('finish', () => {
    const restart = setTimeout(() => process.exit(0), 250);
    restart.unref();
  });
}
