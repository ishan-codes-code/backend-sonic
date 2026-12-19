import { localSongFileExists } from '../../infrastructure/storage/local-storage';
import { SongStreamService } from './song-stream.service';

jest.mock('../../infrastructure/storage/local-storage', () => ({
  localSongFileExists: jest.fn(),
  parseLocalR2Key: jest.fn(),
}));

const services: SongStreamService[] = [];
afterEach(() => {
  while (services.length) services.pop()!.onModuleDestroy();
  jest.clearAllMocks();
});

function createService(storageMode?: string) {
  const r2Service = { fileExists: jest.fn() } as any;
  const configService = {
    get: (key: string) => (key === 'STORAGE_MODE' ? storageMode : undefined),
  } as any;
  const service = new SongStreamService({} as any, r2Service, configService);
  services.push(service);
  return { service, r2Service };
}

describe('SongStreamService.songFileExists', () => {
  it('local mode returns the disk check result and makes no R2 calls', async () => {
    (localSongFileExists as jest.Mock).mockReturnValue(true);
    const { service, r2Service } = createService('local');

    await expect(service.songFileExists('songs/a.m4a')).resolves.toBe(true);
    expect(localSongFileExists).toHaveBeenCalledWith('songs/a.m4a');
    expect(r2Service.fileExists).not.toHaveBeenCalled();
  });

  it('local mode returns false for a missing disk file', async () => {
    (localSongFileExists as jest.Mock).mockReturnValue(false);
    const { service, r2Service } = createService('local');

    await expect(service.songFileExists('songs/missing.m4a')).resolves.toBe(false);
    expect(r2Service.fileExists).not.toHaveBeenCalled();
  });

  it('r2 mode delegates to R2Service.fileExists', async () => {
    const { service, r2Service } = createService('r2');
    r2Service.fileExists.mockResolvedValue(true);

    await expect(service.songFileExists('songs/a.m4a')).resolves.toBe(true);
    expect(r2Service.fileExists).toHaveBeenCalledWith('songs/a.m4a');
    expect(localSongFileExists).not.toHaveBeenCalled();
  });

  it('local mode treats a pending/ placeholder key as missing (real disk check)', async () => {
    const actual = jest.requireActual(
      '../../infrastructure/storage/local-storage',
    ) as any;
    (localSongFileExists as jest.Mock).mockImplementation((key: string) =>
      actual.localSongFileExists(key),
    );
    const { service, r2Service } = createService('local');

    await expect(
      service.songFileExists('pending/abcDEF12345.pending'),
    ).resolves.toBe(false);
    expect(r2Service.fileExists).not.toHaveBeenCalled();
  });

  it('r2 mode delegates the placeholder key to R2 (HeadObject miss = false)', async () => {
    const { service, r2Service } = createService('r2');
    r2Service.fileExists.mockResolvedValue(false);

    await expect(
      service.songFileExists('pending/abcDEF12345.pending'),
    ).resolves.toBe(false);
    expect(r2Service.fileExists).toHaveBeenCalledWith(
      'pending/abcDEF12345.pending',
    );
  });

  it('r2 mode passes through not-found and errors untouched', async () => {
    const { service, r2Service } = createService(undefined);
    r2Service.fileExists.mockResolvedValueOnce(false);
    await expect(service.songFileExists('songs/a.m4a')).resolves.toBe(false);

    const failure = new Error('R2 down');
    r2Service.fileExists.mockRejectedValueOnce(failure);
    await expect(service.songFileExists('songs/a.m4a')).rejects.toBe(failure);
  });

  it('r2 mode forwards the abort signal to R2Service.fileExists', async () => {
    const { service, r2Service } = createService('r2');
    r2Service.fileExists.mockResolvedValue(true);
    const controller = new AbortController();

    await expect(
      service.songFileExists('songs/a.m4a', controller.signal),
    ).resolves.toBe(true);
    expect(r2Service.fileExists).toHaveBeenCalledWith(
      'songs/a.m4a',
      controller.signal,
    );
  });

  it('propagates an abort from the R2 check instead of returning false', async () => {
    const { service, r2Service } = createService('r2');
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    r2Service.fileExists.mockRejectedValue(abort);

    await expect(
      service.songFileExists('songs/a.m4a', new AbortController().signal),
    ).rejects.toBe(abort);
  });

  it('local mode rejects as abort when the signal is already aborted', async () => {
    const { service, r2Service } = createService('local');
    const controller = new AbortController();
    controller.abort();

    const err = await service
      .songFileExists('songs/a.m4a', controller.signal)
      .then(
        () => null,
        (e: any) => e,
      );
    expect((err as any)?.name).toBe('AbortError');
    expect(localSongFileExists).not.toHaveBeenCalled();
    expect(r2Service.fileExists).not.toHaveBeenCalled();
  });
});

describe('SongStreamService.getCachedOrFreshUrl', () => {
  it('caches by r2Key so a swap yields a fresh URL', async () => {
    const { service, r2Service } = createService('r2');
    r2Service.getSignedUrl = jest
      .fn()
      .mockResolvedValueOnce('https://signed/old')
      .mockResolvedValueOnce('https://signed/new');

    await expect(service.getCachedOrFreshUrl('songs/old.m4a')).resolves.toBe(
      'https://signed/old',
    );
    await expect(service.getCachedOrFreshUrl('songs/old.m4a')).resolves.toBe(
      'https://signed/old',
    );
    await expect(service.getCachedOrFreshUrl('songs/new.m4a')).resolves.toBe(
      'https://signed/new',
    );
    expect(r2Service.getSignedUrl).toHaveBeenCalledTimes(2);
    expect(r2Service.getSignedUrl).toHaveBeenCalledWith('songs/new.m4a');
  });
});
