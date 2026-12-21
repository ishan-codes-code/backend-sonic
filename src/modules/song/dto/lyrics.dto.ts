import type { SyncedLine } from '../lrc-parser';
import type { LyricsStatus } from '../lyrics-matcher';

export interface LyricsResponseDto {
  status: LyricsStatus;
  synced: SyncedLine[] | null;
  plain: string | null;
  source: 'lrclib' | null;
}
