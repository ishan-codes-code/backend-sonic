import { HttpStatus } from '@nestjs/common';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { localSongFileExists } from '../../infrastructure/storage/local-storage';
import { SongStreamService } from './song-stream.service';
import {
  DOWNLOAD_FAILED_GENERAL,
  DOWNLOAD_FAILED_TIMEOUT,
  DOWNLOAD_FAILED_UNAVAILABLE,
} from './song-job.constants';
import {
  isUniqueViolation,
  SongProcessorService,
} from './song-processor.service';

jest.mock('../../infrastructure/storage/local-storage', () => ({
  localSongFileExists: jest.fn(),
  parseLocalR2Key: jest.fn(),
}));

const streamServices: SongStreamService[] = [];
afterEach(() => {
  while (streamServices.length) streamServices.pop()!.onModuleDestroy();
});

function createService(deps: {
  findByYoutubeId?: jest.Mock;
  findById?: jest.Mock;
  songFileExists?: jest.Mock;
  downloadAudio?: jest.Mock;
  deleteAudio?: jest.Mock;
  create?: jest.Mock;
  updateR2Key?: jest.Mock;
  replaceAudio?: jest.Mock;
  countByR2Key?: jest.Mock;
  linkArtistsToSong?: jest.Mock;
}) {
  const songFilesService = {
    downloadAudio:
      deps.downloadAudio ?? jest.fn().mockResolvedValue({ success: true }),
    deleteAudio: deps.deleteAudio ?? jest.fn().mockResolvedValue(undefined),
  };
  const songCatalogService = {
    findByYoutubeId: deps.findByYoutubeId ?? jest.fn(),
    findById: deps.findById ?? jest.fn(),
    create: deps.create ?? jest.fn(),
    updateR2Key: deps.updateR2Key ?? jest.fn(),
    replaceAudio: deps.replaceAudio ?? jest.fn(),
    countByR2Key: deps.countByR2Key ?? jest.fn().mockResolvedValue(0),
  };
  const songStreamService = {
    songFileExists: deps.songFileExists ?? jest.fn(),
  };
  const artistService = {
    linkArtistsToSong: deps.linkArtistsToSong ?? jest.fn(),
  };
  const service = new SongProcessorService(
    songFilesService as any,
    songCatalogService as any,
    songStreamService as any,
    artistService as any,
  );
  return {
    service,
    songFilesService,
    songCatalogService,
    songStreamService,
    artistService,
  };
}

