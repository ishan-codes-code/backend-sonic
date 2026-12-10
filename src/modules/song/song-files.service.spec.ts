import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { ConfigService } from '@nestjs/config';
import { R2Service } from '../../infrastructure/r2/r2.service';
import {
  SongFilesService,
  cleanupStaleDownloadDirs,
  ensureDownloadTempParent,
  getDownloadTempParent,
  killProcessTree,
} from './song-files.service';

const ffmpegStatic = require('ffmpeg-static');

function createService(config: Record<string, string | undefined>) {
  const configService = {
    get: (key: string) => config[key],
  } as unknown as ConfigService;
  const r2Service = {} as R2Service;
  return new SongFilesService(r2Service, configService);
}

function buildArgs(
  service: SongFilesService,
  overrides?: { url?: string; tempFilePath?: string },
): string[] {
  const url = overrides?.url ?? 'https://www.youtube.com/watch?v=abc123';
  const tempFilePath =
    overrides?.tempFilePath ?? path.join(os.tmpdir(), 'abc123-out');
  return (service as any).buildYtDlpArgs(url, tempFilePath);
}

describe('SongFilesService yt-dlp args', () => {
  const missingCookiesPath = path.join(
    os.tmpdir(),
    `sonic-missing-cookies-${Date.now()}.txt`,
  );

  it('omits --ffmpeg-location on Termux so yt-dlp finds ffmpeg on PATH', () => {
    const service = createService({
      TERMUX_PREFIX: '/data/data/com.termux/files/usr',
      YTDLP_COOKIES_PATH: missingCookiesPath,
    });

    const args = buildArgs(service);

    expect(args).not.toContain('--ffmpeg-location');
    // No ffmpeg path value should leak in either (neither 'ffmpeg' nor static path).
    expect(args).not.toContain('ffmpeg');
    expect(args).not.toContain(ffmpegStatic as string);
  });

  it('passes ffmpeg-static via --ffmpeg-location elsewhere', () => {
    const service = createService({
      TERMUX_PREFIX: undefined,
      YTDLP_COOKIES_PATH: missingCookiesPath,
    });

    const args = buildArgs(service);
    const flagIndex = args.indexOf('--ffmpeg-location');

    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(args[flagIndex + 1]).toBe(ffmpegStatic as string);
  });

  it.each([true, false])(
    'never forces a player client (isTermux=%s)',
    (isTermux) => {
      const service = createService({
        TERMUX_PREFIX: isTermux
          ? '/data/data/com.termux/files/usr'
          : undefined,
        YTDLP_COOKIES_PATH: missingCookiesPath,
      });

      const args = buildArgs(service);

      expect(args).not.toContain('--extractor-args');
      expect(args.join(' ')).not.toContain('player_client');
      expect(args.join(' ')).not.toContain('youtube:player_client=web');
    },
  );

  it.each([true, false])(
    'keeps other yt-dlp arguments unchanged (isTermux=%s)',
    (isTermux) => {
      const service = createService({
        TERMUX_PREFIX: isTermux
          ? '/data/data/com.termux/files/usr'
          : undefined,
        YTDLP_COOKIES_PATH: missingCookiesPath,
      });
      const url = 'https://www.youtube.com/watch?v=vid123';
      const tempFilePath = path.join(os.tmpdir(), 'vid123-out');

      const args = buildArgs(service, { url, tempFilePath });

      // Core format/extraction args from the known-good command.
      expect(args[0]).toBe(url);
      expect(args).toContain('-f');
      expect(args[args.indexOf('-f') + 1]).toBe('ba/b');
      expect(args).toContain('-x');
      expect(args).toContain('--audio-format');
      expect(args[args.indexOf('--audio-format') + 1]).toBe('aac');
      expect(args).toContain('--audio-quality');
      expect(args[args.indexOf('--audio-quality') + 1]).toBe('128K');
      expect(args).toContain('--js-runtimes');
      expect(args[args.indexOf('--js-runtimes') + 1]).toBe('node');
      expect(args).toContain('--remote-components');
      expect(args[args.indexOf('--remote-components') + 1]).toBe('ejs:github');
      expect(args).toContain('-4');
      expect(args).toContain('--no-check-certificate');
      expect(args).toContain('--cache-dir');
      // Output template.
      expect(args).toContain('-o');
      expect(args[args.indexOf('-o') + 1]).toBe(tempFilePath);
    },
  );

  it('still passes --cookies when the cookies file exists', () => {
    const cookiesPath = path.join(
      os.tmpdir(),
      `sonic-cookies-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
    );
    fs.writeFileSync(cookiesPath, '# cookies');
    try {
      const service = createService({
        TERMUX_PREFIX: undefined,
        YTDLP_COOKIES_PATH: cookiesPath,
      });

      const args = buildArgs(service);

      expect(args).toContain('--cookies');
      expect(args[args.indexOf('--cookies') + 1]).toBe(cookiesPath);
    } finally {
      fs.removeSync(cookiesPath);
    }
  });

  it('omits --cookies when the cookies file is missing', () => {
    const service = createService({
      TERMUX_PREFIX: undefined,
      YTDLP_COOKIES_PATH: path.join(
        os.tmpdir(),
        `sonic-no-cookies-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
      ),
    });

    const args = buildArgs(service);

    expect(args).not.toContain('--cookies');
  });

  it('keeps direct ffmpeg calls working on both platforms', () => {
    const termux = createService({
      TERMUX_PREFIX: '/data/data/com.termux/files/usr',
    });
    const standard = createService({ TERMUX_PREFIX: undefined });

    expect((termux as any).getFfmpegPath()).toBe('ffmpeg');
    expect((standard as any).getFfmpegPath()).toBe(ffmpegStatic as string);
  });
});

