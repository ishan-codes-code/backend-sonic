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

  it('r2 mode passes through not-found and errors untouched', async () => {
    const { service, r2Service } = createService(undefined);
    r2Service.fileExists.mockResolvedValueOnce(false);
    await expect(service.songFileExists('songs/a.m4a')).resolves.toBe(false);

    const failure = new Error('R2 down');
    r2Service.fileExists.mockRejectedValueOnce(failure);
    await expect(service.songFileExists('songs/a.m4a')).rejects.toBe(failure);
  });
});
