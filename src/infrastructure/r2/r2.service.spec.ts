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