describe('SongFilesService downloadAudio forwards the fixed args', () => {
  // NOTE: `import * as fs` is a frozen ESM namespace, so patch the mutable
  // CommonJS exports object that the service actually uses at runtime.
  const fsExtra = jest.requireActual('fs-extra') as typeof fs;
  let existsSyncSpy: jest.SpyInstance;
  let readFileSyncSpy: jest.SpyInstance;
  let removeSpy: jest.SpyInstance;

  beforeEach(() => {
    existsSyncSpy = jest.spyOn(fsExtra, 'existsSync');
    readFileSyncSpy = jest.spyOn(fsExtra, 'readFileSync');
    removeSpy = jest
      .spyOn(fsExtra, 'remove')
      .mockImplementation(() => Promise.resolve() as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function runDownload(isTermux: boolean) {
    const missingCookies = path.join(
      os.tmpdir(),
      `sonic-missing-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
    );
    const configService = {
      get: (key: string) =>
        key === 'TERMUX_PREFIX'
          ? isTermux
            ? '/data/data/com.termux/files/usr'
            : undefined
          : key === 'YTDLP_COOKIES_PATH'
            ? missingCookies
            : undefined,
    } as unknown as ConfigService;
    const r2Service = {
      uploadFileBuffer: jest.fn().mockResolvedValue('r2-key'),
    } as unknown as R2Service;
    const service = new SongFilesService(r2Service, configService);

    const execYtDlp = jest
      .spyOn(service as any, 'execYtDlp')
      .mockResolvedValue(undefined);
    // Output file appears after yt-dlp runs; cookies file does not exist.
    existsSyncSpy.mockImplementation((p: any) => String(p).endsWith('.m4a'));
    jest
      .spyOn(service as any, 'extractDurationInSeconds')
      .mockResolvedValue(120);
    jest.spyOn(service as any, 'applyFaststart').mockResolvedValue(undefined);
    readFileSyncSpy.mockReturnValue(Buffer.from('audio') as any);

    await service.downloadAudio('vid123');

    expect(execYtDlp).toHaveBeenCalledTimes(1);
    return execYtDlp.mock.calls[0][0] as string[];
  }

  it('downloadAudio on Termux: no --ffmpeg-location, no player client', async () => {
    const args = await runDownload(true);

    expect(args).not.toContain('--ffmpeg-location');
    expect(args).not.toContain('--extractor-args');
    expect(args.join(' ')).not.toContain('player_client');
    expect(args).toContain('--js-runtimes');
    expect(args).toContain('--remote-components');
  });

  it('downloadAudio elsewhere: ffmpeg-static location, no player client', async () => {
    const args = await runDownload(false);

    const flagIndex = args.indexOf('--ffmpeg-location');
    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(args[flagIndex + 1]).toBe(ffmpegStatic as string);
    expect(args).not.toContain('--extractor-args');
    expect(args.join(' ')).not.toContain('player_client');
  });
});

describe('SongFilesService abort and temp dirs', () => {
  const fsExtra = jest.requireActual('fs-extra') as typeof fs;
  const osActual = jest.requireActual('os') as typeof os;
  const itPosix = process.platform === 'win32' ? it.skip : it;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function isDead(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }

  async function waitFor(
    condition: () => boolean,
    timeoutMs = 5000,
  ): Promise<void> {
    const start = Date.now();
    while (!condition()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error('timed out waiting for condition');
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** Job folders created for one video id (unique per test). */
  function jobEntriesFor(videoId: string): string[] {
    const parent = getDownloadTempParent();
    if (!fsExtra.existsSync(parent)) return [];
    return fsExtra
      .readdirSync(parent)
      .filter((entry) => entry.startsWith(`job-${videoId}-`));
  }

  function r2ModeService() {
    const configService = {
      get: (key: string) =>
        key === 'YTDLP_COOKIES_PATH'
          ? path.join(
              os.tmpdir(),
              `sonic-missing-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
            )
          : undefined,
    } as unknown as ConfigService;
    const r2Service = {
      uploadFileBuffer: jest.fn().mockResolvedValue('songs/x.m4a'),
    } as unknown as R2Service;
    const service = new SongFilesService(r2Service, configService);
    return { service, r2Service };
  }

  itPosix('killProcessTree stops the process and its grandchildren', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        'const {spawn}=require("child_process");' +
          'const g=spawn("sleep",["60"],{stdio:"ignore"});' +
          'console.log(g.pid);setInterval(()=>{},1000);',
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      const grandchildPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('no grandchild pid')),
          5000,
        );
        child.stdout!.on('data', (chunk) => {
          const pid = Number(String(chunk).trim());
          if (Number.isInteger(pid) && pid > 0) {
            clearTimeout(timer);
            resolve(pid);
          }
        });
        child.on('error', reject);
      });

      const closed = new Promise<string>((resolve) => {
        child.on('close', () => resolve('closed'));
        setTimeout(() => resolve('timeout'), 5000);
      });
      killProcessTree(child);

      expect(await closed).toBe('closed');
      expect(isDead(child.pid!)).toBe(true);
      // The reparented grandchild is reaped asynchronously.
      await waitFor(() => isDead(grandchildPid));
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already stopped.
      }
    }
  });

  itPosix('execYtDlp aborts the download and its child, then waits for close', async () => {
    // Goes through the real production launcher (no launcher or
    // child_process mocks): the fake executable starts a long-running child
    // like yt-dlp starts FFmpeg, and both must die on abort. Fails on the
    // old execFile-based launcher, where detached is ignored and the child
    // survives.
    const { service } = r2ModeService();
    const script = path.join(
      os.tmpdir(),
      `sonic-fake-ytdlp-${Date.now()}-${process.pid}.sh`,
    );
    const pidsFile = `${script}.pids`;
    fsExtra.writeFileSync(
      script,
      '#!/bin/sh\n' +
        `echo $$ > "${pidsFile}"\n` +
        'sleep 120 &\n' +
        `echo $! >> "${pidsFile}"\n` +
        'wait\n',
    );
    fsExtra.chmodSync(script, 0o755);
    (service as any).ytDlpWrap = { getBinaryPath: () => script };
    try {
      const controller = new AbortController();
      const pending = (service as any).execYtDlp(
        ['dummy-arg'],
        controller.signal,
      );
      await waitFor(() => {
        try {
          return (
            fsExtra.readFileSync(pidsFile, 'utf8').trim().split('\n').length >=
            2
          );
        } catch {
          return false;
        }
      });
      const [parentPid, childPid] = fsExtra
        .readFileSync(pidsFile, 'utf8')
        .trim()
        .split('\n')
        .map(Number);
      expect(isDead(parentPid)).toBe(false);
      expect(isDead(childPid)).toBe(false);

      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      // The launcher resolves only after close, so the parent is already
      // reaped; the reparented child is reaped asynchronously.
      expect(isDead(parentPid)).toBe(true);
      await waitFor(() => isDead(childPid));
    } finally {
      await fsExtra.remove(script).catch(() => {});
      await fsExtra.remove(pidsFile).catch(() => {});
    }
  });

  itPosix('execYtDlp reports a non-zero exit with the stderr tail', async () => {
    const { service } = r2ModeService();
    const script = path.join(
      os.tmpdir(),
      `sonic-fake-ytdlp-fail-${Date.now()}-${process.pid}.sh`,
    );
    fsExtra.writeFileSync(
      script,
      '#!/bin/sh\n' +
        'echo "[youtube] abc: Downloading webpage" >&2\n' +
        'echo "ERROR: [youtube] abc: Video unavailable" >&2\n' +
        'exit 1\n',
    );
    fsExtra.chmodSync(script, 0o755);
    (service as any).ytDlpWrap = { getBinaryPath: () => script };
    try {
      const err = await (service as any)
        .execYtDlp(['dummy-arg'])
        .then(
          () => null,
          (e: Error) => e,
        );
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('yt-dlp failed (code 1)');
      // Full tail for the worker log: warnings plus the ERROR: line.
      expect(err.message).toContain('[youtube] abc: Downloading webpage');
      expect(err.message).toContain(
        'ERROR: [youtube] abc: Video unavailable',
      );
    } finally {
      await fsExtra.remove(script).catch(() => {});
    }
  });

  it('execYtDlp rejects when the binary cannot start', async () => {
    const { service } = r2ModeService();
    (service as any).ytDlpWrap = {
      getBinaryPath: () =>
        path.join(os.tmpdir(), `sonic-no-such-binary-${Date.now()}`),
    };

    await expect((service as any).execYtDlp(['dummy-arg'])).rejects.toThrow(
      /ENOENT/,
    );
  });

  it('ffmpeg helpers reject immediately when already aborted', async () => {
    const service = createService({});
    const controller = new AbortController();
    controller.abort();

    await expect(
      (service as any).extractDurationInSeconds(
        '/nope.m4a',
        controller.signal,
      ),
    ).rejects.toThrow();
    await expect(
      (service as any).applyFaststart('/a', '/b', controller.signal),
    ).rejects.toThrow();
  });

  itPosix('ffmpeg helpers kill their process on abort', async () => {
    const service = createService({});
    const script = path.join(
      os.tmpdir(),
      `sonic-fake-ffmpeg-${Date.now()}-${process.pid}.sh`,
    );
    fsExtra.writeFileSync(script, '#!/bin/sh\nexec sleep 30\n');
    fsExtra.chmodSync(script, 0o755);
    try {
      jest.spyOn(service as any, 'getFfmpegPath').mockReturnValue(script);
      const first = new AbortController();
      const second = new AbortController();
      const durationPending = (service as any).extractDurationInSeconds(
        '/nope.m4a',
        first.signal,
      );
      const faststartPending = (service as any).applyFaststart(
        '/a',
        '/b',
        second.signal,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      first.abort();
      second.abort();
      await expect(durationPending).rejects.toMatchObject({
        name: 'AbortError',
      });
      await expect(faststartPending).rejects.toMatchObject({
        name: 'AbortError',
      });
    } finally {
      await fsExtra.remove(script).catch(() => {});
    }
  });

  it('downloadAudio keeps all output in one job folder and removes it on success', async () => {
    const videoId = 'tmpclean1';
    const { service, r2Service } = r2ModeService();
    const execYtDlp = jest
      .spyOn(service as any, 'execYtDlp')
      .mockImplementation(async (args: string[]) => {
        const tempBase = args[args.indexOf('-o') + 1] as string;
        fsExtra.writeFileSync(`${tempBase}.m4a`, 'downloaded-bytes');
        fsExtra.writeFileSync(`${tempBase}.m4a.part`, 'partial-bytes');
      });
    jest
      .spyOn(service as any, 'extractDurationInSeconds')
      .mockResolvedValue(120);
    jest
      .spyOn(service as any, 'applyFaststart')
      .mockImplementation(async (_input: string, output: string) => {
        fsExtra.writeFileSync(output, 'faststart-bytes');
      });

    const result = await service.downloadAudio(videoId);

    expect(result).toEqual({
      success: true,
      r2Key: 'songs/x.m4a',
      duration: 120,
    });
    expect(r2Service.uploadFileBuffer).toHaveBeenCalledTimes(1);
    const args = execYtDlp.mock.calls[0][0] as string[];
    const tempBase = args[args.indexOf('-o') + 1] as string;
    expect(tempBase.startsWith(getDownloadTempParent() + path.sep)).toBe(true);
    expect(args).not.toContain('--paths');
    expect(jobEntriesFor(videoId)).toEqual([]);
  });

  it('downloadAudio removes the job folder on failure', async () => {
    const videoId = 'tmpclean2';
    const { service } = r2ModeService();
    jest
      .spyOn(service as any, 'execYtDlp')
      .mockRejectedValue(new Error('yt-dlp exploded'));

    await expect(service.downloadAudio(videoId)).rejects.toThrow(
      /Failed to process audio/,
    );
    expect(jobEntriesFor(videoId)).toEqual([]);
  });

  it('an aborted download stores nothing and leaves no job folder', async () => {
    const videoId = 'tmpclean3';
    const { service, r2Service } = r2ModeService();
    const execYtDlp = jest.spyOn(service as any, 'execYtDlp');
    const controller = new AbortController();
    controller.abort();

    await expect(
      service.downloadAudio(videoId, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(execYtDlp).not.toHaveBeenCalled();
    expect(r2Service.uploadFileBuffer).not.toHaveBeenCalled();
    expect(jobEntriesFor(videoId)).toEqual([]);
  });

  it('cleanupStaleDownloadDirs removes leftovers but nothing outside the parent', async () => {
    // Isolate from parallel workers via a fake tmpdir.
    const fakeTmp = fsExtra.mkdtempSync(
      path.join(os.tmpdir(), 'sonic-stale-tmp-'),
    );
    jest.spyOn(osActual, 'tmpdir').mockReturnValue(fakeTmp);
    try {
      const parent = getDownloadTempParent();
      const staleDir = path.join(parent, `job-stale-${Date.now()}-x`);
      await fsExtra.ensureDir(staleDir);
      if (process.platform !== 'win32') {
        await fsExtra.chmod(parent, 0o700);
      }
      await fsExtra.writeFile(path.join(staleDir, 'audio.m4a.part'), 'x');
      const outside = path.join(fakeTmp, 'outside-keep');
      await fsExtra.ensureDir(outside);
      await fsExtra.writeFile(path.join(outside, 'keep.txt'), 'keep');

      await cleanupStaleDownloadDirs();

      expect(fsExtra.existsSync(staleDir)).toBe(false);
      expect(
        fsExtra.readFileSync(path.join(outside, 'keep.txt'), 'utf8'),
      ).toBe('keep');
    } finally {
      await fsExtra.remove(fakeTmp).catch(() => {});
    }
  });

  function runDownloadWithDuration(
    videoId: string,
    actualDuration: number,
    expectedDuration?: number,
  ) {
    const { service, r2Service } = r2ModeService();
    jest
      .spyOn(service as any, 'execYtDlp')
      .mockImplementation(async (args: string[]) => {
        const tempBase = args[args.indexOf('-o') + 1] as string;
        fsExtra.writeFileSync(`${tempBase}.m4a`, 'downloaded-bytes');
      });
    jest
      .spyOn(service as any, 'extractDurationInSeconds')
      .mockResolvedValue(actualDuration);
    const applyFaststart = jest
      .spyOn(service as any, 'applyFaststart')
      .mockImplementation(async (_input: string, output: string) => {
        fsExtra.writeFileSync(output, 'faststart-bytes');
      });
    return { service, r2Service, applyFaststart };
  }

  it('throws and stores nothing when the audio duration mismatches', async () => {
    const videoId = 'durmismatch1';
    const { service, r2Service, applyFaststart } = runDownloadWithDuration(
      videoId,
      120,
      200,
    );

    await expect(
      service.downloadAudio(videoId, { expectedDuration: 200 }),
    ).rejects.toThrow(
      'The processed audio duration (120s) does not match the expected song duration (200s).',
    );
    expect(applyFaststart).not.toHaveBeenCalled();
    expect(r2Service.uploadFileBuffer).not.toHaveBeenCalled();
    expect(jobEntriesFor(videoId)).toEqual([]);
  });

  it('accepts audio within tolerance of the expected duration', async () => {
    const videoId = 'durmatch1';
    const { service, r2Service } = runDownloadWithDuration(videoId, 120, 125);

    const result = await service.downloadAudio(videoId, {
      expectedDuration: 125,
    });

    expect(result).toEqual({
      success: true,
      r2Key: 'songs/x.m4a',
      duration: 120,
    });
    expect(r2Service.uploadFileBuffer).toHaveBeenCalledTimes(1);
  });

  it('skips the mismatch check without a finite positive expected duration', async () => {
    for (const [label, expectedDuration] of [
      ['undefined', undefined],
      ['NaN', NaN],
      ['zero', 0],
    ] as const) {
      const videoId = `durskip-${label}`;
      const { service, r2Service } = runDownloadWithDuration(
        videoId,
        120,
        expectedDuration,
      );

      const result = await service.downloadAudio(videoId, { expectedDuration });

      expect(result.success).toBe(true);
      expect(r2Service.uploadFileBuffer).toHaveBeenCalledTimes(1);
      expect(jobEntriesFor(videoId)).toEqual([]);
      jest.restoreAllMocks();
    }
  });
});

describe('download temp parent validation', () => {
  const fsExtra = jest.requireActual('fs-extra') as typeof fs;
  const osActual = jest.requireActual('os') as typeof os;
  const itPosix = process.platform === 'win32' ? it.skip : it;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function useFakeTmp(): string {
    const fakeTmp = fsExtra.mkdtempSync(
      path.join(osActual.tmpdir(), 'sonic-parent-tmp-'),
    );
    jest.spyOn(osActual, 'tmpdir').mockReturnValue(fakeTmp);
    return fakeTmp;
  }

  function validationService(): SongFilesService {
    const configService = { get: () => undefined } as unknown as ConfigService;
    return new SongFilesService({} as R2Service, configService);
  }

  itPosix('a symlinked parent is skipped by cleanup and fails job dirs', async () => {
    const fakeTmp = useFakeTmp();
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    try {
      const parent = getDownloadTempParent();
      const target = path.join(fakeTmp, 'link-target');
      await fsExtra.ensureDir(target);
      await fsExtra.writeFile(path.join(target, 'keep.txt'), 'keep');
      await fsExtra.symlink(target, parent);

      await cleanupStaleDownloadDirs();

      expect(warn).toHaveBeenCalled();
      expect(fsExtra.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe(
        'keep',
      );

      const service = validationService();
      await expect((service as any).createJobDir('vid1')).rejects.toThrow(
        /unsafe/i,
      );
      // Nothing written through the link: target contents untouched.
      expect(fsExtra.readdirSync(target)).toEqual(['keep.txt']);
      // The unsafe parent itself is left alone.
      expect((await fsExtra.lstat(parent)).isSymbolicLink()).toBe(true);
    } finally {
      await fsExtra.remove(fakeTmp).catch(() => {});
    }
  });

  it('a non-directory parent is skipped by cleanup and fails job dirs', async () => {
    const fakeTmp = useFakeTmp();
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    try {
      const parent = getDownloadTempParent();
      await fsExtra.writeFile(parent, 'not-a-dir');

      await cleanupStaleDownloadDirs();

      expect(warn).toHaveBeenCalled();
      expect(fsExtra.readFileSync(parent, 'utf8')).toBe('not-a-dir');

      const service = validationService();
      await expect((service as any).createJobDir('vid2')).rejects.toThrow(
        /unsafe|not a directory/i,
      );
      expect(fsExtra.readFileSync(parent, 'utf8')).toBe('not-a-dir');
    } finally {
      await fsExtra.remove(fakeTmp).catch(() => {});
    }
  });

  itPosix('a group/other-writable parent is skipped and never chmodded', async () => {
    if (typeof process.getuid !== 'function') return;
    const fakeTmp = useFakeTmp();
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    try {
      const parent = getDownloadTempParent();
      await fsExtra.ensureDir(parent);
      const staleDir = path.join(parent, 'job-stale-keep');
      await fsExtra.ensureDir(staleDir);
      await fsExtra.writeFile(path.join(staleDir, 'part'), 'x');
      await fsExtra.chmod(parent, 0o777);

      await cleanupStaleDownloadDirs();

      expect(warn).toHaveBeenCalled();
      // Skipped: the stale entry is still there, the mode untouched.
      expect(fsExtra.existsSync(path.join(staleDir, 'part'))).toBe(true);
      expect((await fsExtra.stat(parent)).mode & 0o777).toBe(0o777);

      const service = validationService();
      await expect((service as any).createJobDir('vid3')).rejects.toThrow(
        /unsafe/i,
      );
      expect((await fsExtra.stat(parent)).mode & 0o777).toBe(0o777);
      expect(fsExtra.readdirSync(parent)).toEqual(['job-stale-keep']);
    } finally {
      await fsExtra.remove(fakeTmp).catch(() => {});
    }
  });

  itPosix('a parent owned by another user is rejected', async () => {
    if (typeof process.getuid !== 'function') return;
    const fakeTmp = useFakeTmp();
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    // Pretend to be someone else: the parent (owned by the real user) now
    // looks foreign without needing root to chown it.
    jest.spyOn(process, 'getuid').mockReturnValue(42424242);
    try {
      const parent = getDownloadTempParent();
      await fsExtra.ensureDir(parent);

      await cleanupStaleDownloadDirs();
      expect(warn).toHaveBeenCalled();

      const service = validationService();
      await expect((service as any).createJobDir('vid4')).rejects.toThrow(
        /unsafe/i,
      );
    } finally {
      await fsExtra.remove(fakeTmp).catch(() => {});
    }
  });

  it('creates a missing parent with mode 0o700', async () => {
    const fakeTmp = useFakeTmp();
    try {
      const parent = getDownloadTempParent();
      expect(fsExtra.existsSync(parent)).toBe(false);

      const created = await ensureDownloadTempParent();

      expect(created).toBe(parent);
      const stats = await fsExtra.stat(parent);
      expect(stats.isDirectory()).toBe(true);
      if (process.platform !== 'win32') {
        expect(stats.mode & 0o777).toBe(0o700);
      }
    } finally {
      await fsExtra.remove(fakeTmp).catch(() => {});
    }
  });

  it('an already-existing parent is validated instead of failing', async () => {
    const fakeTmp = useFakeTmp();
    try {
      const parent = getDownloadTempParent();
      await fsExtra.ensureDir(parent);
      if (process.platform !== 'win32') {
        await fsExtra.chmod(parent, 0o700);
      }

      // First lstat claims ENOENT (concurrent-create race): mkdir then hits
      // EEXIST, which is handled by validating the existing parent.
      const lstatSpy = jest.spyOn(fsExtra, 'lstat');
      lstatSpy.mockRejectedValueOnce(
        Object.assign(new Error('missing'), { code: 'ENOENT' }),
      );

      await expect(ensureDownloadTempParent()).resolves.toBe(parent);
    } finally {
      await fsExtra.remove(fakeTmp).catch(() => {});
    }
  });
});

describe('SongFilesService.deleteAudio', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function r2ModeService() {
    const r2Service = { deleteFile: jest.fn().mockResolvedValue(undefined) };
    const configService = { get: () => undefined } as any;
    return {
      service: new SongFilesService(r2Service as any, configService),
      r2Service,
    };
  }

  function localModeService() {
    const configService = {
      get: (key: string) => (key === 'STORAGE_MODE' ? 'local' : undefined),
    } as any;
    return new SongFilesService({} as any, configService);
  }

  it('delegates to R2Service.deleteFile in r2 mode', async () => {
    const { service, r2Service } = r2ModeService();

    await service.deleteAudio('songs/a.m4a');

    expect(r2Service.deleteFile).toHaveBeenCalledWith('songs/a.m4a');
  });

  it('unlinks the validated local file in local mode', async () => {
    const storage = jest.requireActual(
      '../../infrastructure/storage/local-storage',
    );
    const handle = { dir: '/tmp/fake-music' } as any;
    const openSpy = jest
      .spyOn(storage, 'openValidatedMusicDir')
      .mockReturnValue(handle);
    const unlinkSpy = jest
      .spyOn(storage, 'unlinkInMusicDir')
      .mockImplementation(() => {});
    const closeSpy = jest
      .spyOn(storage, 'closeValidatedMusicDir')
      .mockImplementation(() => {});

    await localModeService().deleteAudio('songs/vid1.m4a');

    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).toHaveBeenCalledWith(handle, 'vid1.m4a');
    expect(closeSpy).toHaveBeenCalledWith(handle);
  });

  it('treats a missing local file as success', async () => {
    const storage = jest.requireActual(
      '../../infrastructure/storage/local-storage',
    );
    jest.spyOn(storage, 'openValidatedMusicDir').mockReturnValue({} as any);
    jest.spyOn(storage, 'unlinkInMusicDir').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    });
    const closeSpy = jest
      .spyOn(storage, 'closeValidatedMusicDir')
      .mockImplementation(() => {});

    await expect(
      localModeService().deleteAudio('songs/vid1.m4a'),
    ).resolves.toBeUndefined();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid r2 key in local mode', async () => {
    await expect(localModeService().deleteAudio('nope')).rejects.toThrow(
      'Invalid r2 key: nope',
    );
  });
});
