import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { AdminGuard } from '../../infrastructure/common/guards/admin.guard';
import { JwtAuthGuard } from '../../infrastructure/common/guards/jwt-auth.guard';
import {
  assertConfigPatchObject,
  assertNoUnknownKeys,
  assertValidStorageModeValue,
  assertValidStreamUrl,
  findEnvLockedKey,
  prepareLocalStoragePatch,
  scheduleRestartOnFinish,
  toStringPatch,
} from '../../infrastructure/config/config-save';
import {
  getEnvLockedKeys,
  reloadRuntimeConfig,
  saveRuntimeConfig,
} from '../../infrastructure/config/runtime-config';
import {
  findMissingRequiredKeys,
  getStorageMode,
  isKeyConfigured,
  isPlaybackSecretRequired,
  isSetupRequired,
  isValueMissing,
  STORAGE_MODES,
  STORAGE_SETTINGS_KEYS,
  type StorageMode,
} from '../../infrastructure/config/setup-requirements';

const ADMIN_STORAGE_ALLOWED_KEYS = ['STORAGE_MODE', ...STORAGE_SETTINGS_KEYS];

/**
 * Lets an admin switch storage between local and r2 after setup. Full API
 * only (registered in ApiModule, not SetupModule); every route needs login
 * plus the admin role. Secret values are never returned or logged.
 */
@Controller('admin')
@UseGuards(JwtAuthGuard, AdminGuard)
export class AdminStorageController {
  @Get('storage')
  getStorage() {
    const config = reloadRuntimeConfig();
    const envLockedKeys = getEnvLockedKeys();
    const envLocked = new Set(envLockedKeys);

    const configured: Record<string, boolean> = {};
    for (const key of STORAGE_SETTINGS_KEYS) {
      configured[key] = isKeyConfigured(config, key);
    }

    return {
      mode: getStorageMode(config) ?? 'r2',
      modeLocked: envLocked.has('STORAGE_MODE'),
      storageModes: [...STORAGE_MODES],
      configured,
      envLocked: ADMIN_STORAGE_ALLOWED_KEYS.filter((key) => envLocked.has(key)),
      playbackSecretRequired: isPlaybackSecretRequired(config, envLockedKeys),
    };
  }

  @Post('storage')
  saveStorage(
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const patch = assertConfigPatchObject(body);
    const currentConfig = reloadRuntimeConfig();
    const envLockedKeys = getEnvLockedKeys();
    const envLocked = new Set(envLockedKeys);
    const modeLocked = envLocked.has('STORAGE_MODE');

    const requestedMode = this.resolveRequestedMode(
      patch,
      currentConfig,
      modeLocked,
    );

    assertNoUnknownKeys(patch, ADMIN_STORAGE_ALLOWED_KEYS);
    if (requestedMode === 'local') {
      const r2OnlyKey = Object.keys(patch).find((key) =>
        (STORAGE_SETTINGS_KEYS as readonly string[]).includes(key),
      );
      if (r2OnlyKey) {
        throw new BadRequestException(
          `${r2OnlyKey} is only allowed when STORAGE_MODE is "r2".`,
        );
      }
    }

    const lockedKey = findEnvLockedKey(Object.keys(patch), envLocked);
    if (lockedKey) {
      throw new BadRequestException(
        `${lockedKey} is environment-locked and cannot be changed.`,
      );
    }

    const stringPatch = toStringPatch(patch);
    for (const [key, value] of Object.entries(stringPatch)) {
      if (isValueMissing(value)) {
        throw new BadRequestException(`${key} must be a non-blank string.`);
      }
    }
    if (stringPatch.WORKER_STREAM_URL !== undefined) {
      assertValidStreamUrl(stringPatch.WORKER_STREAM_URL);
    }

    let generatedKeys: string[] = [];
    if (requestedMode === 'local') {
      generatedKeys = prepareLocalStoragePatch(stringPatch, currentConfig);
    } else if (
      isPlaybackSecretRequired(currentConfig, envLockedKeys) &&
      stringPatch.JWT_PLAYBACK_SECRET === undefined
    ) {
      throw new BadRequestException(
        'JWT_PLAYBACK_SECRET is required because R2 settings are not fully configured; provide the secret your Cloudflare worker uses.',
      );
    }

    // Omitted keys keep their saved values; validate the merged result.
    const resultingConfig = { ...currentConfig, ...stringPatch };
    if (isSetupRequired(resultingConfig)) {
      const missing = findMissingRequiredKeys(resultingConfig, requestedMode);
      throw new BadRequestException(
        `Saving this storage configuration would leave required setup incomplete${missing.length > 0 ? ` (missing: ${missing.join(', ')})` : ''}; nothing was saved.`,
      );
    }

    saveRuntimeConfig(stringPatch);
    const updatedConfig = reloadRuntimeConfig();

    scheduleRestartOnFinish(response);

    return {
      saved: true,
      storageMode: getStorageMode(updatedConfig) ?? 'r2',
      restartRequired: true,
      generatedKeys,
    };
  }

  /**
   * Requested storage mode. STORAGE_MODE is required unless the mode is
   * environment-locked: then an update that keeps the effective mode is
   * allowed (with STORAGE_MODE omitted or repeated), a mode change is
   * rejected, and STORAGE_MODE is never written to the file.
   */
  private resolveRequestedMode(
    patch: Record<string, unknown>,
    currentConfig: Record<string, string | undefined>,
    modeLocked: boolean,
  ): StorageMode {
    const rawMode = patch.STORAGE_MODE;
    if (rawMode === undefined) {
      if (!modeLocked) {
        throw new BadRequestException(
          'STORAGE_MODE is required and must be either "local" or "r2".',
        );
      }
      return getStorageMode(currentConfig) ?? 'r2';
    }
    if (typeof rawMode !== 'string') {
      throw new BadRequestException(
        'STORAGE_MODE must be either "local" or "r2".',
      );
    }
    assertValidStorageModeValue(rawMode);
    if (modeLocked) {
      const currentMode = getStorageMode(currentConfig) ?? 'r2';
      if (rawMode !== currentMode) {
        throw new BadRequestException(
          `Storage mode is environment-locked to "${currentMode}" and cannot be changed.`,
        );
      }
      delete patch.STORAGE_MODE;
    }
    return rawMode;
  }
}