const JOB = {
  youtubeId: 'vid123',
  trackName: 'Track',
  artistName: 'Artist One, Artist Two',
  normalizedTrackName: 'track',
  normalizedArtistName: 'artist one, artist two',
  youtubeTitle: 'Artist - Track',
  image: null,
  externalId: undefined,
  trackKey: undefined,
};

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('SongProcessorService duplicate handling', () => {
  it('updates the existing row when its content is missing instead of inserting', async () => {
    const existing = {
      id: 'song-id',
      youtubeId: 'vid123',
      r2Key: 'songs/vid123.m4a',
      trackName: 'Track',
    };
    const updated = { ...existing, duration: 200 };
    const {
      service,
      songCatalogService,
      songFilesService,
      artistService,
    } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(existing),
      // Step 1: content missing; final verification: available.
      songFileExists: jest
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      updateR2Key: jest.fn().mockResolvedValue(updated),
    });

    await expect((service as any).processJob(JOB)).resolves.toBeUndefined();

    expect(songFilesService.downloadAudio).toHaveBeenCalledWith('vid123', { signal: undefined });
    expect(songCatalogService.create).not.toHaveBeenCalled();
    expect(songCatalogService.updateR2Key).toHaveBeenCalledWith(
      'vid123',
      'songs/vid123.m4a',
      200,
    );
    expect(artistService.linkArtistsToSong).toHaveBeenCalledWith('song-id', [
      'Artist One',
      'Artist Two',
    ]);
  });

  it('updates the row when a concurrent insert raises a wrapped unique violation', async () => {
    const inserted = { id: 'song-id', youtubeId: 'vid123' };
    const wrapped = new DrizzleQueryError(
      'insert into "songs" ...',
      [],
      pgError('23505', 'duplicate key value violates unique constraint'),
    );
    expect(wrapped.message).not.toContain('duplicate key value');

    const { service, songCatalogService, artistService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
      songFileExists: jest.fn().mockResolvedValue(true),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      create: jest.fn().mockRejectedValue(wrapped),
      updateR2Key: jest.fn().mockResolvedValue(inserted),
    });

    await expect((service as any).processJob(JOB)).resolves.toBeUndefined();

    expect(songCatalogService.create).toHaveBeenCalledTimes(1);
    expect(songCatalogService.updateR2Key).toHaveBeenCalledWith(
      'vid123',
      'songs/vid123.m4a',
      200,
    );
    expect(artistService.linkArtistsToSong).toHaveBeenCalledWith(
      'song-id',
      expect.any(Array),
    );
  });

  it('rethrows database errors that are not unique violations', async () => {
    const wrapped = new DrizzleQueryError(
      'insert into "songs" ...',
      [],
      pgError('23503', 'insert violates foreign key constraint'),
    );
    const { service, songCatalogService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      create: jest.fn().mockRejectedValue(wrapped),
      updateR2Key: jest.fn(),
    });

    await expect((service as any).processJob(JOB)).rejects.toBe(wrapped);
    expect(songCatalogService.updateR2Key).not.toHaveBeenCalled();
  });

  it('skips work when the song content is already available', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
      downloadAudio: jest.fn(),
      create: jest.fn(),
      updateR2Key: jest.fn(),
    });

    await expect((service as any).processJob(JOB)).resolves.toBeUndefined();

    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
    expect(songCatalogService.create).not.toHaveBeenCalled();
    expect(songCatalogService.updateR2Key).not.toHaveBeenCalled();
  });
});

describe('SongProcessorService storage check', () => {
  it('starts no download when the storage check fails', async () => {
    const { service, songFilesService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockRejectedValue(new Error('storage down')),
      downloadAudio: jest.fn(),
    });

    await expect((service as any).processJob(JOB)).rejects.toThrow(
      'storage down',
    );
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });

  it('fails when the file is still missing after upload', async () => {
    const { service } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
      songFileExists: jest.fn().mockResolvedValue(false),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      create: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
    });

    await expect((service as any).processJob(JOB)).rejects.toThrow(
      'missing after upload',
    );
  });
});

describe('SongProcessorService local mode', () => {
  it('downloads when the disk file is missing and makes no R2 calls', async () => {
    (localSongFileExists as jest.Mock)
      .mockReturnValueOnce(false) // already-available check
      .mockReturnValue(true); // final check
    const r2Service = {
      fileExists: jest.fn(),
      listAllKeys: jest.fn(),
      getSignedUrl: jest.fn(),
    } as any;
    const stream = new SongStreamService(
      {} as any,
      r2Service,
      { get: () => 'local' } as any,
    );
    streamServices.push(stream);
    const existing = {
      id: 'song-id',
      youtubeId: 'vid123',
      r2Key: 'songs/vid123.m4a',
    };
    const { service, songFilesService, songCatalogService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(existing),
      downloadAudio: jest.fn().mockResolvedValue({
        success: true,
        r2Key: 'songs/vid123.m4a',
        duration: 200,
      }),
      updateR2Key: jest.fn().mockResolvedValue({ ...existing, duration: 200 }),
    });
    (service as any).songStreamService = stream;

    await expect((service as any).processJob(JOB)).resolves.toBeUndefined();

    expect(songFilesService.downloadAudio).toHaveBeenCalledWith('vid123', { signal: undefined });
    expect(songCatalogService.create).not.toHaveBeenCalled();
    expect(r2Service.fileExists).not.toHaveBeenCalled();
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(r2Service.getSignedUrl).not.toHaveBeenCalled();
  });
});

