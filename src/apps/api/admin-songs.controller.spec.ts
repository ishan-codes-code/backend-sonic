import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import type * as osType from 'os';
import { join } from 'path';
import { AdminSongsController } from './admin-songs.controller';
import { AdminSongsService } from './admin-songs.service';
import { ApiModule } from './api.module';
import { SetupModule } from './setup.module';
import { WorkerModule } from '../worker/worker.module';
import { SongsModule } from '../../modules/song/songs.module';
import { SongJobsService } from '../../modules/song/song-jobs.service';
import { AdminGuard } from '../../infrastructure/common/guards/admin.guard';
import { JwtAuthGuard } from '../../infrastructure/common/guards/jwt-auth.guard';

// youtubei.js ships ESM only, which jest cannot load; stub it out so the
// transitively imported recommendation module can be instantiated.
jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
}));

const osActual = jest.requireActual('os') as typeof osType;

function configService(mode?: string) {
  return {
    get: (key: string) => (key === 'STORAGE_MODE' ? mode : undefined),
  } as any;
}

function r2ServiceMock() {
  return {
    listKeysWithSizes: jest.fn(),
    deleteFile: jest.fn(),
    listAllKeys: jest.fn(),
    fileExists: jest.fn(),
    getSignedUrl: jest.fn(),
  } as any;
}

function jobsMock(downloading = false) {
  return { isDownloading: jest.fn().mockReturnValue(downloading) } as any;
}

function realJobsService() {
  const httpService = { post: jest.fn(), get: jest.fn() } as any;
  const cfg = {
    get: (key: string) => {
      if (key === 'WORKER_URL') return 'http://worker';
      if (key === 'WORKER_SECRET') return 'secret';
      return undefined;
    },
  } as any;
  return new SongJobsService(httpService, cfg, {} as any, {} as any);
}

function dbMock() {
  const findMany = jest.fn().mockResolvedValue([]);
  const groupBy = jest.fn().mockResolvedValue([]);
  const where = jest.fn().mockReturnValue({ groupBy });
  const from = jest.fn().mockReturnValue({ where });
  const select = jest.fn().mockReturnValue({ from });
  const db: any = {
    query: { songs: { findMany } },
    select,
    insert: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    _mocks: { findMany, groupBy, where, from, select },
  };
  return db;
}

function makeService(opts: {
  mode?: string;
  r2?: any;
  jobs?: any;
  db?: any;
}) {
  const r2 = opts.r2 ?? r2ServiceMock();
  const jobs = opts.jobs ?? jobsMock(false);
  const db = opts.db ?? dbMock();
  const service = new AdminSongsService(
    configService(opts.mode),
    r2,
    jobs,
    db,
  );
  return { service, r2, jobs, db };
}

function songRow(youtubeId: string, overrides: any = {}) {
  return {
    id: `song-${youtubeId}`,
    youtubeId,
    r2Key: `songs/${youtubeId}.m4a`,
    trackName: `Track ${youtubeId}`,
    image: `https://img/${youtubeId}.jpg`,
    artists: [{ artist: { id: `a-${youtubeId}`, name: `Artist ${youtubeId}` } }],
    ...overrides,
  };
}

