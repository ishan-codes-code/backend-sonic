import { of } from 'rxjs';
import {
  LrclibClientService,
  LrclibTransientError,
} from './lrclib-client.service';

function httpResponse(status: number, data: unknown, headers = {}) {
  return of({ status, headers, data });
}

describe('LrclibClientService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('serializes requests with at least 500ms spacing', async () => {
    const callTimes: number[] = [];
    const httpService = {
      get: jest.fn(() => {
        callTimes.push(Date.now());
        return httpResponse(404, {});
      }),
    } as any;
    const client = new LrclibClientService(httpService);

    const first = client.getTrack({ trackName: 'A', artistName: 'B' });
    const second = client.getTrack({ trackName: 'C', artistName: 'D' });
    await jest.advanceTimersByTimeAsync(5000);
    await Promise.all([first, second]);

    expect(httpService.get).toHaveBeenCalledTimes(2);
    expect(callTimes[1] - callTimes[0]).toBeGreaterThanOrEqual(500);
  });

  it('retries once after a 429 and then succeeds', async () => {
    let calls = 0;
    const httpService = {
      get: jest.fn(() => {
        calls += 1;
        return calls === 1
          ? httpResponse(429, {}, { 'retry-after': '2' })
          : httpResponse(404, {});
      }),
    } as any;
    const client = new LrclibClientService(httpService);

    const pending = client.getTrack({ trackName: 'A', artistName: 'B' });
    await jest.advanceTimersByTimeAsync(5000);

    await expect(pending).resolves.toBeNull();
    expect(httpService.get).toHaveBeenCalledTimes(2);
  });

  it('throws a transient error when the 429 retry also fails', async () => {
    const httpService = {
      get: jest.fn(() => httpResponse(429, {}, { 'retry-after': '0' })),
    } as any;
    const client = new LrclibClientService(httpService);

    const pending = client.searchTracks({ trackName: 'A', artistName: 'B' });
    const assertion =
      expect(pending).rejects.toBeInstanceOf(LrclibTransientError);
    await jest.advanceTimersByTimeAsync(5000);
    await assertion;
    expect(httpService.get).toHaveBeenCalledTimes(2);
  });

  it('sends the required User-Agent header', async () => {
    const httpService = {
      get: jest.fn(() => httpResponse(404, {})),
    } as any;
    const client = new LrclibClientService(httpService);

    const pending = client.getTrack({ trackName: 'A', artistName: 'B' });
    await jest.advanceTimersByTimeAsync(1000);
    await pending;

    const [, config] = httpService.get.mock.calls[0];
    expect(config.headers['User-Agent']).toBe(
      'sonic-jam (github.com/ishan-codes-code)',
    );
    expect(config.timeout).toBe(8000);
  });
});
