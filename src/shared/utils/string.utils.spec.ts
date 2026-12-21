import { normalizeString } from './string.utils';

/** Byte-for-byte copy of normalizeString before the non-Latin fallback. */
function legacyNormalize(input: string): string {
  if (!input) return '';
  return input
    .toLowerCase()
    .trim()
    .replace(/\(.*?\)/g, '')
    .replace(/\[.*?\]/g, '')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const LATIN_INPUTS = [
  'Tum Hi Ho',
  'Tum Hi Ho (From "Aashiqui 2")',
  'Don’t Stop',
  "Don't Stop Believin'",
  'Hello, World!',
  '  spaced   out  ',
  'Song [Official Video]',
  'Track (Live) [Remix]',
  'Arijit Singh & Mithoon',
  'UPPERCASE TITLE',
  'with-dashes_and_underscores',
  'dots... and...',
  '100% Pure',
  'Café del Mar',
  'naïve façade (remix)',
];

describe('normalizeString', () => {
  it.each(LATIN_INPUTS.map((input) => [input]))(
    'leaves the working Latin key unchanged for %p',
    (input) => {
      expect(normalizeString(input)).toBe(legacyNormalize(input));
      expect(normalizeString(input)).not.toBe('');
    },
  );

  it('keeps the legacy Latin-only key for mixed-script strings', () => {
    const input = 'Tum Hi Ho تم هى هو';
    expect(legacyNormalize(input)).toBe('tum hi ho');
    expect(normalizeString(input)).toBe('tum hi ho');
  });

  it('returns non-empty distinct keys for non-Latin scripts', () => {
    const samples = ['تم هى هو', 'तुम ही हो', 'ਤੁਮ ਹੀ ਹੋ'];
    for (const sample of samples) {
      expect(legacyNormalize(sample)).toBe('');
    }
    const keys = samples.map(normalizeString);
    for (const key of keys) {
      expect(key).not.toBe('');
    }
    expect(new Set(keys).size).toBe(samples.length);
  });

  it('strips brackets in the non-Latin fallback too', () => {
    expect(normalizeString('تم هى هو (karaoke)')).toBe('تم هى هو');
  });

  it('still returns empty for bracket-only input', () => {
    expect(normalizeString('(...) [...]')).toBe('');
    expect(normalizeString('(From "X")')).toBe('');
    expect(normalizeString('')).toBe('');
  });
});