describe('AdminSongsController route wiring', () => {
  it('routes under admin with JwtAuthGuard then AdminGuard', () => {
    const guards = Reflect.getMetadata(
      '__guards__',
      AdminSongsController,
    ) as unknown[];
    expect(guards).toEqual([JwtAuthGuard, AdminGuard]);
    expect(Reflect.getMetadata('path', AdminSongsController)).toBe('admin');
  });

  it('is registered in ApiModule only, not SetupModule or the worker', () => {
    const apiControllers = Reflect.getMetadata(
      'controllers',
      ApiModule,
    ) as unknown[];
    const setupControllers = Reflect.getMetadata(
      'controllers',
      SetupModule,
    ) as unknown[];
    const workerControllers = Reflect.getMetadata(
      'controllers',
      WorkerModule,
    ) as unknown[];
    expect(apiControllers).toContain(AdminSongsController);
    expect(setupControllers).not.toContain(AdminSongsController);
    expect(workerControllers).not.toContain(AdminSongsController);
  });

  it('uses the shared SongJobsService instance via SongsModule import', () => {
    const apiImports = Reflect.getMetadata('imports', ApiModule) as unknown[];
    const apiProviders = Reflect.getMetadata(
      'providers',
      ApiModule,
    ) as unknown[];
    const songsExports = Reflect.getMetadata(
      'exports',
      SongsModule,
    ) as unknown[];
    expect(apiImports).toContain(SongsModule);
    expect(apiProviders).toContain(AdminSongsService);
    expect(apiProviders).not.toContain(SongJobsService);
    expect(songsExports).toContain(SongJobsService);
    const paramTypes = Reflect.getMetadata(
      'design:paramtypes',
      AdminSongsService,
    ) as unknown[];
    expect(paramTypes).toContain(SongJobsService);
  });

  it('rejects requests without login with 401 and non-admin with 403', () => {
    const guard = new AdminGuard();
    const ctx = (user: unknown) =>
      ({
        switchToHttp: () => ({ getRequest: () => ({ user }) }),
      }) as any;
    expect(() => guard.canActivate(ctx(undefined))).toThrow(
      expect.objectContaining({ status: 401 }),
    );
    for (const user of [{ role: 'user' }, { role: 'x' }, {}]) {
      expect(() => guard.canActivate(ctx(user))).toThrow(
        expect.objectContaining({ status: 403 }),
      );
    }
    expect(guard.canActivate(ctx({ role: 'admin' }))).toBe(true);
  });

  it('delegates to the service', async () => {
    const service = {
      listSongs: jest.fn().mockResolvedValue({ mode: 'r2' }),
      deleteSong: jest.fn().mockResolvedValue({ deleted: true }),
    } as any;
    const controller = new AdminSongsController(service);
    await controller.listSongs();
    await controller.deleteSong('abc123');
    expect(service.listSongs).toHaveBeenCalledTimes(1);
    expect(service.deleteSong).toHaveBeenCalledWith('abc123');
  });
});

