import type { YtmSongCandidate } from '../../services/ytmusic.service';
import { normalizeString } from '../../shared/utils/string.utils';
import {
  matchNormalize,
  MIN_ACCEPT_SCORE,
  scoreCandidates,
} from './ytm-candidate-scorer';

// Real YTM rows, in YTM rank order.
const CANDIDATES: YtmSongCandidate[] = [
  {
    videoId: 'fsiPzT50ZiM',
    title: 'Tum Hi Ho',
    artists: ['Arijit Singh'],
    album: 'Aashiqui 2',
    durationSec: 262,
    thumbnail: null,
  },
  {
    videoId: 'BjL7AuPsmEk',
    title: 'Tum Hi Ho',
    artists: ['Arijit Singh'],
    album: 'Greatest Hits 3',
    durationSec: 263,
    thumbnail: null,
  },
  {
    videoId: 'MG0xTNVS2tw',
    title: 'Tum Hi Ho',
    artists: ['Mohammed Irfan', 'Aruna Arya Gupta'],
    album: 'Tum Hi Ho',
    durationSec: 274,
    thumbnail: null,
  },
  {
    videoId: 'Z_Pr3Z9jz8I',
    title: 'Humdard',
    artists: ['Arijit Singh', 'Mithoon'],
    album: 'Ek Villain',
    durationSec: 261,
    thumbnail: null,
  },
  {
    videoId: 'sG0ILcsWp0Y',
    title: 'Tere Bina',
    artists: ['Arijit Singh', 'Aakanksha Sharma'],
    album: '1921',
    durationSec: 252,
    thumbnail: null,
  },
  {
    videoId: 'ne_wbedofBc',
    title: 'Sapno Me Tum Hi Ho',
    artists: ['Arjit Singh'],
    album: 'Sapno Me Tum Hi Ho',
    durationSec: 157,
    thumbnail: null,
  },
  {
    videoId: 'TpdeIwrzGjQ',
    title: 'Tu Hi Hai Aashiqui',
    artists: ['Arijit Singh'],
    album: 'Desi Songs',
    durationSec: 299,
    thumbnail: null,
  },
  {
    videoId: '3pkgsqxwcKY',
    title: 'Tu Hi Hai Aashiqui',
    artists: ['Arijit Singh'],
    album: 'Unsolved',
    durationSec: 299,
    thumbnail: null,
  },
  {
    videoId: '6VSvbONQVA0',
    title: 'تم هى هو',
    artists: ['ASSYIFA'],
    album: 'تم هى هو',
    durationSec: 153,
    thumbnail: null,
  },
  {
    videoId: 'tqgJUBAC0U0',
    title: 'Tu Meri Zindagi Hai (First Look Audio)',
    artists: ['Vishal Mishra', 'Super Cassettes Industries Private Limited'],
    album: 'same',
    durationSec: 62,
    thumbnail: null,
  },
];

function byId(result: ReturnType<typeof scoreCandidates>, videoId: string) {
  return result.scored.find((entry) => entry.candidate.videoId === videoId)!;
}

