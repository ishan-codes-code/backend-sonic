import { buildTrackKey } from './track.utils';

// Expected values lock the keys already stored in songs.track_key.
// Any change to buildTrackKey output would orphan existing rows, so
// it must fail this test.
const LOCKED_CASES: Array<[string, string, string | null]> = [
  ['Hello World', 'Some Artist', 'hello world-some artist'],
  ['Mapped Title', 'A One, A Two', 'mapped title-a one a two'],
  [
    '  Song (Live) [Remix]!  ',
    '  Artist  Name!! ',
    'song-artist name',
  ],
  ['Well-Known Song', 'A-Band', 'wellknown song-aband'],
  [
    'Tum Hi Ho (From "Aashiqui 2")',
    'Arijit Singh & Mithoon',
    'tum hi ho-arijit singh mithoon',
  ],
  ['Café del Mar', 'José Artist', 'caf del mar-jos artist'],
  ['तुम ही हो', 'Arijit Singh', 'तुम ही हो-arijit singh'],
  ['Tum Hi Ho', 'तम', 'tum hi ho-तम'],
  ['', 'Artist', null],
  ['Song', '', null],
  ['Song', '  ', null],
  ['!!!', 'Artist', null],
  ['Song', '!!!', null],
  ['(...) [...]', 'Artist', null],
];

describe('buildTrackKey', () => {
  it.each(LOCKED_CASES)(
    'locks the stored key for %p / %p',
    (title, artist, expected) => {
      expect(buildTrackKey(title, artist)).toBe(expected);
    },
  );
});