describe('GET /admin/songs local mode', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sonic-admin-songs-'));
    jest.spyOn(osActual, 'homedir').mockReturnValue(home);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  function songsDir() {
    const dir = join(home, 'songs');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it('lists files with DB enrichment, sorted by size desc then youtubeId', async () => {
    const dir = songsDir();
    writeFileSync(join(dir, 'aaa.m4a'), 'x'.repeat(100));
    writeFileSync(join(dir, 'bbb.m4a'), 'x'.repeat(300));
    writeFileSync(join(dir, 'ccc.m4a'), 'x'.repeat(300));
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([
      songRow('aaa', {
        artists: [
          { artist: { id: 'a1', name: 'Second' } },
          { artist: { id: 'a2', name: 'First' } },
        ],
      }),
      songRow('bbb'),
      songRow('ccc', { trackName: 'C Title', image: null }),
    ]);
    db._mocks.groupBy.mockResolvedValue([
      {
        songId: 'song-bbb',
        lastPlayed: new Date('2024-06-15T12:00:00.000Z'),
      },
    ]);
    const { service, r2 } = makeService({ mode: 'local', db });

    const res = await service.listSongs();

    expect(res.mode).toBe('local');
    expect(res.totalCount).toBe(3);
    expect(res.totalBytes).toBe(700);
    expect(res.songs.map((s: any) => s.youtubeId)).toEqual([
      'bbb',
      'ccc',
      'aaa',
    ]);
    expect(res.songs[0]).toEqual({
      youtubeId: 'bbb',
      songId: 'song-bbb',
      title: 'Track bbb',
      artists: ['Artist bbb'],
      image: 'https://img/bbb.jpg',
      sizeBytes: 300,
      lastPlayedAt: '2024-06-15T12:00:00.000Z',
    });
    expect(res.songs[1].lastPlayedAt).toBeNull();
    expect(res.songs[2].artists).toEqual(['Second', 'First']);
    expect(r2.listKeysWithSizes).not.toHaveBeenCalled();
    expect(r2.listAllKeys).not.toHaveBeenCalled();
    expect(r2.fileExists).not.toHaveBeenCalled();
  });

  it('ignores non-song keys, symlinks, and directories', async () => {
    const dir = songsDir();
    writeFileSync(join(dir, 'good123.m4a'), 'audio-bytes');
    writeFileSync(join(dir, 'notes.txt'), 'keep');
    writeFileSync(join(dir, 'track.mp3'), 'nope');
    writeFileSync(join(dir, '.tmpfile.tmp'), 'tmp');
    mkdirSync(join(dir, 'dir1234.m4a'));
    symlinkSync(join(dir, 'good123.m4a'), join(dir, 'link1234567.m4a'));
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([songRow('good123')]);
    const { service } = makeService({ mode: 'local', db });

    const res = await service.listSongs();

    expect(res.totalCount).toBe(1);
    expect(res.songs[0].youtubeId).toBe('good123');
    expect(res.totalBytes).toBe('audio-bytes'.length);
  });

  it('returns unknown files with nulls and skips rows without files', async () => {
    const dir = songsDir();
    writeFileSync(join(dir, 'known1.m4a'), 'aaaa');
    writeFileSync(join(dir, 'orphan1.m4a'), 'bb');
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([
      songRow('known1'),
      songRow('ghost999', { r2Key: 'songs/ghost999.m4a' }),
    ]);
    const { service } = makeService({ mode: 'local', db });

    const res = await service.listSongs();

    expect(res.totalCount).toBe(2);
    const orphan = res.songs.find((s: any) => s.youtubeId === 'orphan1');
    expect(orphan).toEqual({
      youtubeId: 'orphan1',
      songId: null,
      title: null,
      artists: [],
      image: null,
      sizeBytes: 2,
      lastPlayedAt: null,
    });
    expect(res.songs.find((s: any) => s.youtubeId === 'ghost999')).toBeUndefined();
  });

  it('skips DB queries when there are no files', async () => {
    songsDir();
    const db = dbMock();
    const { service, r2 } = makeService({ mode: 'local', db });

    const res = await service.listSongs();

    expect(res).toEqual({ mode: 'local', totalCount: 0, totalBytes: 0, songs: [] });
    expect(db._mocks.findMany).not.toHaveBeenCalled();
    expect(db._mocks.select).not.toHaveBeenCalled();
    expect(r2.listKeysWithSizes).not.toHaveBeenCalled();
  });

  it('skips a file that disappears during listing', async () => {
    const dir = songsDir();
    writeFileSync(join(dir, 'real123.m4a'), 'data');
    const fsActual = jest.requireActual('fs') as typeof import('fs');
    const readdirSpy = jest
      .spyOn(fsActual, 'readdirSync')
      .mockReturnValue(['real123.m4a', 'ghost1234567.m4a'] as any);
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([songRow('real123')]);
    const { service } = makeService({ mode: 'local', db });

    const res = await service.listSongs();

    expect(readdirSpy).toHaveBeenCalled();
    expect(res.totalCount).toBe(1);
    expect(res.songs[0].youtubeId).toBe('real123');
  });

  it.each(['missing dir', 'symlink dir', 'blocking file'])(
    'returns 503 for an unsafe, missing, or unreadable folder (%s)',
    async (kind) => {
      if (kind === 'symlink dir') {
        const outside = mkdtempSync(join(tmpdir(), 'sonic-outside-'));
        try {
          symlinkSync(outside, join(home, 'songs'));
          const { service } = makeService({ mode: 'local' });
          const err = await service.listSongs().catch((e: any) => e);
          expect(err.status).toBe(503);
          expect(String(err.message)).not.toMatch(/symlink|outside/i);
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
        return;
      }
      if (kind === 'blocking file') {
        writeFileSync(join(home, 'songs'), 'blocking');
      }
      const { service } = makeService({ mode: 'local' });
      const err = await service.listSongs().catch((e: any) => e);
      expect(err.status).toBe(503);
    },
  );

  it('returns 503 without details when the folder is unreadable', async () => {
    songsDir();
    const fsActual = jest.requireActual('fs') as typeof import('fs');
    jest.spyOn(fsActual, 'readdirSync').mockImplementation(() => {
      throw new Error('EACCES secret-disk-failure');
    });
    const { service } = makeService({ mode: 'local' });

    const err = await service.listSongs().catch((e: any) => e);

    expect(err.status).toBe(503);
    expect(String(err.message)).not.toMatch(/EACCES|secret-disk-failure/);
  });

  it('returns 503 on DB failure and never unknown files', async () => {
    const dir = songsDir();
    writeFileSync(join(dir, 'aaa.m4a'), 'data');
    const db = dbMock();
    db._mocks.findMany.mockRejectedValue(new Error('db-secret-down'));
    const { service } = makeService({ mode: 'local', db });

    const err = await service.listSongs().catch((e: any) => e);

    expect(err.status).toBe(503);
    expect(String(err.message)).not.toMatch(/db-secret-down/);
  });

  it('returns 503 when last-played lookup fails', async () => {
    const dir = songsDir();
    writeFileSync(join(dir, 'aaa.m4a'), 'data');
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([songRow('aaa')]);
    db._mocks.groupBy.mockRejectedValue(new Error('history-down'));
    const { service } = makeService({ mode: 'local', db });

    const err = await service.listSongs().catch((e: any) => e);

    expect(err.status).toBe(503);
    expect(String(err.message)).not.toMatch(/history-down/);
  });

  it('batches song rows over 500 with no per-song queries', async () => {
    const dir = songsDir();
    const count = 1200;
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = `batch${String(i).padStart(4, '0')}`;
      ids.push(id);
      writeFileSync(join(dir, `${id}.m4a`), 'x');
    }
    const allRows = ids.map((id) => songRow(id));
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue(allRows);
    db._mocks.groupBy.mockResolvedValue([]);
    const { service } = makeService({ mode: 'local', db });

    const res = await service.listSongs();

    expect(res.totalCount).toBe(count);
    expect(db._mocks.findMany).toHaveBeenCalledTimes(3);
    expect(db._mocks.groupBy).toHaveBeenCalledTimes(3);
  });

  it('uses 500-row batches at the boundaries', async () => {
    for (const [count, calls] of [
      [501, 2],
      [1000, 2],
      [1001, 3],
    ] as Array<[number, number]>) {
      jest.restoreAllMocks();
      jest.spyOn(osActual, 'homedir').mockReturnValue(home);
      const runDir = mkdtempSync(join(tmpdir(), 'sonic-batch-'));
      const prevHome = home;
      (osActual.homedir as jest.Mock).mockReturnValue(runDir);
      try {
        mkdirSync(join(runDir, 'songs'), { recursive: true });
        const ids: string[] = [];
        for (let i = 0; i < count; i++) {
          const id = `b${String(i).padStart(5, '0')}`;
          ids.push(id);
          writeFileSync(join(runDir, 'songs', `${id}.m4a`), 'x');
        }
        const db = dbMock();
        db._mocks.findMany.mockResolvedValue(ids.map((id) => songRow(id)));
        const { service } = makeService({ mode: 'local', db });
        await service.listSongs();
        expect(db._mocks.findMany).toHaveBeenCalledTimes(calls);
      } finally {
        rmSync(runDir, { recursive: true, force: true });
        (osActual.homedir as jest.Mock).mockReturnValue(prevHome);
      }
    }
  });

  it('formats last played as UTC ISO with nulls preserved', async () => {
    const dir = songsDir();
    writeFileSync(join(dir, 'played1.m4a'), 'a');
    writeFileSync(join(dir, 'never1.m4a'), 'bb');
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([
      songRow('played1'),
      songRow('never1'),
    ]);
    db._mocks.groupBy.mockResolvedValue([
      {
        songId: 'song-played1',
        lastPlayed: new Date('2024-01-02T03:04:05.000Z'),
      },
    ]);
    const { service } = makeService({ mode: 'local', db });

    const res = await service.listSongs();

    const played = res.songs.find((s: any) => s.youtubeId === 'played1');
    const never = res.songs.find((s: any) => s.youtubeId === 'never1');
    expect(played.lastPlayedAt).toBe('2024-01-02T03:04:05.000Z');
    expect(never.lastPlayedAt).toBeNull();
  });

  it('does not shift last played with the server timezone', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const dir = songsDir();
      writeFileSync(join(dir, 'tzcheck1.m4a'), 'a');
      const db = dbMock();
      db._mocks.findMany.mockResolvedValue([songRow('tzcheck1')]);
      db._mocks.groupBy.mockResolvedValue([
        {
          songId: 'song-tzcheck1',
          lastPlayed: new Date('2024-01-01T00:00:00.000Z'),
        },
      ]);
      const { service } = makeService({ mode: 'local', db });

      const res = await service.listSongs();

      expect(res.songs[0].lastPlayedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(res.songs[0].lastPlayedAt).not.toContain('GMT');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('interprets zone-less timestamps as UTC', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const dir = songsDir();
      writeFileSync(join(dir, 'zoneless1.m4a'), 'a');
      const db = dbMock();
      db._mocks.findMany.mockResolvedValue([songRow('zoneless1')]);
      db._mocks.groupBy.mockResolvedValue([
        { songId: 'song-zoneless1', lastPlayed: '2024-01-01 12:00:00' },
      ]);
      const { service } = makeService({ mode: 'local', db });

      const res = await service.listSongs();

      expect(res.songs[0].lastPlayedAt).toBe('2024-01-01T12:00:00.000Z');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });
});

describe('GET /admin/songs r2 mode', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sonic-admin-r2-'));
    jest.spyOn(osActual, 'homedir').mockReturnValue(home);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it('lists R2 keys with sizes, ignoring non-song keys', async () => {
    const r2 = r2ServiceMock();
    r2.listKeysWithSizes.mockResolvedValue([
      { key: 'songs/aaa.m4a', size: 100 },
      { key: 'songs/bbb.m4a', size: 500 },
      { key: 'other/file.m4a', size: 9999 },
      { key: 'songs/bad.mp3', size: 50 },
      { key: 'songs/../evil.m4a', size: 10 },
      { key: 'songs/a/b.m4a', size: 10 },
      { key: 'songs/.m4a', size: 10 },
      { key: '', size: 5 },
    ]);
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([songRow('aaa'), songRow('bbb')]);
    const { service } = makeService({ mode: 'r2', r2, db });

    const res = await service.listSongs();

    expect(r2.listKeysWithSizes).toHaveBeenCalledTimes(1);
    expect(r2.listKeysWithSizes).toHaveBeenCalledWith('songs/');
    expect(r2.fileExists).not.toHaveBeenCalled();
    expect(r2.getSignedUrl).not.toHaveBeenCalled();
    expect(res.mode).toBe('r2');
    expect(res.totalCount).toBe(2);
    expect(res.totalBytes).toBe(600);
    expect(res.songs.map((s: any) => s.youtubeId)).toEqual(['bbb', 'aaa']);
  });

  it('treats a missing STORAGE_MODE as r2 like SongStreamService', async () => {
    const r2 = r2ServiceMock();
    r2.listKeysWithSizes.mockResolvedValue([
      { key: 'songs/aaa.m4a', size: 10 },
    ]);
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([songRow('aaa')]);
    const { service } = makeService({ mode: undefined, r2, db });

    const res = await service.listSongs();

    expect(res.mode).toBe('r2');
    expect(r2.listKeysWithSizes).toHaveBeenCalledTimes(1);
  });

  it('returns unknown R2 files with nulls and skips rows without files', async () => {
    const r2 = r2ServiceMock();
    r2.listKeysWithSizes.mockResolvedValue([
      { key: 'songs/known1.m4a', size: 40 },
      { key: 'songs/orphan9.m4a', size: 20 },
    ]);
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([
      songRow('known1'),
      songRow('ghost1', { r2Key: 'songs/ghost1.m4a' }),
    ]);
    const { service } = makeService({ mode: 'r2', r2, db });

    const res = await service.listSongs();

    expect(res.totalCount).toBe(2);
    const orphan = res.songs.find((s: any) => s.youtubeId === 'orphan9');
    expect(orphan?.songId).toBeNull();
    expect(orphan?.artists).toEqual([]);
    expect(
      res.songs.find((s: any) => s.youtubeId === 'ghost1'),
    ).toBeUndefined();
  });

  it('skips DB queries when R2 has no song files', async () => {
    const r2 = r2ServiceMock();
    r2.listKeysWithSizes.mockResolvedValue([
      { key: 'other/a.m4a', size: 10 },
      { key: 'songs/bad.mp3', size: 10 },
    ]);
    const db = dbMock();
    const { service } = makeService({ mode: 'r2', r2, db });

    const res = await service.listSongs();

    expect(res).toEqual({
      mode: 'r2',
      totalCount: 0,
      totalBytes: 0,
      songs: [],
    });
    expect(db._mocks.findMany).not.toHaveBeenCalled();
    expect(db._mocks.select).not.toHaveBeenCalled();
  });

  it('makes no local FS calls in r2 mode', async () => {
    const fsActual = jest.requireActual('fs') as typeof import('fs');
    const readdirSpy = jest.spyOn(fsActual, 'readdirSync');
    const r2 = r2ServiceMock();
    r2.listKeysWithSizes.mockResolvedValue([
      { key: 'songs/aaa.m4a', size: 10 },
    ]);
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue([songRow('aaa')]);
    const { service } = makeService({ mode: 'r2', r2, db });

    await service.listSongs();

    expect(readdirSpy).not.toHaveBeenCalled();
  });

  it('returns 503 with a safe message when R2 listing fails', async () => {
    const r2 = r2ServiceMock();
    r2.listKeysWithSizes.mockRejectedValue(
      new Error('R2-secret-500 bucket=test-bucket'),
    );
    const db = dbMock();
    const { service } = makeService({ mode: 'r2', r2, db });

    const err = await service.listSongs().catch((e: any) => e);

    expect(err.status).toBe(503);
    expect(String(err.message)).not.toMatch(/R2-secret|test-bucket/);
    expect(db._mocks.findMany).not.toHaveBeenCalled();
  });

  it('returns 503 on DB failure in r2 mode', async () => {
    const r2 = r2ServiceMock();
    r2.listKeysWithSizes.mockResolvedValue([
      { key: 'songs/aaa.m4a', size: 10 },
    ]);
    const db = dbMock();
    db._mocks.findMany.mockRejectedValue(new Error('db-down'));
    const { service } = makeService({ mode: 'r2', r2, db });

    const err = await service.listSongs().catch((e: any) => e);

    expect(err.status).toBe(503);
    expect(String(err.message)).not.toMatch(/db-down/);
  });

  it('batches r2 rows over 500', async () => {
    const r2 = r2ServiceMock();
    const count = 750;
    const ids: string[] = [];
    const entries: Array<{ key: string; size: number }> = [];
    for (let i = 0; i < count; i++) {
      const id = `r2b${String(i).padStart(4, '0')}`;
      ids.push(id);
      entries.push({ key: `songs/${id}.m4a`, size: 5 });
    }
    r2.listKeysWithSizes.mockResolvedValue(entries);
    const db = dbMock();
    db._mocks.findMany.mockResolvedValue(ids.map((id) => songRow(id)));
    const { service } = makeService({ mode: 'r2', r2, db });

    const res = await service.listSongs();

    expect(res.totalCount).toBe(count);
    expect(db._mocks.findMany).toHaveBeenCalledTimes(2);
    expect(db._mocks.groupBy).toHaveBeenCalledTimes(2);
  });
});

