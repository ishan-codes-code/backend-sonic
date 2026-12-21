import { HttpStatus } from '@nestjs/common';
import { localSongFileExists } from '../../infrastructure/storage/local-storage';
import { SongStreamService } from './song-stream.service';
import {
  DOWNLOAD_FAILED_GENERAL,
  DOWNLOAD_FAILED_TIMEOUT,
  DOWNLOAD_FAILED_TOO_LONG,
  DOWNLOAD_FAILED_WRONG_AUDIO,
} from './song-job.constants';
import { SongJobsService } from './song-jobs.service';
import { SongProcessorService } from './song-processor.service';

jest.mock('../../infrastructure/storage/local-storage', () => ({
  localSongFileExists: jest.fn(),
  parseLocalR2Key: jest.fn(),
}));

const streamServices: SongStreamService[] = [];
afterEach(() => {
  while (streamServices.length) streamServices.pop()!.onModuleDestroy();
});

/** Real stream service in local mode, tracking R2 usage. */
function localStreamService() {
  const r2Service = {
    fileExists: jest.fn(),
    listAllKeys: jest.fn(),
    getSignedUrl: jest.fn(),
  } as any;
  const configService = { get: () => 'local' } as any;
  const stream = new SongStreamService({} as any, r2Service, configService);
  streamServices.push(stream);
  return { stream, r2Service };
}

function makeSong(overrides: any = {}) {
  return {
    id: 'song-id-1',
    youtubeId: 'yt123',
    r2Key: 'songs/yt123.m4a',
    trackName: 'Track',
    normalizedTrackName: 'track',
    youtubeTitle: 'Track - Artist',
    image: null,
    externalId: null,
    trackKey: null,
    artists: [{ id: 'a1', name: 'Artist' }],
    ...overrides,
  } as any;
}

function makeJobData(overrides: any = {}) {
  return {
    youtubeId: 'yt123',
    trackName: 'Track',
    artistName: 'Artist',
    youtubeTitle: 'Track - Artist',
    normalizedTrackName: 'track',
    normalizedArtistName: 'artist',
    ...overrides,
  } as any;
}

function createService(overrides: any = {}) {
  const songFilesService = {
    downloadAudio: jest.fn(),
    deleteAudio: jest.fn(),
    ...overrides.songFilesService,
  } as any;
  const processorCatalog = {
    findByYoutubeId: jest.fn(),
    findById: jest.fn(),
    create: jest.fn(),
    updateR2Key: jest.fn(),
    replaceAudio: jest.fn(),
    countByR2Key: jest.fn().mockResolvedValue(0),
    ...overrides.processorCatalog,
  } as any;
  const processorStream = {
    songFileExists: jest.fn(),
    ...overrides.processorStream,
  } as any;
  const artistService = {
    linkArtistsToSong: jest.fn(),
    ...overrides.artistService,
  } as any;
  const processor = new SongProcessorService(
    songFilesService,
    processorCatalog,
    processorStream,
    artistService,
  );
  const songCatalogService = {
    findByYoutubeId: jest.fn(),
    ...overrides.songCatalogService,
  } as any;
  const songStreamService = overrides.songStreamService ?? {
    songFileExists: jest.fn(),
  };

  const service = new SongJobsService(
    processor,
    songCatalogService,
    songStreamService,
  );
  return {
    service,
    processor,
    songFilesService,
    processorCatalog,
    processorStream,
    artistService,
    songCatalogService,
    songStreamService,
  };
}

/** Seed one queue entry directly, starting no background execution. */
function queueJob(
  processor: SongProcessorService,
  data: any,
  status: 'active' | 'waiting' = 'active',
) {
  (processor as any).queue.push({
    data,
    status,
    ...(status === 'active' ? { startedAt: Date.now() } : {}),
  });
}

/** Seed a processor failure directly, as a finished job would leave it. */
function failJob(
  processor: SongProcessorService,
  youtubeId: string,
  message: string = DOWNLOAD_FAILED_GENERAL,
) {
  (processor as any).failedJobs.add(youtubeId);
  (processor as any).failedMessages.set(youtubeId, message);
}

/**
 * Make background execution exit quietly: every job finds its file already
 * stored, so nothing downloads and nothing fails.
 */
function quietBackgroundJobs(deps: {
  processorCatalog: any;
  processorStream: any;
}) {
  deps.processorCatalog.findByYoutubeId.mockResolvedValue(makeSong());
  deps.processorCatalog.findById.mockImplementation(async (id: string) =>
    makeSong({ id, youtubeId: 'newvideo123', r2Key: 'songs/newvideo123.m4a' }),
  );
  deps.processorStream.songFileExists.mockResolvedValue(true);
}

