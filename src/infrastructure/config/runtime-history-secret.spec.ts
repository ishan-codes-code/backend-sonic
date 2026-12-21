import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  RUNTIME_CONFIG_KEYS,
  SETUP_CONFIG_KEYS,
  reloadRuntimeConfig,
} from './runtime-config';

describe('history secret generation', () => {
  let directory: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sonic-history-secret-'));
    savedEnv = {};
    for (const key of [
      'CONFIG_PATH',
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'JWT_HISTORY_SECRET',
      'YOUTUBE_API_KEY',
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.CONFIG_PATH = join(directory, 'config.json');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    reloadRuntimeConfig({ readOnly: true });
    rmSync(directory, { recursive: true, force: true });
  });

  it('generates the history secret for an existing config and keeps it after reload', () => {
    writeFileSync(
      process.env.CONFIG_PATH!,
      JSON.stringify(
        {
          DATABASE_URL: 'postgres://example/db',
          JWT_ACCESS_SECRET: 'existing-access',
          JWT_REFRESH_SECRET: 'existing-refresh',
          YOUTUBE_API_KEY: 'existing-yt-key',
        },
        null,
        2,
      ),
    );

    const first = reloadRuntimeConfig({ generateSecrets: true });
    expect(first.JWT_HISTORY_SECRET).toBeDefined();
    expect(first.JWT_HISTORY_SECRET!.length).toBeGreaterThanOrEqual(32);
    expect(first.JWT_ACCESS_SECRET).toBe('existing-access');

    const file = JSON.parse(readFileSync(process.env.CONFIG_PATH!, 'utf8'));
    expect(file.JWT_HISTORY_SECRET).toBe(first.JWT_HISTORY_SECRET);
    expect(file.JWT_ACCESS_SECRET).toBe('existing-access');

    const second = reloadRuntimeConfig();
    expect(second.JWT_HISTORY_SECRET).toBe(first.JWT_HISTORY_SECRET);
  });

  it('keeps the history secret out of setup APIs', () => {
    expect(RUNTIME_CONFIG_KEYS).not.toContain('JWT_HISTORY_SECRET');
    expect(SETUP_CONFIG_KEYS).not.toContain('JWT_HISTORY_SECRET');
  });
});