describe('SongJobsService.isDownloading', () => {
  it('is true for pending and busy, false otherwise, without changing state', () => {
    const service = realJobsService();
    const data: any = {
      youtubeId: 'pend1',
      trackName: 'T',
      artistName: 'A',
      youtubeTitle: 'T',
      normalizedTrackName: 't',
      normalizedArtistName: 'a',
    };
    (service as any).pendingJobs.set('pend1', data);
    const busyData: any = { ...data, youtubeId: 'busy1' };
    const busyInfo = {
      data: busyData,
      retryAfter: 15,
      expiresAt: Date.now() + 15000,
      workerFetchStatus: false,
    };
    (service as any).busyJobs.set('busy1', busyInfo);
    const before = JSON.stringify({
      pending: [...(service as any).pendingJobs.keys()],
      busy: [...(service as any).busyJobs.keys()],
      expiresAt: busyInfo.expiresAt,
      workerFetchStatus: busyInfo.workerFetchStatus,
    });

    expect(service.isDownloading('pend1')).toBe(true);
    expect(service.isDownloading('busy1')).toBe(true);
    expect(service.isDownloading('other1')).toBe(false);

    const after = JSON.stringify({
      pending: [...(service as any).pendingJobs.keys()],
      busy: [...(service as any).busyJobs.keys()],
      expiresAt: busyInfo.expiresAt,
      workerFetchStatus: busyInfo.workerFetchStatus,
    });
    expect(after).toBe(before);
  });
});