describe('SongJobsService.getJobStatus storage check', () => {
  it('returns completed when the storage file exists', async () => {
    const { service, songCatalogService, songStreamService } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.getJobStatus('yt123');

    expect(res.status).toBe('completed');
    expect(res.song.youtubeId).toBe('yt123');
  });

  it('starts a job and returns active when the storage file is missing', async () => {
    const {
      service,
      songCatalogService,
      songStreamService,
      processorCatalog,
      processorStream,
    } = createService();
    quietBackgroundJobs({ processorCatalog, processorStream });
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(false);
    const spy = jest.spyOn(service, 'createProcessJob');

    const res = await service.getJobStatus('yt123');

    expect(res).toEqual({ status: 'active', song: null });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].youtubeId).toBe('yt123');
  });

  it('returns 503 and starts no download when the storage check fails', async () => {
    const { service, songCatalogService, songStreamService } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockRejectedValue(new Error('net down'));
    const spy = jest.spyOn(service, 'createProcessJob');

    const err = await service.getJobStatus('yt123').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(String(err.message)).not.toMatch(/net down/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('local mode: missing disk file starts a job and makes no R2 calls', async () => {
    (localSongFileExists as jest.Mock).mockReturnValue(false);
    const { stream, r2Service } = localStreamService();
    const { service, songCatalogService, processorCatalog, processorStream } =
      createService({
        songStreamService: stream,
      });
    quietBackgroundJobs({ processorCatalog, processorStream });
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    const spy = jest.spyOn(service, 'createProcessJob');

    const res = await service.getJobStatus('yt123', 'http://phone:3000');

    expect(res).toEqual({ status: 'active', song: null });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(localSongFileExists).toHaveBeenCalledWith('songs/yt123.m4a');
    expect(r2Service.fileExists).not.toHaveBeenCalled();
    expect(r2Service.listAllKeys).not.toHaveBeenCalled();
    expect(r2Service.getSignedUrl).not.toHaveBeenCalled();
  });

  it('polling a failed job stays failed without a storage check or retry', async () => {
    const { service, processor, songStreamService } = createService();
    const createSpy = jest.spyOn(service, 'createProcessJob');
    failJob(processor, 'yt123');

    const first = await service.getJobStatus('yt123');
    const second = await service.getJobStatus('yt123');

    expect(first).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_GENERAL,
    });
    expect(second).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_GENERAL,
    });
    expect(songStreamService.songFileExists).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('a job that left the queue with the file present returns completed', async () => {
    const { service, processor, songCatalogService, songStreamService } =
      createService();
    // A finished job leaves no queue entry and no failure behind.
    expect((processor as any).queue).toHaveLength(0);
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.getJobStatus('yt123');

    expect(res.status).toBe('completed');
    expect(res.song.youtubeId).toBe('yt123');
  });

  it('a finished replace job resolves the swapped row as completed', async () => {
    const { service, songCatalogService, songStreamService } = createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(
      makeSong({ youtubeId: 'newvideo123', r2Key: 'songs/newvideo123.m4a' }),
    );
    songStreamService.songFileExists.mockResolvedValue(true);

    const res = await service.getJobStatus('newvideo123');

    expect(res.status).toBe('completed');
    expect(res.song.youtubeId).toBe('newvideo123');
  });
});

describe('SongJobsService retry', () => {
  it('clearFailure keeps a healthy queued entry', async () => {
    const { service, processor } = createService();
    queueJob(processor, makeJobData(), 'waiting');

    service.clearFailure('yt123');

    expect(processor.getQueuedJobData('yt123')).toBeDefined();
    expect(service.isDownloading('yt123')).toBe(true);
  });

  it('replay of a waiting song does not queue it again', async () => {
    const { service, processor, songFilesService } = createService();
    queueJob(processor, makeJobData(), 'waiting');

    // Same order as a play/playlist retry path: clear then create.
    service.clearFailure('yt123');
    const res = await service.createProcessJob(makeJobData());

    expect(res).toEqual({ youtubeId: 'yt123' });
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
    // Still waiting afterwards.
    expect((processor as any).queue).toHaveLength(1);
    expect(service.isDownloading('yt123')).toBe(true);
  });

  it('clearFailure lets a new play retry a previously failed video', async () => {
    const { service, processor, processorCatalog, processorStream } =
      createService();
    quietBackgroundJobs({ processorCatalog, processorStream });
    failJob(processor, 'yt123');

    await expect(service.createProcessJob(makeJobData())).rejects.toMatchObject(
      {
        status: HttpStatus.BAD_REQUEST,
      },
    );

    service.clearFailure('yt123');

    const res = await service.createProcessJob(makeJobData());
    expect(res).toEqual({ youtubeId: 'yt123' });
  });

  it('does not start duplicate execution for active or waiting videos', async () => {
    const { service, processor, songFilesService } = createService();
    queueJob(processor, makeJobData(), 'active');
    queueJob(processor, makeJobData({ youtubeId: 'other1' }), 'waiting');

    await service.createProcessJob(makeJobData());
    await service.createProcessJob(makeJobData({ youtubeId: 'other1' }));

    expect((processor as any).queue).toHaveLength(2);
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });
});

