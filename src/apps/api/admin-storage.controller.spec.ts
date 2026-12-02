import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Response } from 'express';
import { AdminStorageController } from '../../apps/api/admin-storage.controller';
import { ApiModule } from '../../apps/api/api.module';
import { SetupModule } from '../../apps/api/setup.module';
import { AdminGuard } from '../../infrastructure/common/guards/admin.guard';
import { JwtAuthGuard } from '../../infrastructure/common/guards/jwt-auth.guard';
import {
  reloadRuntimeConfig,
  saveRuntimeConfig,
} from '../../infrastructure/config/runtime-config';

// youtubei.js ships ESM only, which jest cannot load; stub it out so the
// transitively imported recommendation module can be instantiated.
jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
}));

const ENV_KEYS = [
  'CONFIG_PATH',
  'STORAGE_MODE',
  'DATABASE_URL',
  'R2_ACCOUNT_ID',
  'CLOUDFLARE_ACCOUNT_ID',
  'R2_ACCESS_KEY',
  'R2_SECRET_KEY',
  'R2_BUCKET',
  'WORKER_STREAM_URL',
  'JWT_PLAYBACK_SECRET',
  'YOUTUBE_API_KEY',
  'LASTFM_API_KEY',
  'WORKER_SECRET',
  'PORT',
];

const BASE_SEED = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  YOUTUBE_API_KEY: 'youtube-key',
  LASTFM_API_KEY: 'lastfm-key',
};

const R2_SEED = {
  R2_ACCOUNT_ID: 'r2-account',
  R2_ACCESS_KEY: 'r2-access',
  R2_SECRET_KEY: 'r2-secret-value',
  R2_BUCKET: 'r2-bucket',
  WORKER_STREAM_URL: 'https://stream.example.workers.dev',
  JWT_PLAYBACK_SECRET: 'playback-secret-value',
};

function mockResponse() {
  const once = jest.fn();
  return { response: { once } as unknown as Response, once };
}