describe('SongProcessorService retry after failure', () => {
  it('status reports failed until a new job request clears it and queues again', async () => {
    const { service } = createService({
      // Keep the background job quiet: file already exists so it exits early.
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
    });
    (service as any).failedJobs.add('vid123');

    expect(service.getQueueStatus('vid123')).toEqual({ status: 'failed', message: DOWNLOAD_FAILED_GENERAL });

    const res = await service.handle(JOB as any);

    expect(res.status).toBe('active');
    expect(service.getQueueStatus('vid123').status).toBe('active');
  });

  it('does not queue duplicates for active or waiting videos', async () => {
    const { service } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
    });
    const first = await service.handle(JOB as any);
    expect(first.status).toBe('active');

    const again = await service.handle(JOB as any);
    expect(again.status).toBe('active');
    expect((service as any).queue).toHaveLength(1);
  });
});

describe('SongProcessorService conflicting queue operations', () => {
  it('rejects a replace that conflicts with a queued normal job', async () => {
    const { service } = createService({
      // Keep the background job quiet: file already exists so it exits early.
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
    });
    const first = await service.handle(JOB as any);
    expect(first.status).toBe('active');

    const err = await service
      .handle({ ...JOB, replaceSongId: 'song-id-1' } as any)
      .catch((e) => e);

    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((service as any).queue).toHaveLength(1);
  });

  it('rejects a normal job that conflicts with a queued replace', async () => {
    const { service } = createService({
      // Keep the background job quiet: correction already applied.
      findById: jest.fn().mockResolvedValue({
        id: 'song-id-1',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
    });
    const first = await service.handle({
      ...JOB,
      replaceSongId: 'song-id-1',
    } as any);
    expect(first.status).toBe('active');

    const err = await service.handle(JOB as any).catch((e) => e);

    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((service as any).queue).toHaveLength(1);
  });

  it('still merges a repeated replace for the same song', async () => {
    const { service } = createService({
      findById: jest.fn().mockResolvedValue({
        id: 'song-id-1',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
    });
    const job = { ...JOB, replaceSongId: 'song-id-1' } as any;
    const first = await service.handle(job);
    expect(first.status).toBe('active');

    const again = await service.handle({ ...job });
    expect(again.status).toBe('active');
    expect((service as any).queue).toHaveLength(1);
  });
});

describe('isUniqueViolation', () => {
  it.each([
    ['driver code', { code: '23505' }, true],
    ['driver message', { message: 'duplicate key value x' }, true],
    [
      'drizzle-wrapped cause',
      new DrizzleQueryError('q', [], pgError('23505', 'duplicate key value')),
      true,
    ],
    ['deeply nested cause', { cause: { cause: { code: '23505' } } }, true],
    ['other code', { code: '23503', message: 'fk' }, false],
    ['plain error', new Error('boom'), false],
    ['null', null, false],
    ['string', '23505', false],
  ])('%s -> %s', (_label, error, expected) => {
    expect(isUniqueViolation(error)).toBe(expected);
  });

  it('survives a cyclic cause chain', () => {
    const cyclic: any = { message: 'loop' };
    cyclic.cause = cyclic;
    expect(isUniqueViolation(cyclic)).toBe(false);
  });
});

describe('SongProcessorService abort timeout', () => {
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(
    condition: () => boolean,
    timeoutMs = 5000,
  ): Promise<void> {
    const start = Date.now();
    while (!condition()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error('timed out waiting for condition');
      }
      await sleep(10);
    }
  }

  it('aborts a stuck job, saves nothing, and frees the slot only after it stops', async () => {
    let slowAbortedAt = 0;
    let slowRejectedAt = 0;
    let fastStartedAt = 0;
    const downloadAudio = jest.fn(
      async (youtubeId: string, options?: { signal?: AbortSignal }) => {
        if (youtubeId === 'fast2') {
          fastStartedAt = Date.now();
          return { success: true, r2Key: 'songs/fast2.m4a', duration: 200 };
        }
        // slow1: hangs until aborted, then takes a while to "stop"
        // (process kill + close), like a real yt-dlp shutdown.
        await new Promise<void>((_resolve, reject) => {
          const signal = options?.signal;
          if (!signal) {
            reject(new Error('no abort signal'));
            return;
          }
          signal.addEventListener(
            'abort',
            () => {
              slowAbortedAt = Date.now();
              setTimeout(() => {
                slowRejectedAt = Date.now();
                reject(
                  signal.reason instanceof Error
                    ? signal.reason
                    : new Error('aborted'),
                );
              }, 150);
            },
            { once: true },
          );
        });
        throw new Error('unreachable');
      },
    );
    const { service, songCatalogService, artistService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
      songFileExists: jest.fn().mockResolvedValue(true),
      downloadAudio,
      create: jest
        .fn()
        .mockImplementation(async (row: any) => ({
          id: `song-${row.youtubeId}`,
          ...row,
        })),
      updateR2Key: jest.fn(),
    });
    (service as any).JOB_TIMEOUT_MS = 50;

    const job1 = { ...JOB, youtubeId: 'slow1' };
    const job2 = { ...JOB, youtubeId: 'fast2' };
    await service.handle(job1 as any);
    const second = await service.handle(job2 as any);
    expect(second.status).toBe('waiting');
    expect(downloadAudio).toHaveBeenCalledWith(
      'slow1',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // The abort has fired but the job has not stopped yet: the slot must
    // still be held (a Promise.race would have freed it already).
    await waitFor(() => slowAbortedAt > 0);
    expect(
      (service as any).queue.map((item: any) => item.data.youtubeId),
    ).toEqual(['slow1', 'fast2']);
    expect((service as any).queue[1].status).toBe('waiting');
    expect((service as any).failedJobs.has('slow1')).toBe(false);
    expect(fastStartedAt).toBe(0);

    // The timeout ends as failed with the timeout message, never completed.
    await waitFor(() => (service as any).failedJobs.has('slow1'));
    expect(service.getQueueStatus('slow1')).toEqual({
      status: 'failed',
      message: DOWNLOAD_FAILED_TIMEOUT,
    });

    // The next job starts only after the aborted one fully stopped, then the
    // queue drains normally.
    await waitFor(() => fastStartedAt > 0);
    expect(fastStartedAt).toBeGreaterThanOrEqual(slowRejectedAt);
    await waitFor(() => (service as any).queue.length === 0);

    // Nothing was saved for the aborted job.
    for (const call of songCatalogService.create.mock.calls) {
      expect(call[0].youtubeId).not.toBe('slow1');
    }
    for (const call of songCatalogService.updateR2Key.mock.calls) {
      expect(call[0]).not.toBe('slow1');
    }
    for (const call of artistService.linkArtistsToSong.mock.calls) {
      expect(call[0]).not.toBe('song-slow1');
    }
  });

  it('processJob with an aborted signal saves nothing', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      (service as any).processJob(JOB, controller.signal),
    ).rejects.toThrow();
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
    expect(songCatalogService.create).not.toHaveBeenCalled();
    expect(songCatalogService.updateR2Key).not.toHaveBeenCalled();
  });

  it('stores the safe failure message and clears it for a retry', async () => {
    const { service } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
      downloadAudio: jest
        .fn()
        .mockRejectedValue(
          new Error('ERROR: [youtube] x: Video unavailable'),
        ),
    });
    (service as any).JOB_TIMEOUT_MS = 10_000;

    await service.handle(JOB as any);
    await waitFor(() => (service as any).failedJobs.has('vid123'));

    expect(service.getQueueStatus('vid123')).toEqual({
      status: 'failed',
      message: DOWNLOAD_FAILED_UNAVAILABLE,
    });

    service.clearFailure('vid123');
    expect((service as any).failedMessages.has('vid123')).toBe(false);
    expect(service.getQueueStatus('vid123')).toEqual({ status: 'not_found' });
  });

  it('keeps wait estimates on 60s active + 45s waiting, not the 180s limit', () => {
    const { service } = createService({});
    expect((service as any).JOB_TIMEOUT_MS).toBe(180_000);
    (service as any).queue.push(
      {
        data: { ...JOB, youtubeId: 'a' },
        status: 'active',
        startedAt: Date.now(),
      },
      { data: { ...JOB, youtubeId: 'w1' }, status: 'waiting' },
      { data: { ...JOB, youtubeId: 'w2' }, status: 'waiting' },
    );

    expect(service.getRetryAfterForJob('a')).toBe(60);
    expect(service.getRetryAfterForJob('w1')).toBe(60);
    expect(service.getRetryAfterForJob('w2')).toBe(105);
  });
});

