import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { ConfigService } from '@nestjs/config';
import { R2Service } from '../../infrastructure/r2/r2.service';
import {
  SongFilesService,
  STAGED_COOKIES_FILENAME,
  cleanupStaleDownloadDirs,
  ensureDownloadTempParent,
  getDownloadTempParent,
  killProcessTree,
  redactProxyCredentials,
  redactProxyUrl,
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
  overrides?: { url?: string; tempFilePath?: string; cookiesPath?: string },
): string[] {
  const url = overrides?.url ?? 'https://www.youtube.com/watch?v=abc123';
  const tempFilePath =
    overrides?.tempFilePath ?? path.join(os.tmpdir(), 'abc123-out');
  return (service as any).buildYtDlpArgs(
    url,
    tempFilePath,
    overrides?.cookiesPath,
  );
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

  it('passes the staged cookies copy via --cookies', () => {
    const stagedCopy = path.join(
      os.tmpdir(),
      'job-vid123-xyz',
      STAGED_COOKIES_FILENAME,
    );
    const service = createService({ TERMUX_PREFIX: undefined });

    const args = buildArgs(service, { cookiesPath: stagedCopy });

    expect(args).toContain('--cookies');
    expect(args[args.indexOf('--cookies') + 1]).toBe(stagedCopy);
  });

  it('never passes the raw cookies source, only the staged copy', () => {
    const sourcePath = path.join(
      os.tmpdir(),
      `sonic-cookies-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
    );
    fs.writeFileSync(sourcePath, '# cookies');
    try {
      const service = createService({
        TERMUX_PREFIX: undefined,
        YTDLP_COOKIES_PATH: sourcePath,
      });

      const args = buildArgs(service);

      expect(args).not.toContain('--cookies');
      expect(args).not.toContain(sourcePath);
    } finally {
      fs.removeSync(sourcePath);
    }
  });

  it('omits --cookies without a staged copy', () => {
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

  it('passes YTDLP_PROXY as --proxy', () => {
    const service = createService({
      TERMUX_PREFIX: undefined,
      YTDLP_PROXY: 'http://user:pass@proxy.example.com:8080',
    });

    const args = buildArgs(service);
    const flagIndex = args.indexOf('--proxy');

    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(args[flagIndex + 1]).toBe(
      'http://user:pass@proxy.example.com:8080',
    );
  });

  it.each([[undefined], ['']])(
    'omits --proxy when YTDLP_PROXY is %s',
    (proxy) => {
      const service = createService({
        TERMUX_PREFIX: undefined,
        YTDLP_PROXY: proxy,
      });

      expect(buildArgs(service)).not.toContain('--proxy');
    },
  );

  it.each([true, false])(
    'builds byte-identical args when nothing is set (isTermux=%s)',
    (isTermux) => {
      const service = createService(
        isTermux
          ? { TERMUX_PREFIX: '/data/data/com.termux/files/usr' }
          : { TERMUX_PREFIX: undefined },
      );
      const url = 'https://www.youtube.com/watch?v=vid123';
      const tempFilePath = path.join(os.tmpdir(), 'vid123-out');

      expect(buildArgs(service, { url, tempFilePath })).toEqual([
        url,
        '-f',
        'ba/b',
        '-x',
        '--audio-format',
        'aac',
        '--audio-quality',
        '128K',
        ...(isTermux ? [] : ['--ffmpeg-location', ffmpegStatic as string]),
        '--no-check-certificate',
        '-4',
        '--cache-dir',
        os.tmpdir(),
        '--js-runtimes',
        'node',
        '--remote-components',
        'ejs:github',
        '-o',
        tempFilePath,
      ]);
    },
  );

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

describe('yt-dlp cookies staging', () => {
  const fsExtra = jest.requireActual('fs-extra') as typeof fs;
  const itPosix = process.platform === 'win32' ? it.skip : it;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function stageService(cookiesPath?: string) {
    return createService({
      TERMUX_PREFIX: undefined,
      YTDLP_COOKIES_PATH: cookiesPath,
    });
  }

  function makeJobDir(): string {
    return fsExtra.mkdtempSync(path.join(os.tmpdir(), 'sonic-stage-'));
  }

  it('copies the cookies file into the job dir as a writable copy', async () => {
    const source = path.join(
      os.tmpdir(),
      `sonic-stage-src-${Date.now()}-${process.pid}.txt`,
    );
    const jobDir = makeJobDir();
    fsExtra.writeFileSync(source, '# Netscape cookies\n');
    try {
      if (process.platform !== 'win32') {
        // Render secret files may be read-only; yt-dlp writes cookies back.
        fsExtra.chmodSync(source, 0o444);
      }

      const staged = await (stageService(source) as any).stageCookiesCopy(
        jobDir,
      );

      expect(staged).toBe(path.join(jobDir, STAGED_COOKIES_FILENAME));
      expect(fsExtra.readFileSync(staged, 'utf8')).toBe(
        '# Netscape cookies\n',
      );
      if (process.platform !== 'win32') {
        expect(fsExtra.statSync(staged).mode & 0o777).toBe(0o600);
      }
    } finally {
      if (process.platform !== 'win32') {
        fsExtra.chmodSync(source, 0o600);
      }
      await fsExtra.remove(source).catch(() => {});
      await fsExtra.remove(jobDir).catch(() => {});
    }
  });

  itPosix(
    'stages a symlinked read-only source as a real writable file',
    async () => {
      const target = path.join(
        os.tmpdir(),
        `sonic-link-target-${Date.now()}-${process.pid}.txt`,
      );
      const source = path.join(
        os.tmpdir(),
        `sonic-link-source-${Date.now()}-${process.pid}.txt`,
      );
      const jobDir = makeJobDir();
      fsExtra.writeFileSync(target, '# cookies\n');
      fsExtra.symlinkSync(target, source);
      fsExtra.chmodSync(target, 0o444);
      try {
        const staged = await (stageService(source) as any).stageCookiesCopy(
          jobDir,
        );

        expect(staged).toBe(path.join(jobDir, STAGED_COOKIES_FILENAME));
        // A real file, not a re-created link, with the same content.
        expect(fsExtra.lstatSync(staged).isSymbolicLink()).toBe(false);
        expect(fsExtra.lstatSync(staged).isFile()).toBe(true);
        expect(fsExtra.readFileSync(staged, 'utf8')).toBe('# cookies\n');
        // Writable in mode and in fact.
        expect(fsExtra.statSync(staged).mode & 0o777).toBe(0o600);
        fsExtra.appendFileSync(staged, '# written back\n');
        // The source is untouched: still a link to a read-only target.
        expect(fsExtra.lstatSync(source).isSymbolicLink()).toBe(true);
        expect(fsExtra.statSync(target).mode & 0o777).toBe(0o444);
        expect(fsExtra.readFileSync(target, 'utf8')).toBe('# cookies\n');
      } finally {
        fsExtra.chmodSync(target, 0o600);
        await fsExtra.remove(source).catch(() => {});
        await fsExtra.remove(target).catch(() => {});
        await fsExtra.remove(jobDir).catch(() => {});
      }
    },
  );

  it('warns and skips cookies when the configured file is missing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const jobDir = makeJobDir();
    try {
      const missing = path.join(
        os.tmpdir(),
        `sonic-stage-missing-${Date.now()}-${process.pid}.txt`,
      );

      const staged = await (stageService(missing) as any).stageCookiesCopy(
        jobDir,
      );

      expect(staged).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      await fsExtra.remove(jobDir).catch(() => {});
    }
  });

  it('warns without contents when the configured file is unreadable', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const jobDir = makeJobDir();
    const secret = `cookie-secret-${Date.now()}-${process.pid}`;
    const source = path.join(
      os.tmpdir(),
      `sonic-stage-unread-${Date.now()}-${process.pid}.txt`,
    );
    fsExtra.writeFileSync(source, secret);
    jest.spyOn(fsExtra, 'copyFile').mockRejectedValue(
      Object.assign(new Error('denied'), { code: 'EACCES' }) as never,
    );
    try {
      const staged = await (stageService(source) as any).stageCookiesCopy(
        jobDir,
      );

      expect(staged).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = warn.mock.calls
        .map((call) => call.map(String).join(' '))
        .join('\n');
      expect(logged).not.toContain(secret);
    } finally {
      await fsExtra.remove(source).catch(() => {});
      await fsExtra.remove(jobDir).catch(() => {});
    }
  });

  it('stays silent when unset and the default file is missing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const copyFile = jest.spyOn(fsExtra, 'copyFile').mockRejectedValue(
      Object.assign(new Error('missing'), { code: 'ENOENT' }) as never,
    );
    const jobDir = makeJobDir();
    try {
      const staged = await (stageService(undefined) as any).stageCookiesCopy(
        jobDir,
      );

      expect(staged).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      expect(copyFile).toHaveBeenCalledTimes(1);
      expect(copyFile.mock.calls[0][0]).toBe(
        path.join(process.cwd(), 'cookies.txt'),
      );
      expect(copyFile.mock.calls[0][1]).toBe(
        path.join(jobDir, STAGED_COOKIES_FILENAME),
      );
    } finally {
      await fsExtra.remove(jobDir).catch(() => {});
    }
  });

  it('warns when the default file exists but cannot be staged', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    jest.spyOn(fsExtra, 'copyFile').mockRejectedValue(
      Object.assign(new Error('denied'), { code: 'EACCES' }) as never,
    );
    const jobDir = makeJobDir();
    try {
      const staged = await (stageService(undefined) as any).stageCookiesCopy(
        jobDir,
      );

      expect(staged).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      await fsExtra.remove(jobDir).catch(() => {});
    }
  });

  it('warns and skips cookies when the copy cannot be made writable', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    jest.spyOn(fsExtra, 'copyFile').mockResolvedValue(undefined as never);
    jest
      .spyOn(fsExtra, 'chmod')
      .mockRejectedValue(new Error('chmod failed') as never);
    const jobDir = makeJobDir();
    try {
      const source = path.join(
        os.tmpdir(),
        `sonic-stage-src-${Date.now()}-${process.pid}.txt`,
      );

      const staged = await (stageService(source) as any).stageCookiesCopy(
        jobDir,
      );

      expect(staged).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      await fsExtra.remove(jobDir).catch(() => {});
    }
  });
});

describe('proxy credential redaction', () => {
  const itPosix = process.platform === 'win32' ? it.skip : it;

  it('redacts userinfo from a full proxy URL', () => {
    expect(redactProxyUrl('http://user:pass@proxy.example.com:8080')).toBe(
      'http://***@proxy.example.com:8080',
    );
    expect(redactProxyUrl('socks5://u:p@host:1080/path')).toBe(
      'socks5://***@host:1080/path',
    );
  });

  it('redacts scheme-less userinfo', () => {
    expect(redactProxyUrl('user:pass@proxy.example.com:8080')).toBe(
      '***@proxy.example.com:8080',
    );
  });

  it('leaves proxy URLs without credentials untouched', () => {
    expect(redactProxyUrl('http://proxy.example.com:8080')).toBe(
      'http://proxy.example.com:8080',
    );
    expect(redactProxyUrl('http://host/path@x')).toBe('http://host/path@x');
    expect(redactProxyUrl('http://host:8080?next=a@b')).toBe(
      'http://host:8080?next=a@b',
    );
    expect(redactProxyUrl('http://host#frag@x')).toBe('http://host#frag@x');
    expect(redactProxyUrl('http://host/path?query=a@b#frag@c')).toBe(
      'http://host/path?query=a@b#frag@c',
    );
  });

  it('redacts userinfo while keeping @ in the path, query and fragment', () => {
    expect(
      redactProxyUrl('http://user:pass@host:8080/pa@th?x=a@b#fr@g'),
    ).toBe('http://***@host:8080/pa@th?x=a@b#fr@g');
    expect(redactProxyUrl('user:pass@host:8080/pa@th')).toBe(
      '***@host:8080/pa@th',
    );
  });

  it('redacts credentials from text without touching @ outside the authority', () => {
    const proxy = 'http://bot:secret@proxy.example.com:8080';
    const text = `via ${proxy} then http://other.example/pa@th?x=a@b`;

    const redacted = redactProxyCredentials(text, proxy);

    expect(redacted).not.toContain('secret');
    expect(redacted).toContain('http://***@proxy.example.com:8080');
    expect(redacted).toContain('http://other.example/pa@th?x=a@b');
  });

  it('redacts the configured proxy wherever it appears in text', () => {
    const proxy = 'http://user:p@ss.*+@proxy.example.com:8080';
    const text =
      `ERROR: unable to connect via proxy ${proxy}\n` +
      `caused by ConnectTimeoutError (proxy ${proxy})`;

    const redacted = redactProxyCredentials(text, proxy);

    expect(redacted).not.toContain('user');
    expect(redacted).not.toContain('p@ss.*+');
    expect(redacted).toContain('http://***@proxy.example.com:8080');
  });

  it('redacts userinfo echoes that drop the scheme', () => {
    const proxy = 'http://bot:secret@proxy.example.com:8080';

    const redacted = redactProxyCredentials(
      'auth failed for bot:secret@proxy.example.com:8080',
      proxy,
    );

    expect(redacted).not.toContain('secret');
    expect(redacted).toContain('***@proxy.example.com:8080');
  });

  it('returns text unchanged without a proxy', () => {
    const text = 'ERROR: [youtube] abc: Video unavailable';

    expect(redactProxyCredentials(text, undefined)).toBe(text);
    expect(redactProxyCredentials(text, '')).toBe(text);
  });

  itPosix('execYtDlp failure messages never carry proxy credentials', async () => {
    // Real launcher, fake executable: stderr echoes the proxy URL the way
    // yt-dlp does, and the tail in the failure must come out redacted.
    const fsExtra = jest.requireActual('fs-extra') as typeof fs;
    const proxy = 'http://bot:hunter2@proxy.example.com:8080';
    const service = createService({
      TERMUX_PREFIX: undefined,
      YTDLP_PROXY: proxy,
    });
    const script = path.join(
      os.tmpdir(),
      `sonic-fake-ytdlp-proxy-${Date.now()}-${process.pid}.sh`,
    );
    fsExtra.writeFileSync(
      script,
      '#!/bin/sh\n' +
        `echo "ERROR: unable to download via ${proxy}" >&2\n` +
        'exit 1\n',
    );
    fsExtra.chmodSync(script, 0o755);
    (service as any).ytDlpWrap = { getBinaryPath: () => script };
    try {
      const err = await (service as any).execYtDlp(['dummy-arg']).then(
        () => null,
        (e: Error) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('yt-dlp failed (code 1)');
      expect(err.message).not.toContain('hunter2');
      expect(err.message).not.toContain('bot:hunter2');
      expect(err.message).toContain('http://***@proxy.example.com:8080');
    } finally {
      await fsExtra.remove(script).catch(() => {});
    }
  });

  itPosix('execYtDlp redacts credentials when the tail cut lands inside userinfo', async () => {
    // Padding sized so an 8192-char raw tail would start inside the
    // userinfo ('nter2@...'); redaction must run before that slice.
    const fsExtra = jest.requireActual('fs-extra') as typeof fs;
    const proxy = 'http://bot:hunter2@proxy.example.com:8080';
    const padding = 'x'.repeat(8192 - (proxy.length - 13));
    const service = createService({
      TERMUX_PREFIX: undefined,
      YTDLP_PROXY: proxy,
    });
    const script = path.join(
      os.tmpdir(),
      `sonic-fake-ytdlp-tailcut-${Date.now()}-${process.pid}.sh`,
    );
    fsExtra.writeFileSync(
      script,
      '#!/bin/sh\n' +
        `printf '%s' '${padding}${proxy}' >&2\n` +
        'exit 1\n',
    );
    fsExtra.chmodSync(script, 0o755);
    (service as any).ytDlpWrap = { getBinaryPath: () => script };
    try {
      const err = await (service as any).execYtDlp(['dummy-arg']).then(
        () => null,
        (e: Error) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toContain('hunter2');
      expect(err.message).not.toContain('nter2');
      expect(err.message).toContain('http://***@proxy.example.com:8080');
    } finally {
      await fsExtra.remove(script).catch(() => {});
    }
  });
});

describe('downloadAudio yt-dlp auth integration', () => {
  const fsExtra = jest.requireActual('fs-extra') as typeof fs;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function authService(config: Record<string, string | undefined>) {
    const configService = {
      get: (key: string) => config[key],
    } as unknown as ConfigService;
    const r2Service = {
      uploadFileBuffer: jest.fn().mockResolvedValue('songs/x.m4a'),
    } as unknown as R2Service;
    return new SongFilesService(r2Service, configService);
  }

  function mockPipeline(service: SongFilesService) {
    const execYtDlp = jest
      .spyOn(service as any, 'execYtDlp')
      .mockImplementation(async (args: string[]) => {
        const tempBase = args[args.indexOf('-o') + 1] as string;
        fsExtra.writeFileSync(`${tempBase}.m4a`, 'downloaded-bytes');
      });
    jest
      .spyOn(service as any, 'extractDurationInSeconds')
      .mockResolvedValue(120);
    jest
      .spyOn(service as any, 'applyFaststart')
      .mockImplementation(async (_input: string, output: string) => {
        fsExtra.writeFileSync(output, 'faststart-bytes');
      });
    return { execYtDlp };
  }

  it('points --cookies at the staged copy and removes it with the job folder', async () => {
    const videoId = 'cookiestage1';
    const source = path.join(
      os.tmpdir(),
      `sonic-cookie-src-${Date.now()}-${process.pid}.txt`,
    );
    fsExtra.writeFileSync(source, '# cookies\n');
    const service = authService({ YTDLP_COOKIES_PATH: source });
    let seenCopy = '';
    let seenContent = '';
    jest
      .spyOn(service as any, 'execYtDlp')
      .mockImplementation(async (args: string[]) => {
        seenCopy = args[args.indexOf('--cookies') + 1] as string;
        seenContent = fsExtra.readFileSync(seenCopy, 'utf8');
        const tempBase = args[args.indexOf('-o') + 1] as string;
        fsExtra.writeFileSync(`${tempBase}.m4a`, 'downloaded-bytes');
      });
    jest
      .spyOn(service as any, 'extractDurationInSeconds')
      .mockResolvedValue(120);
    jest
      .spyOn(service as any, 'applyFaststart')
      .mockImplementation(async (_input: string, output: string) => {
        fsExtra.writeFileSync(output, 'faststart-bytes');
      });
    try {
      const result = await service.downloadAudio(videoId);

      expect(result.success).toBe(true);
      expect(seenCopy.startsWith(getDownloadTempParent() + path.sep)).toBe(
        true,
      );
      expect(seenCopy.endsWith(STAGED_COOKIES_FILENAME)).toBe(true);
      expect(seenContent).toBe('# cookies\n');
      // Removed with the job folder: neither the copy nor the folder survives.
      expect(fsExtra.existsSync(seenCopy)).toBe(false);
      const parent = getDownloadTempParent();
      const leftovers = fsExtra.existsSync(parent)
        ? fsExtra
            .readdirSync(parent)
            .filter((entry) => entry.startsWith(`job-${videoId}-`))
        : [];
      expect(leftovers).toEqual([]);
    } finally {
      await fsExtra.remove(source).catch(() => {});
    }
  });

  it('proceeds without cookies when the configured file is missing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const videoId = 'cookiemiss1';
    const service = authService({
      YTDLP_COOKIES_PATH: path.join(
        os.tmpdir(),
        `sonic-cookie-gone-${Date.now()}-${process.pid}.txt`,
      ),
    });
    const { execYtDlp } = mockPipeline(service);

    const result = await service.downloadAudio(videoId);

    expect(result.success).toBe(true);
    const args = execYtDlp.mock.calls[0][0] as string[];
    expect(args).not.toContain('--cookies');
    expect(warn).toHaveBeenCalled();
  });

  it('forwards --proxy to yt-dlp during downloadAudio', async () => {
    jest.spyOn(console, 'warn').mockImplementation();
    const videoId = 'proxypass1';
    const proxy = 'http://u:p@proxy.example.com:8080';
    const service = authService({
      YTDLP_PROXY: proxy,
      YTDLP_COOKIES_PATH: path.join(
        os.tmpdir(),
        `sonic-cookie-gone-${Date.now()}-${process.pid}.txt`,
      ),
    });
    const { execYtDlp } = mockPipeline(service);

    await service.downloadAudio(videoId);

    const args = execYtDlp.mock.calls[0][0] as string[];
    expect(args[args.indexOf('--proxy') + 1]).toBe(proxy);
  });

  it('keeps unset downloads silent with no auth flags', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    // Hermetic unset+missing default: the real <cwd>/cookies.txt is absent,
    // but stage through a forced ENOENT so the test cannot depend on cwd.
    jest.spyOn(fsExtra, 'copyFile').mockRejectedValue(
      Object.assign(new Error('missing'), { code: 'ENOENT' }) as never,
    );
    const videoId = 'unsetparity1';
    const service = authService({});
    const { execYtDlp } = mockPipeline(service);

    const result = await service.downloadAudio(videoId);

    expect(result.success).toBe(true);
    const args = execYtDlp.mock.calls[0][0] as string[];
    expect(args).not.toContain('--cookies');
    expect(args).not.toContain('--proxy');
    expect(args[0]).toBe(`https://www.youtube.com/watch?v=${videoId}`);
    expect(warn).not.toHaveBeenCalled();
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

  it('spawn failures reject without spawnargs or proxy credentials', async () => {
    const proxy = 'http://bot:hunter2@proxy.example.com:8080';
    const service = createService({ YTDLP_PROXY: proxy });
    (service as any).ytDlpWrap = {
      getBinaryPath: () =>
        path.join(os.tmpdir(), `sonic-no-such-binary-${Date.now()}`),
    };

    const err = await (service as any)
      .execYtDlp(['--proxy', proxy])
      .then(
        () => null,
        (e: Error) => e,
      );

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/ENOENT/);
    expect((err as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect((err as any).spawnargs).toBeUndefined();
    expect(err.message).not.toContain('hunter2');
    expect(err.message).not.toContain('bot:hunter2');
  });

  it('a spawn failure during abort still rejects with the abort error', async () => {
    const { service } = r2ModeService();
    (service as any).ytDlpWrap = {
      getBinaryPath: () =>
        path.join(os.tmpdir(), `sonic-no-such-binary-${Date.now()}`),
    };
    const controller = new AbortController();

    const pending = (service as any).execYtDlp(
      ['dummy-arg'],
      controller.signal,
    );
    // The spawn error fires asynchronously, so the abort always lands first.
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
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