describe('AdminStorageController', () => {
  // os.homedir() reads the real process environment, which the jest sandbox
  // cannot change via process.env, so tests point it at a temp home instead.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  const osActual = jest.requireActual('os') as typeof import('os');
  let directory: string;
  let home: string;
  let previousEnv: Record<string, string | undefined>;
  let controller: AdminStorageController;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sonic-admin-storage-'));
    home = mkdtempSync(join(tmpdir(), 'sonic-admin-home-'));
    previousEnv = {};
    for (const key of ENV_KEYS) {
      previousEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.CONFIG_PATH = join(directory, 'config.json');
    jest.spyOn(osActual, 'homedir').mockReturnValue(home);
    reloadRuntimeConfig({ readOnly: true });

    controller = new AdminStorageController();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
    reloadRuntimeConfig({ readOnly: true });
    jest.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  function configPath(): string {
    return join(directory, 'config.json');
  }

  function readSavedConfig(): Record<string, string> {
    return JSON.parse(readFileSync(configPath(), 'utf8')) as Record<
      string,
      string
    >;
  }

  function configFileExists(): boolean {
    try {
      readFileSync(configPath(), 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  describe('route wiring', () => {
    it('requires JwtAuthGuard then AdminGuard', () => {
      // Nest stores @UseGuards() entries under the "__guards__" key.
      const guards = Reflect.getMetadata(
        '__guards__',
        AdminStorageController,
      ) as unknown[];

      expect(guards).toEqual([JwtAuthGuard, AdminGuard]);
    });

    it('is registered in the full API module but not in setup-only mode', () => {
      const apiControllers = Reflect.getMetadata(
        'controllers',
        ApiModule,
      ) as unknown[];
      const setupControllers = Reflect.getMetadata(
        'controllers',
        SetupModule,
      ) as unknown[];

      expect(apiControllers).toContain(AdminStorageController);
      expect(setupControllers).not.toContain(AdminStorageController);
    });
  });

  describe('GET /admin/storage', () => {
    it('returns the full shape with defaults on an empty config', () => {
      expect(controller.getStorage()).toEqual({
        mode: 'r2',
        modeLocked: false,
        storageModes: ['local', 'r2'],
        configured: {
          R2_ACCOUNT_ID: false,
          R2_ACCESS_KEY: false,
          R2_SECRET_KEY: false,
          R2_BUCKET: false,
          WORKER_STREAM_URL: false,
          JWT_PLAYBACK_SECRET: false,
        },
        envLocked: [],
        playbackSecretRequired: true,
      });
    });

    it('reports local mode with every R2 setting configured', () => {
      saveRuntimeConfig({ ...BASE_SEED, ...R2_SEED, STORAGE_MODE: 'local' });

      expect(controller.getStorage()).toEqual({
        mode: 'local',
        modeLocked: false,
        storageModes: ['local', 'r2'],
        configured: {
          R2_ACCOUNT_ID: true,
          R2_ACCESS_KEY: true,
          R2_SECRET_KEY: true,
          R2_BUCKET: true,
          WORKER_STREAM_URL: true,
          JWT_PLAYBACK_SECRET: true,
        },
        envLocked: [],
        playbackSecretRequired: false,
      });
    });

    it('only lists STORAGE_MODE and the six storage keys as env-locked', () => {
      process.env.STORAGE_MODE = 'r2';
      process.env.R2_BUCKET = 'env-bucket';
      process.env.DATABASE_URL = 'postgresql://env/db';
      process.env.YOUTUBE_API_KEY = 'env-youtube';

      const status = controller.getStorage();

      expect(status.mode).toBe('r2');
      expect(status.modeLocked).toBe(true);
      expect(status.envLocked).toEqual(['STORAGE_MODE', 'R2_BUCKET']);
      expect(status.configured.R2_BUCKET).toBe(true);
    });

    it('keeps the CLOUDFLARE_ACCOUNT_ID fallback for the account ID', () => {
      saveRuntimeConfig({
        ...BASE_SEED,
        CLOUDFLARE_ACCOUNT_ID: 'legacy-account',
        R2_ACCESS_KEY: 'r2-access',
        R2_SECRET_KEY: 'r2-secret',
        R2_BUCKET: 'r2-bucket',
        WORKER_STREAM_URL: 'https://stream.example.workers.dev',
      });

      const status = controller.getStorage();

      expect(status.configured.R2_ACCOUNT_ID).toBe(true);
      expect(status.playbackSecretRequired).toBe(false);
    });

    it('requires the playback secret unless it is environment-locked', () => {
      saveRuntimeConfig({ ...BASE_SEED, STORAGE_MODE: 'local' });
      expect(controller.getStorage().playbackSecretRequired).toBe(true);

      process.env.JWT_PLAYBACK_SECRET = 'env-playback-secret';
      const status = controller.getStorage();
      expect(status.configured.JWT_PLAYBACK_SECRET).toBe(true);
      expect(status.playbackSecretRequired).toBe(false);
    });

    it('never returns secret values', () => {
      saveRuntimeConfig({ ...BASE_SEED, ...R2_SEED, STORAGE_MODE: 'r2' });

      const status = controller.getStorage();
      const serialized = JSON.stringify(status);

      expect(serialized).not.toContain(R2_SEED.R2_ACCESS_KEY);
      expect(serialized).not.toContain(R2_SEED.R2_SECRET_KEY);
      expect(serialized).not.toContain(R2_SEED.JWT_PLAYBACK_SECRET);
      for (const value of Object.values(status.configured)) {
        expect(typeof value).toBe('boolean');
      }
    });
  });

  describe('POST /admin/storage validation', () => {
    it.each([[null], [undefined], ['nope'], [['STORAGE_MODE']], [42]])(
      'rejects a non-object body (%p) with nothing saved',
      (body) => {
        expect(() =>
          controller.saveStorage(body, mockResponse().response),
        ).toThrow(expect.objectContaining({ status: 400 }));
        expect(configFileExists()).toBe(false);
      },
    );

    it('rejects a missing or invalid STORAGE_MODE with nothing saved', () => {
      for (const body of [
        { R2_BUCKET: 'b' },
        { STORAGE_MODE: 's3', R2_BUCKET: 'b' },
        { STORAGE_MODE: '', R2_BUCKET: 'b' },
        { STORAGE_MODE: 42 },
      ]) {
        expect(() =>
          controller.saveStorage(body, mockResponse().response),
        ).toThrow(expect.objectContaining({ status: 400 }));
      }
      expect(configFileExists()).toBe(false);
    });

    it('rejects disallowed keys including DATABASE_URL with nothing saved', () => {
      saveRuntimeConfig({ ...BASE_SEED, ...R2_SEED, STORAGE_MODE: 'local' });
      const before = readFileSync(configPath(), 'utf8');

      for (const body of [
        { STORAGE_MODE: 'r2', DATABASE_URL: 'postgresql://x/y' },
        { STORAGE_MODE: 'r2', YOUTUBE_API_KEY: 'other' },
        { STORAGE_MODE: 'r2', NOPE: 'x' },
      ]) {
        expect(() =>
          controller.saveStorage(body, mockResponse().response),
        ).toThrow(expect.objectContaining({ status: 400 }));
      }
      expect(readFileSync(configPath(), 'utf8')).toBe(before);
    });

    it('rejects storage keys for local mode with nothing saved', () => {
      for (const body of [
        { STORAGE_MODE: 'local', R2_BUCKET: 'b' },
        { STORAGE_MODE: 'local', JWT_PLAYBACK_SECRET: 's' },
      ]) {
        expect(() =>
          controller.saveStorage(body, mockResponse().response),
        ).toThrow(expect.objectContaining({ status: 400 }));
      }
      expect(configFileExists()).toBe(false);
    });

    it('rejects environment-locked keys with nothing saved', () => {
      process.env.R2_BUCKET = 'env-bucket';
      saveRuntimeConfig({ ...BASE_SEED, ...R2_SEED, STORAGE_MODE: 'local' });
      const before = readFileSync(configPath(), 'utf8');

      expect(() =>
        controller.saveStorage(
          { STORAGE_MODE: 'r2', R2_BUCKET: 'other-bucket' },
          mockResponse().response,
        ),
      ).toThrow(/environment-locked/);
      expect(readFileSync(configPath(), 'utf8')).toBe(before);
    });

    it('rejects non-string, blank, oversized, and null-byte values', () => {
      const bodies = [
        { STORAGE_MODE: 'r2', R2_BUCKET: 42 },
        { STORAGE_MODE: 'r2', R2_BUCKET: '   ' },
        { STORAGE_MODE: 'r2', R2_BUCKET: 'x'.repeat(16_385) },
        { STORAGE_MODE: 'r2', R2_BUCKET: 'a\0b' },
      ];
      for (const body of bodies) {
        expect(() =>
          controller.saveStorage(body, mockResponse().response),
        ).toThrow(expect.objectContaining({ status: 400 }));
      }
      expect(configFileExists()).toBe(false);
    });

    it('rejects a non-http(s) WORKER_STREAM_URL with nothing saved', () => {
      for (const url of ['not-a-url', 'ftp://files.example/x', '']) {
        expect(() =>
          controller.saveStorage(
            { STORAGE_MODE: 'r2', WORKER_STREAM_URL: url },
            mockResponse().response,
          ),
        ).toThrow(expect.objectContaining({ status: 400 }));
      }
      expect(configFileExists()).toBe(false);
    });

    it('rejects a mode change while the mode is locked', () => {
      process.env.STORAGE_MODE = 'r2';
      saveRuntimeConfig({ ...BASE_SEED, ...R2_SEED });

      expect(() =>
        controller.saveStorage(
          { STORAGE_MODE: 'local' },
          mockResponse().response,
        ),
      ).toThrow(/environment-locked/);

      const saved = readSavedConfig();
      expect(saved.STORAGE_MODE).toBeUndefined();
    });

    it('rejects first-time r2 without a secret and saves nothing', () => {
      saveRuntimeConfig({
        ...BASE_SEED,
        STORAGE_MODE: 'local',
        JWT_PLAYBACK_SECRET: 'locally-generated-secret',
      });
      const before = readFileSync(configPath(), 'utf8');

      expect(() =>
        controller.saveStorage(
          {
            STORAGE_MODE: 'r2',
            R2_ACCOUNT_ID: 'r2-account',
            R2_ACCESS_KEY: 'r2-access',
            R2_SECRET_KEY: 'r2-secret',
            R2_BUCKET: 'r2-bucket',
            WORKER_STREAM_URL: 'https://stream.example.workers.dev',
          },
          mockResponse().response,
        ),
      ).toThrow(/JWT_PLAYBACK_SECRET is required/);
      expect(readFileSync(configPath(), 'utf8')).toBe(before);
    });

    it('rejects incomplete r2 even with a secret and saves nothing', () => {
      saveRuntimeConfig({ ...BASE_SEED, STORAGE_MODE: 'local' });
      const before = readFileSync(configPath(), 'utf8');

      expect(() =>
        controller.saveStorage(
          {
            STORAGE_MODE: 'r2',
            R2_BUCKET: 'only-a-bucket',
            JWT_PLAYBACK_SECRET: 'worker-secret',
          },
          mockResponse().response,
        ),
      ).toThrow(expect.objectContaining({ status: 400 }));
      expect(readFileSync(configPath(), 'utf8')).toBe(before);
    });

    it('fails a local save clearly when ~/songs cannot be used', () => {
      saveRuntimeConfig({ ...BASE_SEED, ...R2_SEED, STORAGE_MODE: 'r2' });
      const before = readFileSync(configPath(), 'utf8');
      writeFileSync(join(home, 'songs'), 'blocking file');

      expect(() =>
        controller.saveStorage(
          { STORAGE_MODE: 'local' },
          mockResponse().response,
        ),
      ).toThrow(expect.objectContaining({ status: 400 }));
      expect(readFileSync(configPath(), 'utf8')).toBe(before);
    });
  });

  describe('POST /admin/storage success', () => {
    it('switches local to r2 with saved settings', () => {
      saveRuntimeConfig({ ...BASE_SEED, ...R2_SEED, STORAGE_MODE: 'local' });
      const { response: res, once } = mockResponse();

      const response = controller.saveStorage({ STORAGE_MODE: 'r2' }, res);

      expect(response).toEqual({
        saved: true,
        storageMode: 'r2',
        restartRequired: true,
        generatedKeys: [],
      });
      expect(readSavedConfig().STORAGE_MODE).toBe('r2');
      expect(once).toHaveBeenCalledWith('finish', expect.any(Function));
    });

    it('switches r2 to local and keeps the saved secret', () => {
      saveRuntimeConfig({ ...BASE_SEED, ...R2_SEED, STORAGE_MODE: 'r2' });
      const { response: res, once } = mockResponse();

      const response = controller.saveStorage({ STORAGE_MODE: 'local' }, res);

      expect(response).toEqual({
        saved: true,
        storageMode: 'local',
        restartRequired: true,
        generatedKeys: [],
      });
      const saved = readSavedConfig();
      expect(saved.STORAGE_MODE).toBe('local');
      expect(saved.JWT_PLAYBACK_SECRET).toBe(R2_SEED.JWT_PLAYBACK_SECRET);
      expect(once).toHaveBeenCalledWith('finish', expect.any(Function));
    });

    it('accepts first-time r2 with an explicit secret', () => {
      saveRuntimeConfig({
        ...BASE_SEED,
        STORAGE_MODE: 'local',
        JWT_PLAYBACK_SECRET: 'locally-generated-secret',
      });
      const { response: res, once } = mockResponse();

      const response = controller.saveStorage(
        {
          STORAGE_MODE: 'r2',
          R2_ACCOUNT_ID: 'r2-account',
          R2_ACCESS_KEY: 'r2-access',
          R2_SECRET_KEY: 'r2-secret',
          R2_BUCKET: 'r2-bucket',
          WORKER_STREAM_URL: 'https://stream.example.workers.dev',
          JWT_PLAYBACK_SECRET: 'worker-secret',
        },
        res,
      );

      expect(response.saved).toBe(true);
      expect(response.storageMode).toBe('r2');
      expect(readSavedConfig().JWT_PLAYBACK_SECRET).toBe('worker-secret');
      expect(JSON.stringify(response)).not.toContain('worker-secret');
      expect(JSON.stringify(response)).not.toContain('r2-secret');
      expect(once).toHaveBeenCalledWith('finish', expect.any(Function));
    });

    it('generates the playback secret for local mode when missing', () => {
      saveRuntimeConfig({ ...BASE_SEED });

      const response = controller.saveStorage(
        { STORAGE_MODE: 'local' },
        mockResponse().response,
      );

      expect(response.saved).toBe(true);
      expect(response.storageMode).toBe('local');
      expect(response.generatedKeys).toEqual(['JWT_PLAYBACK_SECRET']);
      expect(readSavedConfig().JWT_PLAYBACK_SECRET).toMatch(/^[0-9a-f]{96}$/);
    });

    it('updates r2 settings while locked without writing STORAGE_MODE', () => {
      process.env.STORAGE_MODE = 'r2';
      saveRuntimeConfig({ ...BASE_SEED, ...R2_SEED });

      const repeated = controller.saveStorage(
        { STORAGE_MODE: 'r2', R2_BUCKET: 'new-bucket' },
        mockResponse().response,
      );
      expect(repeated.saved).toBe(true);

      const omitted = controller.saveStorage(
        { R2_BUCKET: 'newer-bucket' },
        mockResponse().response,
      );
      expect(omitted.saved).toBe(true);

      const saved = readSavedConfig();
      expect(saved.R2_BUCKET).toBe('newer-bucket');
      expect(saved).not.toHaveProperty('STORAGE_MODE');
    });

    it('honors the CLOUDFLARE_ACCOUNT_ID fallback when saving r2', () => {
      saveRuntimeConfig({
        ...BASE_SEED,
        CLOUDFLARE_ACCOUNT_ID: 'legacy-account',
        R2_ACCESS_KEY: 'r2-access',
        R2_SECRET_KEY: 'r2-secret',
        R2_BUCKET: 'r2-bucket',
        WORKER_STREAM_URL: 'https://stream.example.workers.dev',
        JWT_PLAYBACK_SECRET: 'worker-secret',
        STORAGE_MODE: 'local',
      });

      const response = controller.saveStorage(
        { STORAGE_MODE: 'r2' },
        mockResponse().response,
      );

      expect(response.saved).toBe(true);
      expect(response.storageMode).toBe('r2');
    });
  });
});