describe('SongProcessorService replace branch', () => {
  const NEW_ID = 'newvideo123';
  const OLD_KEY = 'songs/oldvid.m4a';
  const NEW_KEY = `songs/${NEW_ID}.m4a`;

  function replaceJob(overrides: Record<string, unknown> = {}) {
    return {
      ...JOB,
      youtubeId: NEW_ID,
      youtubeTitle: 'Track',
      matchSource: 'user_correction',
      replaceSongId: 'song-id-1',
      ...overrides,
    };
  }

  function targetRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'song-id-1',
      youtubeId: 'oldvid',
      r2Key: OLD_KEY,
      ...overrides,
    };
  }

  it('success swaps the row and deletes the old object only', async () => {
    const {
      service,
      songFilesService,
      songCatalogService,
      songStreamService,
      artistService,
    } = createService({
      findById: jest.fn().mockResolvedValue(targetRow()),
      downloadAudio: jest
        .fn()
        .mockResolvedValue({ success: true, r2Key: NEW_KEY, duration: 200 }),
      songFileExists: jest.fn().mockResolvedValue(true),
    });

    await expect(
      (service as any).processJob(replaceJob()),
    ).resolves.toBeUndefined();

    expect(songFilesService.downloadAudio).toHaveBeenCalledWith(NEW_ID, {
      signal: undefined,
    });
    expect(songFilesService.downloadAudio.mock.calls[0][1]).not.toHaveProperty(
      'expectedDuration',
    );
    expect(songCatalogService.replaceAudio).toHaveBeenCalledWith('song-id-1', {
      youtubeId: NEW_ID,
      r2Key: NEW_KEY,
      duration: 200,
      matchSource: 'user_correction',
      youtubeTitle: 'Track',
    });
    expect(songFilesService.deleteAudio).toHaveBeenCalledTimes(1);
    expect(songFilesService.deleteAudio).toHaveBeenCalledWith(OLD_KEY);
    expect(songStreamService.songFileExists).toHaveBeenCalledWith(NEW_KEY);
    expect(artistService.linkArtistsToSong).not.toHaveBeenCalled();
    expect(songCatalogService.create).not.toHaveBeenCalled();
  });

  it('download failure leaves the row unchanged and deletes nothing', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findById: jest.fn().mockResolvedValue(targetRow()),
      downloadAudio: jest.fn().mockRejectedValue(new Error('yt-dlp down')),
    });

    await expect((service as any).processJob(replaceJob())).rejects.toThrow(
      'yt-dlp down',
    );

    expect(songCatalogService.replaceAudio).not.toHaveBeenCalled();
    expect(songCatalogService.countByR2Key).not.toHaveBeenCalled();
    expect(songFilesService.deleteAudio).not.toHaveBeenCalled();
  });

  it('update failure deletes the new object and keeps the old', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findById: jest.fn().mockResolvedValue(targetRow()),
      downloadAudio: jest
        .fn()
        .mockResolvedValue({ success: true, r2Key: NEW_KEY, duration: 200 }),
      // Pre-swap verification passes so the failure happens in replaceAudio.
      songFileExists: jest.fn().mockResolvedValue(true),
      replaceAudio: jest
        .fn()
        .mockRejectedValue(new Error('duplicate key value')),
    });

    await expect((service as any).processJob(replaceJob())).rejects.toThrow(
      'duplicate key value',
    );

    expect(songCatalogService.countByR2Key).toHaveBeenCalledWith(NEW_KEY);
    expect(songFilesService.deleteAudio).toHaveBeenCalledTimes(1);
    expect(songFilesService.deleteAudio).toHaveBeenCalledWith(NEW_KEY);
  });

  it('keeps an object that is still referenced by a row', async () => {
    const { service, songFilesService } = createService({
      findById: jest.fn().mockResolvedValue(targetRow()),
      downloadAudio: jest
        .fn()
        .mockResolvedValue({ success: true, r2Key: NEW_KEY, duration: 200 }),
      countByR2Key: jest.fn().mockResolvedValue(1),
      songFileExists: jest.fn().mockResolvedValue(true),
    });

    await expect(
      (service as any).processJob(replaceJob()),
    ).resolves.toBeUndefined();

    expect(songFilesService.deleteAudio).not.toHaveBeenCalled();
  });

  it('old-object delete failure does not fail the job', async () => {
    const { service, songFilesService } = createService({
      findById: jest.fn().mockResolvedValue(targetRow()),
      downloadAudio: jest
        .fn()
        .mockResolvedValue({ success: true, r2Key: NEW_KEY, duration: 200 }),
      deleteAudio: jest.fn().mockRejectedValue(new Error('R2 down')),
      songFileExists: jest.fn().mockResolvedValue(true),
    });

    await expect(
      (service as any).processJob(replaceJob()),
    ).resolves.toBeUndefined();

    expect(songFilesService.deleteAudio).toHaveBeenCalledWith(OLD_KEY);
  });

  it('idempotent retry returns early when already applied', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findById: jest
        .fn()
        .mockResolvedValue(targetRow({ youtubeId: NEW_ID, r2Key: NEW_KEY })),
      songFileExists: jest.fn().mockResolvedValue(true),
    });

    await expect(
      (service as any).processJob(replaceJob()),
    ).resolves.toBeUndefined();

    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
    expect(songCatalogService.replaceAudio).not.toHaveBeenCalled();
    expect(songFilesService.deleteAudio).not.toHaveBeenCalled();
  });

  it('missing file after upload fails before the swap, row and old audio intact', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findById: jest.fn().mockResolvedValue(targetRow()),
      downloadAudio: jest
        .fn()
        .mockResolvedValue({ success: true, r2Key: NEW_KEY, duration: 200 }),
      songFileExists: jest.fn().mockResolvedValue(false),
    });

    await expect((service as any).processJob(replaceJob())).rejects.toThrow(
      'Storage file missing after upload',
    );

    expect(songCatalogService.replaceAudio).not.toHaveBeenCalled();
    expect(songCatalogService.countByR2Key).not.toHaveBeenCalled();
    expect(songFilesService.deleteAudio).not.toHaveBeenCalled();
  });

  it('missing target throws without downloading', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findById: jest.fn().mockResolvedValue(null),
    });

    await expect((service as any).processJob(replaceJob())).rejects.toThrow(
      'Correction target song not found',
    );

    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
    expect(songCatalogService.replaceAudio).not.toHaveBeenCalled();
  });
});