describe('SongJobsService waiting jobs never expire', () => {
  it('a waiting job reports busy with a retry hint and stays queued', async () => {
    const { service, processor } = createService();
    queueJob(processor, makeJobData({ youtubeId: 'a' }), 'active');
    queueJob(processor, makeJobData({ youtubeId: 'w' }), 'waiting');

    const res = await service.getJobStatus('w');

    expect(res).toEqual({
      status: 'busy',
      retryAfter: expect.any(Number),
      song: null,
    });
    expect(res.retryAfter).toBeGreaterThan(0);
    expect(processor.getQueuedJobData('w')).toBeDefined();
    expect((processor as any).failedJobs.has('w')).toBe(false);
  });

  it('an old waiting job still reports busy instead of expiring as failed', async () => {
    jest.useFakeTimers();
    try {
      const { service, processor } = createService();
      queueJob(processor, makeJobData({ youtubeId: 'a' }), 'active');
      queueJob(processor, makeJobData({ youtubeId: 'w' }), 'waiting');

      // Far past any timeout: waiting jobs have no deadline.
      await jest.advanceTimersByTimeAsync(30 * 60 * 1000);

      const res = await service.getJobStatus('w');

      expect(res.status).toBe('busy');
      expect(service.isDownloading('w')).toBe(true);
      expect((processor as any).failedJobs.has('w')).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a new request merges with a queued job instead of starting another', async () => {
    const { service, processor, songFilesService } = createService();
    queueJob(processor, makeJobData(), 'active');

    const res = await service.createProcessJob(makeJobData());

    expect(res).toEqual({ youtubeId: 'yt123' });
    expect((processor as any).queue).toHaveLength(1);
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
    expect(service.isDownloading('yt123')).toBe(true);
    expect(await service.getJobStatus('yt123')).toEqual({
      status: 'active',
      song: null,
    });
  });

  it('isDownloading is true for active and waiting jobs and stays read-only', () => {
    const { service, processor } = createService();
    queueJob(processor, makeJobData({ youtubeId: 'a' }), 'active');
    queueJob(processor, makeJobData({ youtubeId: 'w' }), 'waiting');
    const before = JSON.stringify((processor as any).queue);

    expect(service.isDownloading('a')).toBe(true);
    expect(service.isDownloading('w')).toBe(true);
    expect(service.isDownloading('other1')).toBe(false);

    expect(JSON.stringify((processor as any).queue)).toBe(before);
    expect((processor as any).failedJobs.size).toBe(0);
  });

  it('a storage check failure marks nothing and queues nothing', async () => {
    const { service, processor, songCatalogService, songStreamService } =
      createService();
    songCatalogService.findByYoutubeId.mockResolvedValue(makeSong());
    songStreamService.songFileExists.mockRejectedValue(new Error('net down'));
    const spy = jest.spyOn(service, 'createProcessJob');

    const err = await service.getJobStatus('yt123').catch((e) => e);

    expect(err.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(spy).not.toHaveBeenCalled();
    expect((processor as any).queue).toHaveLength(0);
    expect((processor as any).failedJobs.has('yt123')).toBe(false);
  });
});

describe('SongJobsService safe failure messages', () => {
  it('returns the stored safe message for a failed job', async () => {
    const { service, processor } = createService();
    failJob(processor, 'yt123', DOWNLOAD_FAILED_TOO_LONG);

    expect(await service.getJobStatus('yt123')).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_TOO_LONG,
    });
  });

  it('keeps the timeout message', async () => {
    const { service, processor } = createService();
    failJob(processor, 'yt123', DOWNLOAD_FAILED_TIMEOUT);

    expect(await service.getJobStatus('yt123')).toEqual({
      status: 'failed',
      song: null,
      message: DOWNLOAD_FAILED_TIMEOUT,
    });
  });

  it('clears the message when the failure is cleared for a retry', async () => {
    const { service, processor } = createService();
    failJob(processor, 'yt123', DOWNLOAD_FAILED_TIMEOUT);
    expect((processor as any).failedMessages.get('yt123')).toBe(
      DOWNLOAD_FAILED_TIMEOUT,
    );

    service.clearFailure('yt123');

    expect((processor as any).failedMessages.has('yt123')).toBe(false);
  });
});

