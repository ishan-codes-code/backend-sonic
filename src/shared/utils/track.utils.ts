import { normalizeString } from './string.utils';

export interface TrackMetadata {
  title: string;
  artist: string;
  image: string | null;
  duration?: number | null;
  trackKey?: string | null;
  youtubeId?: string | null;
}

/**
 * Build the stored track key for a title/artist pair.
 *
 * The result is persisted in `songs.track_key`, so the format
 * (`<normalized title>-<normalized artist>`) must stay byte-identical:
 * changing it would orphan existing rows.
 */
export function buildTrackKey(title: string, artist: string): string | null {
  const normalizedTitle = normalizeString(title);
  const normalizedArtist = normalizeString(artist);

  if (!normalizedTitle || !normalizedArtist) return null;

  return `${normalizedTitle}-${normalizedArtist}`;
}
