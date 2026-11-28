import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  Post,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { neon } from '@neondatabase/serverless';
import { execFile } from 'child_process';
import type { Response } from 'express';
import { promisify } from 'util';
import { resolve } from 'path';
import {
  getRuntimeConfigEnvironment,
  getEnvLockedKeys,
  reloadRuntimeConfig,
  RUNTIME_CONFIG_KEYS,
  saveRuntimeConfig,
  SETUP_CONFIG_KEYS,
  verifySetupToken,
} from '../../infrastructure/config/runtime-config';
import {
  getStorageMode,
  isKeyConfigured,
  isSetupRequired,
  STORAGE_MODES,
} from '../../infrastructure/config/setup-requirements';
import {
  assertConfigPatchObject,
  assertNoUnknownKeys,
  assertValidStorageModeValue,
  findEnvLockedKey,
  prepareLocalStoragePatch,
  resolveEffectiveStorageMode,
  scheduleRestartOnFinish,
  toStringPatch,
} from '../../infrastructure/config/config-save';

const execFileAsync = promisify(execFile);
const DATABASE_TIMEOUT_MS = 5000;

@Controller('setup')
export class SetupController {
  @Get('status')
  getStatus(@Headers('x-setup-token') token?: string) {
    this.authorize(token);
    const config = reloadRuntimeConfig();
    const configured: Record<string, boolean> = {};

    for (const key of RUNTIME_CONFIG_KEYS) {
      configured[key] = isKeyConfigured(config, key);
    }

    return {
      setupRequired: isSetupRequired(config),
      configured,
      envLocked: getEnvLockedKeys(),
      // Storage modes this backend supports. Older backends omit this field,
      // so the app must treat a missing field as "r2 only".
      storageModes: [...STORAGE_MODES],
    };
  }

  @Post('config')
  async saveConfig(
    @Headers('x-setup-token') token: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    this.authorize(token);

    const patch = assertConfigPatchObject(body);
    const keys = Object.keys(patch);
    if (keys.length === 0) {
      throw new BadRequestException(
        'At least one configuration key is required.',
      );
    }

    assertNoUnknownKeys(patch, SETUP_CONFIG_KEYS);

    const envLocked = new Set(getEnvLockedKeys());
    const lockedKey = findEnvLockedKey(keys, envLocked);
    if (lockedKey) {
      throw new BadRequestException(
        `${lockedKey} is environment-locked and cannot be changed through setup.`,
      );
    }

    const stringPatch = toStringPatch(patch);

    if (stringPatch.STORAGE_MODE !== undefined) {
      assertValidStorageModeValue(stringPatch.STORAGE_MODE);
    }

    const currentConfig = reloadRuntimeConfig();
    const effectiveMode = resolveEffectiveStorageMode(
      stringPatch.STORAGE_MODE,
      currentConfig,
    );

    const generatedKeys: string[] = [];
    if (effectiveMode === 'local') {
      generatedKeys.push(
        ...prepareLocalStoragePatch(stringPatch, currentConfig),
      );
    }

    let migration: { status: string; steps: string[] } = {
      status: 'not-requested',
      steps: [],
    };
    if (stringPatch.DATABASE_URL) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const query = neon(stringPatch.DATABASE_URL);
        await Promise.race([
          query`select 1`,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('Database validation timed out')),
              DATABASE_TIMEOUT_MS,
            );
          }),
        ]);
      } catch {
        throw new BadRequestException({
          message:
            'DATABASE_URL validation failed: could not connect and run select 1.',
          migration: { status: 'not-started', steps: [] },
        });
      } finally {
        if (timeout) clearTimeout(timeout);
      }

      const migrationSteps = ['Database connection validated'];
      try {
        await execFileAsync(
          process.execPath,
          [
            resolve(process.cwd(), 'node_modules/drizzle-kit/bin.cjs'),
            'migrate',
          ],
          {
            cwd: process.cwd(),
            env: getRuntimeConfigEnvironment({
              DATABASE_URL: stringPatch.DATABASE_URL,
            }),
            timeout: 120_000,
            maxBuffer: 1024 * 1024,
          },
        );
        migration = {
          status: 'completed',
          steps: [...migrationSteps, 'Drizzle migrations applied'],
        };
      } catch {
        throw new HttpException(
          {
            message:
              'Database connected, but migrations failed. Configuration was not saved; check the migration files and database permissions.',
            migration: {
              status: 'failed',
              steps: migrationSteps,
            },
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
    }

    saveRuntimeConfig(stringPatch);
    const updatedConfig = reloadRuntimeConfig();

    scheduleRestartOnFinish(response);

    return {
      saved: true,
      setupRequired: isSetupRequired(updatedConfig),
      migration,
      restartRequired: true,
      // Effective storage mode after this save. Names only: generated secret
      // values are never returned.
      storageMode: getStorageMode(updatedConfig) ?? 'r2',
      generatedKeys,
    };
  }

  private authorize(token: string | undefined): void {
    if (!verifySetupToken(token)) {
      throw new UnauthorizedException(
        'A valid X-Setup-Token header is required.',
      );
    }
  }
}