describe('SongJobsService.getMismatchedIds', () => {
  it('returns only ids whose failure message is the wrong-audio message', async () => {
    const { service, processor } = createService();
    failJob(processor, 'bad1', DOWNLOAD_FAILED_WRONG_AUDIO);
    failJob(processor, 'bad2', DOWNLOAD_FAILED_TOO_LONG);

    expect(service.getMismatchedIds()).toEqual(new Set(['bad1']));
  });

  it('returns an empty set when nothing mismatched', () => {
    const { service } = createService();

    expect(service.getMismatchedIds()).toEqual(new Set());
  });
});

describe('SongJobsService.createReplaceJob', () => {
  const NEW_ID = 'newvideo123';

  it('builds a replace job from the stored row with no expected duration', async () => {
    const { service, processor, processorCatalog, processorStream } =
      createService();
    quietBackgroundJobs({ processorCatalog, processorStream });
    const song = makeSong();

    const res = await service.createReplaceJob(song, NEW_ID);

    expect(res).toEqual({ youtubeId: NEW_ID });
    const queued = processor.getQueuedJobData(NEW_ID);
    expect(queued).toMatchObject({
      youtubeId: NEW_ID,
      trackName: 'Track',
      artistName: 'Artist',
      youtubeTitle: 'Track',
      matchSource: 'user_correction',
      replaceSongId: 'song-id-1',
    });
    expect(queued).not.toHaveProperty('sourceDuration');
    expect(queued).not.toHaveProperty('webhookUrl');
  });

  it('clears a previous failure for the new id before creating the job', async () => {
    const { service, processor, processorCatalog, processorStream } =
      createService();
    quietBackgroundJobs({ processorCatalog, processorStream });
    failJob(processor, NEW_ID);

    const res = await service.createReplaceJob(makeSong(), NEW_ID);

    expect(res).toEqual({ youtubeId: NEW_ID });
    expect((processor as any).failedJobs.has(NEW_ID)).toBe(false);
    expect(processor.getQueuedJobData(NEW_ID)).toBeDefined();
  });

  it('returns the same job id for a queued job without re-queueing', async () => {
    const { service, processor, songFilesService } = createService();
    const data = {
      ...makeJobData({ youtubeId: NEW_ID }),
      matchSource: 'user_correction',
      replaceSongId: 'song-id-1',
    };
    queueJob(processor, data, 'active');

    const res = await service.createReplaceJob(makeSong(), NEW_ID);

    expect(res).toEqual({ youtubeId: NEW_ID });
    expect((processor as any).queue).toHaveLength(1);
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });

  it('rejects with 409 when a normal job already holds the new id', async () => {
    const { service, processor, songFilesService } = createService();
    queueJob(processor, makeJobData({ youtubeId: NEW_ID }), 'active');

    const err = await service
      .createReplaceJob(makeSong(), NEW_ID)
      .catch((e) => e);

    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(err.getResponse()).toEqual({
      message: 'This video is already being downloaded by another job.',
    });
    expect((processor as any).queue).toHaveLength(1);
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });

  it("rejects with 409 when another song's replace already holds the new id", async () => {
    const { service, processor, songFilesService } = createService();
    queueJob(
      processor,
      {
        ...makeJobData({ youtubeId: NEW_ID }),
        matchSource: 'user_correction',
        replaceSongId: 'song-other',
      },
      'active',
    );

    const err = await service
      .createReplaceJob(makeSong({ id: 'song-id-1' }), NEW_ID)
      .catch((e) => e);

    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((processor as any).queue).toHaveLength(1);
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });

  it('rejects with 409 when a waiting job of another operation holds the new id', async () => {
    const { service, processor, songFilesService } = createService();
    queueJob(processor, makeJobData({ youtubeId: 'a' }), 'active');
    queueJob(processor, makeJobData({ youtubeId: NEW_ID }), 'waiting');

    const err = await service
      .createReplaceJob(makeSong(), NEW_ID)
      .catch((e) => e);

    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((processor as any).queue).toHaveLength(2);
    expect(songFilesService.downloadAudio).not.toHaveBeenCalled();
  });
});