describe('DELETE /admin/songs/:youtubeId', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sonic-admin-del-'));
    jest.spyOn(osActual, 'homedir').mockReturnValue(home);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  function songsDir() {
    const dir = join(home, 'songs');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it.each([
    '',
    '../x',
    'a/b',
    'x.m4a',
    'songs/abc',
    'a'.repeat(65),
    'bad id',
  ])('rejects invalid id %p with 400 and deletes nothing', async (id) => {
    const dir = songsDir();
    writeFileSync(join(dir, 'keep1.m4a'), 'keep');
    const r2 = r2ServiceMock();
    const db = dbMock();
    const { service } = makeService({ mode: 'local', r2, db });

    const err = await service.deleteSong(id).catch((e: any) => e);

    expect(err.status).toBe(400);
    expect(r2.deleteFile).not.toHaveBeenCalled();
    expect(db._mocks.select).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual(['keep1.m4a']);
  });

  it('returns 409 while the song is pending without changing job state', async () => {
    songsDir();
    const jobs = realJobsService();
    (jobs as any).pendingJobs.set('pend9', { youtubeId: 'pend9' } as any);
    const r2 = r2ServiceMock();
    const db = dbMock();
    const { service } = makeService({ mode: 'local', r2, jobs, db });

    const err = await service.deleteSong('pend9').catch((e: any) => e);

    expect(err.status).toBe(409);
    expect(err.message).toBe('This song is downloading. Try again shortly.');
    expect((jobs as any).pendingJobs.has('pend9')).toBe(true);
    expect(r2.deleteFile).not.toHaveBeenCalled();
    expect(db._mocks.select).not.toHaveBeenCalled();
  });

  it('returns 409 while the song is busy without changing job state', async () => {
    songsDir();
    const jobs = realJobsService();
    const info = {
      data: { youtubeId: 'busy9' } as any,
      retryAfter: 15,
      expiresAt: Date.now() + 15000,
      workerFetchStatus: false,
    };
    (jobs as any).busyJobs.set('busy9', info);
    const r2 = r2ServiceMock();
    const db = dbMock();
    const { service } = makeService({ mode: 'r2', r2, jobs, db });

    const err = await service.deleteSong('busy9').catch((e: any) => e);

    expect(err.status).toBe(409);
    expect(err.message).toBe('This song is downloading. Try again shortly.');
    expect((jobs as any).busyJobs.get('busy9')).toBe(info);
    expect(info.workerFetchStatus).toBe(false);
    expect(r2.deleteFile).not.toHaveBeenCalled();
  });

  it('deletes a local regular file and makes no DB calls', async () => {
    const dir = songsDir();
    writeFileSync(join(dir, 'del1.m4a'), 'audio');
    writeFileSync(join(dir, 'keep1.m4a'), 'keep');
    const r2 = r2ServiceMock();
    const db = dbMock();
    const { service } = makeService({ mode: 'local', r2, db });

    const res = await service.deleteSong('del1');

    expect(res).toEqual({ deleted: true, youtubeId: 'del1' });
    expect(readdirSync(dir).sort()).toEqual(['keep1.m4a']);
    expect(r2.deleteFile).not.toHaveBeenCalled();
    expect(r2.listKeysWithSizes).not.toHaveBeenCalled();
    expect(db._mocks.findMany).not.toHaveBeenCalled();
    expect(db._mocks.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('treats an already-missing local file as success', async () => {
    songsDir();
    const db = dbMock();
    const { service } = makeService({ mode: 'local', db });

    const res = await service.deleteSong('missing1');

    expect(res).toEqual({ deleted: true, youtubeId: 'missing1' });
    expect(db._mocks.select).not.toHaveBeenCalled();
  });

  it('refuses a symlink or directory with 503 and leaves it alone', async () => {
    const dir = songsDir();
    writeFileSync(join(dir, 'real1.m4a'), 'real');
    symlinkSync(join(dir, 'real1.m4a'), join(dir, 'linkdel1.m4a'));
    mkdirSync(join(dir, 'dirdel1.m4a'));
    const { service } = makeService({ mode: 'local' });

    for (const id of ['linkdel1', 'dirdel1']) {
      const err = await service.deleteSong(id).catch((e: any) => e);
      expect(err.status).toBe(503);
    }
    expect(readdirSync(dir).sort()).toEqual([
      'dirdel1.m4a',
      'linkdel1.m4a',
      'real1.m4a',
    ]);
  });

  it.each(['missing dir', 'symlink dir'])(
    'returns 503 for an unsafe or missing folder on delete (%s)',
    async (kind) => {
      if (kind === 'symlink dir') {
        const outside = mkdtempSync(join(tmpdir(), 'sonic-outside-'));
        try {
          symlinkSync(outside, join(home, 'songs'));
          const { service } = makeService({ mode: 'local' });
          const err = await service.deleteSong('any1').catch((e: any) => e);
          expect(err.status).toBe(503);
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
        return;
      }
      const { service } = makeService({ mode: 'local' });
      const err = await service.deleteSong('any1').catch((e: any) => e);
      expect(err.status).toBe(503);
    },
  );

  it('deletes one R2 key built on the server and makes no DB calls', async () => {
    const r2 = r2ServiceMock();
    r2.deleteFile.mockResolvedValue(undefined);
    const db = dbMock();
    const { service } = makeService({ mode: 'r2', r2, db });

    const res = await service.deleteSong('r2del1');

    expect(res).toEqual({ deleted: true, youtubeId: 'r2del1' });
    expect(r2.deleteFile).toHaveBeenCalledTimes(1);
    expect(r2.deleteFile).toHaveBeenCalledWith('songs/r2del1.m4a');
    expect(db._mocks.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('treats an already-missing R2 file as success', async () => {
    const r2 = r2ServiceMock();
    r2.deleteFile.mockResolvedValue(undefined);
    const { service } = makeService({ mode: 'r2', r2 });

    const res = await service.deleteSong('gone1');

    expect(res).toEqual({ deleted: true, youtubeId: 'gone1' });
  });

  it('returns 503 with a safe message when R2 delete fails', async () => {
    const r2 = r2ServiceMock();
    r2.deleteFile.mockRejectedValue(new Error('R2-delete-secret'));
    const { service } = makeService({ mode: 'r2', r2 });

    const err = await service.deleteSong('fail1').catch((e: any) => e);

    expect(err.status).toBe(503);
    expect(String(err.message)).not.toMatch(/R2-delete-secret/);
  });
});
