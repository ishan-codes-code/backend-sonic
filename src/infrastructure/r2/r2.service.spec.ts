import {
  DeleteObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { R2Service } from './r2.service';

function createService(sendMock: jest.Mock) {
  const configService = {
    get: (key: string) => {
      const values: Record<string, string> = {
        'r2.bucket': 'test-bucket',
        'r2.accountId': 'test-account',
        'r2.accessKey': 'test-key',
        'r2.secretKey': 'test-secret',
      };
      return values[key];
    },
  } as any;

  const service = new R2Service(configService);
  (service as any).s3.send = sendMock;
  return service;
}

describe('R2Service.fileExists', () => {
  it('returns true when HeadObject succeeds', async () => {
    const send = jest.fn().mockResolvedValue({});
    const service = createService(send);

    await expect(service.fileExists('songs/abc.m4a')).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['http 404', { $metadata: { httpStatusCode: 404 } }],
    ['NotFound code', { Code: 'NotFound', $metadata: {} }],
    ['NoSuchKey code', { Code: 'NoSuchKey', $metadata: {} }],
    ['NotFound name', { name: 'NotFound', $metadata: {} }],
  ])('returns false on confirmed not-found (%s)', async (_label, err) => {
    const send = jest.fn().mockRejectedValue(err);
    const service = createService(send);

    await expect(service.fileExists('songs/missing.m4a')).resolves.toBe(false);
  });

  it('returns false for a pending/ placeholder key on not-found', async () => {
    const send = jest
      .fn()
      .mockRejectedValue({ Code: 'NoSuchKey', $metadata: {} });
    const service = createService(send);

    await expect(
      service.fileExists('pending/abcDEF12345.pending'),
    ).resolves.toBe(false);
  });

  it.each([
    ['auth error', { Code: 'AccessDenied', $metadata: { httpStatusCode: 403 } }],
    ['server error', { $metadata: { httpStatusCode: 500 } }],
    ['network error', new Error('socket hang up')],
    ['timeout', { name: 'TimeoutError', $metadata: {} }],
  ])('throws on other errors (%s) and never returns false', async (_label, err) => {
    const send = jest.fn().mockRejectedValue(err);
    const service = createService(send);

    await expect(service.fileExists('songs/abc.m4a')).rejects.toBe(err);
  });

  it('passes abortSignal to send when one is given', async () => {
    const send = jest.fn().mockResolvedValue({});
    const service = createService(send);
    const controller = new AbortController();

    await expect(
      service.fileExists('songs/abc.m4a', controller.signal),
    ).resolves.toBe(true);
    expect(send.mock.calls[0][1]).toEqual({
      abortSignal: controller.signal,
    });
  });

  it('sends without options when no signal is given', async () => {
    const send = jest.fn().mockResolvedValue({});
    const service = createService(send);

    await expect(service.fileExists('songs/abc.m4a')).resolves.toBe(true);
    expect(send.mock.calls[0].length).toBe(1);
  });

  it('still returns false on not-found when a signal is given', async () => {
    const send = jest
      .fn()
      .mockRejectedValue({ $metadata: { httpStatusCode: 404 } });
    const service = createService(send);
    const controller = new AbortController();

    await expect(
      service.fileExists('songs/missing.m4a', controller.signal),
    ).resolves.toBe(false);
  });

  it('rejects as abort, never false, when aborted while pending', async () => {
    const send = jest.fn().mockImplementation(
      (_command: any, options: any) =>
        new Promise((_resolve, reject) => {
          options.abortSignal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const service = createService(send);
    const controller = new AbortController();

    const pending = service.fileExists('songs/abc.m4a', controller.signal);
    controller.abort();

    const err = await pending.then(
      () => null,
      (e: any) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('AbortError');
  });

  it('rejects as abort without sending when the signal is already aborted', async () => {
    const send = jest.fn().mockResolvedValue({});
    const service = createService(send);
    const controller = new AbortController();
    controller.abort();

    const err = await service
      .fileExists('songs/abc.m4a', controller.signal)
      .then(
        () => null,
        (e: any) => e,
      );
    expect((err as any)?.name).toBe('AbortError');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('R2Service.listAllKeys', () => {
  it('follows continuation tokens across pages', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({
        Contents: [{ Key: 'songs/a.m4a' }, { Key: 'songs/b.m4a' }],
        IsTruncated: true,
        NextContinuationToken: 'token-1',
      })
      .mockResolvedValueOnce({
        Contents: [{ Key: 'songs/c.m4a' }],
        IsTruncated: false,
      });
    const service = createService(send);

    const keys = await service.listAllKeys('songs/');

    expect(keys).toEqual(new Set(['songs/a.m4a', 'songs/b.m4a', 'songs/c.m4a']));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('throws when a later page fails (never returns a partial list)', async () => {
    const failure = new Error('R2 500');
    const send = jest.fn()
      .mockResolvedValueOnce({
        Contents: [{ Key: 'songs/a.m4a' }],
        IsTruncated: true,
        NextContinuationToken: 'token-1',
      })
      .mockRejectedValueOnce(failure);
    const service = createService(send);

    await expect(service.listAllKeys('songs/')).rejects.toBe(failure);
  });

  it('throws when truncated without a continuation token', async () => {
    const send = jest.fn().mockResolvedValue({
      Contents: [{ Key: 'songs/a.m4a' }],
      IsTruncated: true,
      NextContinuationToken: undefined,
    });
    const service = createService(send);

    await expect(service.listAllKeys('songs/')).rejects.toThrow(
      'truncated without continuation token',
    );
  });
});

describe('R2Service.listKeysWithSizes', () => {
  it('follows continuation tokens and returns keys with sizes', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({
        Contents: [
          { Key: 'songs/a.m4a', Size: 100 },
          { Key: 'songs/b.m4a', Size: 200 },
        ],
        IsTruncated: true,
        NextContinuationToken: 'token-1',
      })
      .mockResolvedValueOnce({
        Contents: [{ Key: 'songs/c.m4a', Size: 300 }],
        IsTruncated: false,
      });
    const service = createService(send);

    const entries = await service.listKeysWithSizes('songs/');

    expect(entries).toEqual([
      { key: 'songs/a.m4a', size: 100 },
      { key: 'songs/b.m4a', size: 200 },
      { key: 'songs/c.m4a', size: 300 },
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    for (const call of send.mock.calls) {
      expect(call[0]).toBeInstanceOf(ListObjectsV2Command);
    }
  });

  it('defaults a missing size to 0 and skips entries without keys', async () => {
    const send = jest.fn().mockResolvedValue({
      Contents: [
        { Key: 'songs/a.m4a' },
        { Key: undefined, Size: 10 },
        { Key: 'songs/b.m4a', Size: 5 },
      ],
      IsTruncated: false,
    });
    const service = createService(send);

    await expect(service.listKeysWithSizes('songs/')).resolves.toEqual([
      { key: 'songs/a.m4a', size: 0 },
      { key: 'songs/b.m4a', size: 5 },
    ]);
  });

  it('throws when a later page fails (never returns a partial list)', async () => {
    const failure = new Error('R2 500');
    const send = jest.fn()
      .mockResolvedValueOnce({
        Contents: [{ Key: 'songs/a.m4a', Size: 10 }],
        IsTruncated: true,
        NextContinuationToken: 'token-1',
      })
      .mockRejectedValueOnce(failure);
    const service = createService(send);

    await expect(service.listKeysWithSizes('songs/')).rejects.toBe(failure);
  });

  it('throws when truncated without a continuation token', async () => {
    const send = jest.fn().mockResolvedValue({
      Contents: [{ Key: 'songs/a.m4a', Size: 10 }],
      IsTruncated: true,
      NextContinuationToken: undefined,
    });
    const service = createService(send);

    await expect(service.listKeysWithSizes('songs/')).rejects.toThrow(
      'truncated without continuation token',
    );
  });
});

describe('R2Service.uploadFileBuffer', () => {
  it('passes abortSignal through so a timeout aborts the upload', async () => {
    const send = jest.fn().mockResolvedValue({});
    const service = createService(send);
    const controller = new AbortController();

    const key = await service.uploadFileBuffer(
      Buffer.from('audio'),
      'abc.m4a',
      { abortSignal: controller.signal },
    );

    expect(key).toBe('songs/abc.m4a');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual({
      abortSignal: controller.signal,
    });
  });

  it('sends without options when no signal is given', async () => {
    const send = jest.fn().mockResolvedValue({});
    const service = createService(send);

    await service.uploadFileBuffer(Buffer.from('audio'), 'abc.m4a');

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0].length).toBe(1);
  });
});

describe('R2Service.deleteFile', () => {
  it('deletes one key', async () => {
    const send = jest.fn().mockResolvedValue({});
    const service = createService(send);

    await service.deleteFile('songs/abc.m4a');

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBeInstanceOf(DeleteObjectCommand);
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: 'test-bucket',
      Key: 'songs/abc.m4a',
    });
  });

  it.each([
    ['http 404', { $metadata: { httpStatusCode: 404 } }],
    ['NotFound code', { Code: 'NotFound', $metadata: {} }],
    ['NoSuchKey code', { Code: 'NoSuchKey', $metadata: {} }],
  ])('treats a missing object as success (%s)', async (_label, err) => {
    const send = jest.fn().mockRejectedValue(err);
    const service = createService(send);

    await expect(service.deleteFile('songs/missing.m4a')).resolves.toBeUndefined();
  });

  it.each([
    ['auth error', { Code: 'AccessDenied', $metadata: { httpStatusCode: 403 } }],
    ['server error', { $metadata: { httpStatusCode: 500 } }],
    ['network error', new Error('socket hang up')],
  ])('throws on other errors (%s)', async (_label, err) => {
    const send = jest.fn().mockRejectedValue(err);
    const service = createService(send);

    await expect(service.deleteFile('songs/abc.m4a')).rejects.toBe(err);
  });
});
