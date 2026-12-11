import { cleanTitle, matchLyrics } from './lyrics-matcher';
import type { LrclibTrack } from './lrclib-client.service';

function makeTrack(overrides: Partial<LrclibTrack> = {}): LrclibTrack {
  return {
    id: 1,
    trackName: 'Song',
    artistName: 'Artist',
    albumName: 'Album',
    durationSec: 200,
    instrumental: false,
    plainLyrics: 'plain words',
    syncedLyrics: null,
    ...overrides,
  };
}

function makeClient() {
  return {
    getTrack: jest.fn(),
    searchTracks: jest.fn(),
  };
}

const baseInput = {
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  durationSec: 200,
};

describe('matchLyrics', () => {
  it('accepts a /get hit', async () => {
    const client = makeClient();
    client.getTrack.mockResolvedValue(
      makeTrack({ syncedLyrics: '[00:01.00]Hi' }),
    );

    const result = await matchLyrics(client, baseInput);

    expect(result.status).toBe('synced');
    expect(result.step).toBe('get');
    expect(client.searchTracks).not.toHaveBeenCalled();
  });

  it('falls back to search when /get misses', async () => {
    const client = makeClient();
    client.getTrack.mockResolvedValue(null);
    client.searchTracks.mockResolvedValue([makeTrack()]);

    const result = await matchLyrics(client, baseInput);

    expect(result.status).toBe('plain');
    expect(result.step).toBe('search');
  });

  it('falls through to search when a /get hit has only junk synced lyrics', async () => {
    const client = makeClient();
    client.getTrack.mockResolvedValue(
      makeTrack({ syncedLyrics: '[ar:Artist]', plainLyrics: null }),
    );
    client.searchTracks.mockResolvedValue([makeTrack({ id: 9 })]);

    const result = await matchLyrics(client, baseInput);

    expect(client.getTrack).toHaveBeenCalledTimes(1);
    expect(result.track?.id).toBe(9);
    expect(result.status).toBe('plain');
    expect(result.step).toBe('search');
  });

  it('falls back to plain on a /get hit whose synced lyrics are junk', async () => {
    const client = makeClient();
    client.getTrack.mockResolvedValue(
      makeTrack({ syncedLyrics: '[ar:Artist]', plainLyrics: 'words' }),
    );

    const result = await matchLyrics(client, baseInput);

    expect(result.status).toBe('plain');
    expect(result.step).toBe('get');
    expect(client.searchTracks).not.toHaveBeenCalled();
  });

  it('prefers a plain candidate over junk-synced-only candidates', async () => {
    const client = makeClient();
    client.searchTracks.mockResolvedValue([
      makeTrack({ id: 2, syncedLyrics: '[ar:Artist]', plainLyrics: null }),
      makeTrack({ id: 3 }),
    ]);

    const result = await matchLyrics(client, {
      title: 'Song',
      artist: 'Artist',
      durationSec: 200,
    });

    expect(result.track?.id).toBe(3);
    expect(result.status).toBe('plain');
  });

  it('skips /get when the album is missing', async () => {
    const client = makeClient();
    client.searchTracks.mockResolvedValue([
      makeTrack({ syncedLyrics: '[00:01.00]Hi' }),
    ]);

    const result = await matchLyrics(client, {
      title: 'Song',
      artist: 'Artist',
      durationSec: 200,
    });

    expect(client.getTrack).not.toHaveBeenCalled();
    expect(result.status).toBe('synced');
    expect(result.step).toBe('search');
  });

  it('drops search candidates more than 3s away', async () => {
    const client = makeClient();
    client.searchTracks.mockResolvedValue([
      makeTrack({ id: 2, durationSec: 210, syncedLyrics: '[00:01.00]Far' }),
      makeTrack({ id: 3, durationSec: 202 }),
    ]);

    const result = await matchLyrics(client, {
      title: 'Song',
      artist: 'Artist',
      durationSec: 200,
    });

    expect(result.track?.id).toBe(3);
    expect(result.status).toBe('plain');
  });

  it('prefers synced candidates over closer plain ones', async () => {
    const client = makeClient();
    client.searchTracks.mockResolvedValue([
      makeTrack({ id: 2, durationSec: 200 }),
      makeTrack({
        id: 3,
        durationSec: 202,
        syncedLyrics: '[00:01.00]Synced',
        plainLyrics: null,
      }),
    ]);

    const result = await matchLyrics(client, {
      title: 'Song',
      artist: 'Artist',
      durationSec: 200,
    });

    expect(result.track?.id).toBe(3);
    expect(result.status).toBe('synced');
  });

  it('drops instrumental candidates when a vocal candidate remains', async () => {
    const client = makeClient();
    client.searchTracks.mockResolvedValue([
      makeTrack({
        id: 2,
        durationSec: 200,
        instrumental: true,
        plainLyrics: null,
      }),
      makeTrack({ id: 3, durationSec: 202 }),
    ]);

    const result = await matchLyrics(client, {
      title: 'Song',
      artist: 'Artist',
      durationSec: 200,
    });

    expect(result.track?.id).toBe(3);
    expect(result.status).toBe('plain');
  });

  it('accepts an instrumental candidate when nothing else remains', async () => {
    const client = makeClient();
    client.searchTracks.mockResolvedValue([
      makeTrack({ instrumental: true, plainLyrics: null }),
    ]);

    const result = await matchLyrics(client, {
      title: 'Song',
      artist: 'Artist',
      durationSec: 200,
    });

    expect(result.status).toBe('instrumental');
    expect(result.step).toBe('search');
  });

  it('retries search once with a cleaned title', async () => {
    const client = makeClient();
    client.getTrack.mockResolvedValue(null);
    client.searchTracks.mockImplementation(
      async ({ trackName }: { trackName: string }) =>
        trackName === 'Kesariya' ? [makeTrack()] : [],
    );

    const result = await matchLyrics(client, {
      title: 'Kesariya (From Brahmastra)',
      artist: 'Artist',
      album: 'Album',
      durationSec: 200,
    });

    expect(result.status).toBe('plain');
    expect(result.step).toBe('cleaned-title');
    expect(client.searchTracks).toHaveBeenCalledTimes(2);
    expect(client.searchTracks).toHaveBeenLastCalledWith({
      trackName: 'Kesariya',
      artistName: 'Artist',
    });
  });

  it('reports a miss when nothing matches', async () => {
    const client = makeClient();
    client.searchTracks.mockResolvedValue([]);

    const result = await matchLyrics(client, {
      title: 'Song',
      artist: 'Artist',
      durationSec: 200,
    });

    expect(result.status).toBe('none');
    expect(result.step).toBe('miss');
    expect(result.track).toBeNull();
    // Title is already clean, so no cleaned-title retry happens.
    expect(client.searchTracks).toHaveBeenCalledTimes(1);
  });

  it('rounds the input duration to whole seconds before comparing', async () => {
    const client = makeClient();
    client.searchTracks.mockResolvedValue([makeTrack({ durationSec: 204 })]);

    // 200.6 rounds to 201; |204 - 201| = 3 is within tolerance.
    const result = await matchLyrics(client, {
      title: 'Song',
      artist: 'Artist',
      durationSec: 200.6,
    });

    expect(result.status).toBe('plain');
    expect(result.durationDiffSec).toBe(3);
  });
});

describe('cleanTitle', () => {
  it('strips bracketed text', () => {
    expect(cleanTitle('Kesariya (From Brahmastra)')).toBe('Kesariya');
    expect(cleanTitle('Song [Remix]')).toBe('Song');
    expect(cleanTitle('Song (feat. Someone)')).toBe('Song');
  });

  it('strips a trailing feat./ft. credit', () => {
    expect(cleanTitle('Song feat. Someone')).toBe('Song');
    expect(cleanTitle('Song ft Someone')).toBe('Song');
  });

  it('collapses whitespace', () => {
    expect(cleanTitle('  Song   (Live)  ')).toBe('Song');
  });
});
