const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

function validId(value: unknown): string | null {
  return typeof value === 'string' && VIDEO_ID_PATTERN.test(value)
    ? value
    : null;
}

function hostOf(url: URL): string {
  return url.hostname.toLowerCase();
}

/**
 * Extract an 11-char YouTube video id from watch/shorts/embed/live URLs,
 * youtu.be links, or a bare id. Returns null for anything else. Never throws.
 */
export function extractYoutubeId(input: string): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const bare = validId(trimmed);
  if (bare) return bare;

  let url: URL;
  try {
    const withScheme =
      /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) || trimmed.startsWith('//')
        ? trimmed
        : `https://${trimmed}`;
    url = new URL(withScheme);
  } catch {
    return null;
  }

  const host = hostOf(url);
  if (
    host === 'youtube.com' ||
    host === 'www.youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com'
  ) {
    const path = url.pathname;
    if (path === '/watch') {
      return validId(url.searchParams.get('v'));
    }
    for (const prefix of ['/shorts/', '/embed/', '/live/']) {
      if (path.startsWith(prefix)) {
        return validId(path.slice(prefix.length).split('/')[0]);
      }
    }
    return null;
  }

  if (host === 'youtu.be') {
    return validId(url.pathname.split('/').filter(Boolean)[0] ?? null);
  }

  return null;
}