describe('SongProcessorService replace timeout', () => {
  const NEW_ID = 'newvideo123';
  const OLD_KEY = 'songs/oldvid.m4a';
  const NEW_KEY = `songs/${NEW_ID}.m4a`;
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  function replaceJob() {
    return {
      ...JOB,
      youtubeId: NEW_ID,
      youtubeTitle: 'Track',
      matchSource: 'user_correction',
      replaceSongId: 'song-id-1',
    };
  }

  function targetRow() {
    return { id: 'song-id-1', youtubeId: 'oldvid', r2Key: OLD_KEY };
  }

  it('aborts before the swap when the timeout fires during the storage check', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findById: jest.fn().mockResolvedValue(targetRow()),
      downloadAudio: jest
        .fn()
        .mockResolvedValue({ success: true, r2Key: NEW_KEY, duration: 200 }),
      songFileExists: jest.fn().mockImplementation(async () => {
        await sleep(150);
        return true;
      }),
    });
    (service as any).JOB_TIMEOUT_MS = 20;

    await (service as any).executeJobWithTimeout(replaceJob());

    expect(songCatalogService.replaceAudio).not.toHaveBeenCalled();
    expect(songFilesService.deleteAudio).not.toHaveBeenCalled();
    expect(service.getQueueStatus(NEW_ID)).toEqual({
      status: 'failed',
      message: DOWNLOAD_FAILED_TIMEOUT,
    });
  });

  it('rejects as abort when a pending storage check is aborted', async () => {
    const abortError = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return err;
    };
    const { service, songFilesService, songStreamService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockImplementation(
        (_key: string, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            if (signal?.aborted) {
              reject(abortError());
              return;
            }
            signal?.addEventListener('abort', () => reject(abortError()), {
              once: true,
            });
          }),
      ),
    });
    const controller = new AbortController();

    const pending = (service as any).processJob(JOB, controller.signal);
    await sleep(10);
    controller.abort();
    const err = await pending.then(
      () => null,
      (e: any) => e,
    );

    expect((err as any)?.name).toBe('AbortError');
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
    expect(songStreamService.songFileExists).toHaveBeenCalledWith(
      'songs/vid123.m4a',
      controller.signal,
    );
  });

  it('holds the queue slot until the aborted storage check settles', async () => {
    const { service, songFilesService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue({
        id: 'song-id',
        youtubeId: 'vid123',
        r2Key: 'songs/vid123.m4a',
      }),
      songFileExists: jest.fn().mockImplementation(
        (_key: string, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            const settle = () =>
              setTimeout(() => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              }, 120);
            if (signal?.aborted) {
              settle();
              return;
            }
            signal?.addEventListener('abort', settle, { once: true });
          }),
      ),
    });
    (service as any).JOB_TIMEOUT_MS = 20;

    await service.handle({ ...JOB });
    // Timeout fired at 20ms; the cancelled check settles at ~140ms.
    await sleep(60);
    expect(service.getQueueStatus('vid123')).toEqual({ status: 'active' });

    await sleep(220);
    expect(service.getQueueStatus('vid123')).toEqual({
      status: 'failed',
      message: DOWNLOAD_FAILED_TIMEOUT,
    });
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });

  it('completes when the timeout fires during cleanup after the swap committed', async () => {
    const { service, songCatalogService, songFilesService } = createService({
      findById: jest.fn().mockResolvedValue(targetRow()),
      downloadAudio: jest
        .fn()
        .mockResolvedValue({ success: true, r2Key: NEW_KEY, duration: 200 }),
      songFileExists: jest.fn().mockResolvedValue(true),
      deleteAudio: jest.fn().mockImplementation(async () => {
        await sleep(150);
      }),
    });
    (service as any).JOB_TIMEOUT_MS = 20;

    await (service as any).executeJobWithTimeout(replaceJob());

    expect(songCatalogService.replaceAudio).toHaveBeenCalledTimes(1);
    expect(songFilesService.deleteAudio).toHaveBeenCalledWith(OLD_KEY);
    expect((service as any).failedJobs.has(NEW_ID)).toBe(false);
    expect(service.getQueueStatus(NEW_ID)).toEqual({ status: 'not_found' });
  });

  it('fails with the row unchanged when the timeout fires before the swap', async () => {
    const { service, songFilesService, songCatalogService } = createService({
      findById: jest.fn().mockResolvedValue(targetRow()),
      downloadAudio: jest.fn().mockImplementation(async () => {
        await sleep(150);
        return { success: true, r2Key: NEW_KEY, duration: 200 };
      }),
      songFileExists: jest.fn().mockResolvedValue(true),
    });
    (service as any).JOB_TIMEOUT_MS = 20;

    await (service as any).executeJobWithTimeout(replaceJob());

    expect(songCatalogService.replaceAudio).not.toHaveBeenCalled();
    expect(songFilesService.deleteAudio).not.toHaveBeenCalled();
    expect(service.getQueueStatus(NEW_ID)).toEqual({
      status: 'failed',
      message: DOWNLOAD_FAILED_TIMEOUT,
    });
  });

  it('normal downloads still fail on timeout', async () => {
    const { service, songCatalogService } = createService({
      findByYoutubeId: jest.fn().mockResolvedValue(null),
      downloadAudio: jest.fn().mockImplementation(async () => {
        await sleep(150);
        return { success: true, r2Key: 'songs/vid123.m4a', duration: 200 };
      }),
    });
    (service as any).JOB_TIMEOUT_MS = 20;

    await (service as any).executeJobWithTimeout({ ...JOB });

    expect(songCatalogService.create).not.toHaveBeenCalled();
    expect(service.getQueueStatus('vid123')).toEqual({
      status: 'failed',
      message: DOWNLOAD_FAILED_TIMEOUT,
    });
  });
});
