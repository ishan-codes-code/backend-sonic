export interface SyncedLine {
  t: number;
  text: string;
}

// [mm:ss], [mm:ss.x], [mm:ss.xx] or [mm:ss.xxx] at the start of a group.
const TIMESTAMP_PATTERN = /^(\d+):(\d{1,2})(?:\.(\d{1,3}))?$/;

const METADATA_TAGS = new Set([
  'ar',
  'ti',
  'al',
  'au',
  'by',
  'offset',
  'length',
  're',
  've',
  'tool',
  'id',
]);

/**
 * Parse LRC text into timed lines sorted by time (milliseconds).
 *
 * Leading bracket groups are consumed left to right while they are
 * timestamps or recognized metadata tags ([ar:], [ti:], [al:], [au:],
 * [by:], [offset:], [length:], [re:], [ve:], [tool:], [id:]). Consumption
 * stops at any other group, which stays part of the line text. Lines with
 * no timestamp or with empty text are dropped.
 */
export function parseLrc(input: string | null | undefined): SyncedLine[] {
  if (!input) return [];

  const lines: SyncedLine[] = [];
  for (const rawLine of input.split(/\r\n|\r|\n/)) {
    let rest = rawLine.trimStart();
    const times: number[] = [];

    while (rest.startsWith('[')) {
      const close = rest.indexOf(']');
      if (close === -1) break;
      const group = rest.slice(1, close);
      const ms = timestampToMs(group);
      if (ms !== null) {
        times.push(ms);
        rest = rest.slice(close + 1);
        continue;
      }
      if (isMetadataGroup(group)) {
        rest = rest.slice(close + 1);
        continue;
      }
      break;
    }

    const text = rest.trim();
    if (times.length === 0 || !text) continue;
    for (const t of times) {
      lines.push({ t, text });
    }
  }

  lines.sort((a, b) => a.t - b.t);
  return lines;
}

export function derivePlainText(lines: SyncedLine[]): string {
  return lines.map((line) => line.text).join('\n');
}

function isMetadataGroup(group: string): boolean {
  const colon = group.indexOf(':');
  if (colon === -1) return false;
  return METADATA_TAGS.has(group.slice(0, colon).trim().toLowerCase());
}

function timestampToMs(group: string): number | null {
  const match = TIMESTAMP_PATTERN.exec(group.trim());
  if (!match) return null;

  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  const fraction = match[3] ?? '';
  const fractionMs =
    fraction.length === 1
      ? Number(fraction) * 100
      : fraction.length === 2
        ? Number(fraction) * 10
        : Number(fraction || 0);

  return minutes * 60_000 + seconds * 1000 + fractionMs;
}