describe('ytm-candidate-scorer', () => {
  it('(A) full expectations pick the original album over the compilation', () => {
    const result = scoreCandidates(
      {
        track: 'Tum Hi Ho',
        artists: ['Arijit Singh'],
        album: 'Aashiqui 2 (Original Motion Picture Soundtrack)',
        durationSec: 262,
      },
      CANDIDATES,
    );

    expect(result.best?.videoId).toBe('fsiPzT50ZiM');
    const best = byId(result, 'fsiPzT50ZiM');
    const compilation = byId(result, 'BjL7AuPsmEk');
    expect(best.score).toBe(103);
    expect(compilation.score).toBe(72);
    expect(compilation.score).toBeLessThan(best.score);
    expect(compilation.penalty).toBe(-10);
  });

  it('(B) without album/duration the original still wins; wrong artists rejected', () => {
    const result = scoreCandidates(
      { track: 'Tum Hi Ho', artists: ['Arijit Singh'] },
      CANDIDATES,
    );

    expect(result.best?.videoId).toBe('fsiPzT50ZiM');
    expect(byId(result, 'MG0xTNVS2tw').rejectReason).toBe('artist');
  });

  it('(C) fuzzy artist name still matches the right song', () => {
    const result = scoreCandidates(
      { track: 'Sapno Me Tum Hi Ho', artists: ['Arijit Singh'] },
      CANDIDATES,
    );

    expect(result.best?.videoId).toBe('ne_wbedofBc');
  });

  it('(D) wrong titles are rejected by the title gate', () => {
    const result = scoreCandidates(
      { track: 'Tum Hi Ho', artists: ['Arijit Singh'] },
      CANDIDATES,
    );

    expect(byId(result, 'Z_Pr3Z9jz8I').rejectReason).toBe('title');
    expect(byId(result, 'sG0ILcsWp0Y').rejectReason).toBe('title');
  });

  it('(E) nothing acceptable when duration and tags rule out the only title match', () => {
    const result = scoreCandidates(
      {
        track: 'Tu Meri Zindagi Hai',
        artists: ['Vishal Mishra'],
        durationSec: 240,
      },
      CANDIDATES,
    );

    expect(result.best).toBeNull();
    expect(result.scored.every((entry) => !entry.accepted)).toBe(true);
  });

  it('(F) excluded ids are skipped and the next best is chosen', () => {
    const result = scoreCandidates(
      { track: 'Tum Hi Ho', artists: ['Arijit Singh'] },
      CANDIDATES,
      new Set(['fsiPzT50ZiM']),
    );

    expect(byId(result, 'fsiPzT50ZiM').rejectReason).toBe('excluded');
    expect(result.best?.videoId).toBe('BjL7AuPsmEk');
  });

  it('rejects a partial title overlap below TITLE_MIN', () => {
    const partial: YtmSongCandidate = {
      videoId: 'ne_wbedofBc',
      title: 'Sapno Me Tum Hi Ho',
      artists: ['Arjit Singh'],
      album: 'Sapno Me Tum Hi Ho',
      durationSec: 157,
      thumbnail: null,
    };
    const result = scoreCandidates(
      { track: 'Tum Hi Ho', artists: ['Arijit Singh'] },
      [partial],
    );

    expect(result.best).toBeNull();
    expect(result.scored[0].rejectReason).toBe('title');
  });

  it('does not collapse distinct mixed-script titles to the same key', () => {
    const requested = 'Song One الأخرى';
    const candidate: YtmSongCandidate = {
      videoId: 'mixed1',
      title: 'Song One تم هى هو',
      artists: ['Arijit Singh'],
      album: null,
      durationSec: null,
      thumbnail: null,
    };
    // Legacy keys are identical; the matcher must still tell them apart.
    expect(normalizeString(requested)).toBe('song one');
    expect(normalizeString(candidate.title)).toBe('song one');
    expect(matchNormalize(requested)).not.toBe(matchNormalize(candidate.title));

    const result = scoreCandidates(
      { track: requested, artists: ['Arijit Singh'] },
      [candidate],
    );

    expect(result.best).toBeNull();
    expect(result.scored[0].rejectReason).toBe('title');
  });

  it('(G) a karaoke version of the right title is rejected', () => {
    const karaoke: YtmSongCandidate = {
      videoId: 'karaoke1',
      title: 'Tum Hi Ho (Karaoke Version)',
      artists: ['Arijit Singh'],
      album: null,
      durationSec: 262,
      thumbnail: null,
    };
    const result = scoreCandidates(
      { track: 'Tum Hi Ho', artists: ['Arijit Singh'] },
      [...CANDIDATES, karaoke],
    );

    expect(byId(result, 'karaoke1').rejectReason).toMatch(/^bad-tag:/);
  });

  it('applies a soft penalty (not a reject) for relative tags like remix', () => {
    const remix: YtmSongCandidate = {
      videoId: 'remix1',
      title: 'Tum Hi Ho (Remix)',
      artists: ['Arijit Singh'],
      album: null,
      durationSec: 262,
      thumbnail: null,
    };
    const result = scoreCandidates(
      { track: 'Tum Hi Ho', artists: ['Arijit Singh'] },
      [remix],
    );

    const entry = byId(result, 'remix1');
    expect(entry.accepted).toBe(true);
    expect(entry.penalty).toBe(-8);
    expect(entry.score).toBe(78);
  });

  it('carries component scores that sum to the total', () => {
    const result = scoreCandidates(
      {
        track: 'Tum Hi Ho',
        artists: ['Arijit Singh'],
        album: 'Aashiqui 2 (Original Motion Picture Soundtrack)',
        durationSec: 262,
      },
      CANDIDATES,
    );

    for (const entry of result.scored.filter((item) => item.accepted)) {
      expect(
        entry.titleScore +
          entry.artistScore +
          entry.albumScore +
          entry.durationScore +
          entry.rankBonus +
          entry.penalty,
      ).toBeCloseTo(entry.score, 10);
      expect(entry.score).toBeGreaterThanOrEqual(MIN_ACCEPT_SCORE);
    }
  });
});
