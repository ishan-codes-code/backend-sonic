export function normalizeString(input: string): string {
  if (!input) return '';
  const legacy = input
    .toLowerCase()
    .trim()
    .replace(/\(.*?\)/g, '') // remove brackets
    .replace(/\[.*?\]/g, '')
    .replace(/[^a-z0-9\s]/g, '') // remove symbols
    .replace(/\s+/g, ' ')
    .trim();
  if (legacy) return legacy;

  // Fallback for non-Latin text (which the legacy pipeline erases entirely):
  // keep Unicode letters, numbers and combining marks (Indic vowel signs are
  // combining marks, so \p{M} must stay). Only reached when legacy is empty,
  // so every key that works today is unchanged.
  return input
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/\(.*?\)/g, '')
    .replace(/\[.*?\]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}
