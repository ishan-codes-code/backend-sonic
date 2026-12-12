import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DRIZZLE_PROVIDER } from '../../infrastructure/database/database.module';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import * as schema from '../../infrastructure/database/schema';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { ProgressSyncDto, RecordPlayDto } from './dto/listening.dto';
import { TasteSignalDto } from './dto/taste-signal.dto';
import { dbErrorDetails } from '../../shared/utils/db-error.utils';

// Per user+song progress state for syncProgress. lastTime is in seconds on
// the sample clock chosen in sampleTimeSeconds; lastSeenAtMs is the server
// receive time used only for the 30-minute idle reset.
interface ProgressTracker {
  lastPosition: number;
  lastTime: number;
  heard: number;
  locked: boolean;
  lastSeenAtMs: number;
}

@Injectable()
export class ListeningService {
  private readonly logger = new Logger(ListeningService.name);

  private static readonly MAX_PROGRESS_TRACKERS = 10_000;
  private static readonly PROGRESS_IDLE_RESET_MS = 30 * 60 * 1000;

  private readonly progressTrackers = new Map<string, ProgressTracker>();

  constructor(
    @Inject(DRIZZLE_PROVIDER)
    private readonly db: NeonHttpDatabase<typeof schema>,
  ) {}

  async recordPlay(userId: string, dto: RecordPlayDto) {
    if (dto.id) {
      const [updated] = await this.db
        .update(schema.listeningEvents)
        .set({
          ...(dto.durationListenedSeconds !== undefined
            ? {
                durationListenedSeconds: sql`GREATEST(COALESCE(${schema.listeningEvents.durationListenedSeconds}, 0), ${dto.durationListenedSeconds})`,
              }
            : {}),
          ...(dto.completed !== undefined
            ? {
                completed: sql`COALESCE(${schema.listeningEvents.completed}, false) OR ${dto.completed}`,
              }
            : {}),
        })
        .where(
          and(
            eq(schema.listeningEvents.id, dto.id),
            eq(schema.listeningEvents.userId, userId),
          ),
        )
        .returning();

      if (!updated) {
        throw new NotFoundException('Listening event not found');
      }

      return updated;
    }

    if (!dto.songId) {
      throw new BadRequestException(
        'Song id is required to create a listening event',
      );
    }

    const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000);

    // Check if same user played same song in last 30 minutes
    const lastEvent = await this.db.query.listeningEvents.findFirst({
      where: and(
        eq(schema.listeningEvents.userId, userId),
        eq(schema.listeningEvents.songId, dto.songId),
        gte(schema.listeningEvents.playedAt, thirtyMinutesAgo),
      ),
      orderBy: [desc(schema.listeningEvents.playedAt)],
    });

    // A completed row is locked: never update it again, including playedAt.
    // A replay that reaches 30s heard inserts a new row instead.
    if (lastEvent && !lastEvent.completed) {
      const newDuration = dto.durationListenedSeconds ?? 0;

      const [updated] = await this.db
        .update(schema.listeningEvents)
        .set({
          durationListenedSeconds: sql`GREATEST(COALESCE(${schema.listeningEvents.durationListenedSeconds}, 0), ${newDuration})`,
          completed: sql`COALESCE(${schema.listeningEvents.completed}, false) OR ${dto.completed ?? false}`,
          playedAt: sql`now()`,
        })
        .where(eq(schema.listeningEvents.id, lastEvent.id))
        .returning();
      return updated;
    }

    // Otherwise insert fresh record with foreign-key constraint safety
    try {
      const [newEvent] = await this.db
        .insert(schema.listeningEvents)
        .values({
          userId,
          songId: dto.songId,
          durationListenedSeconds: dto.durationListenedSeconds ?? 0,
          completed: dto.completed ?? false,
          playSource: dto.playSource ?? null,
        })
        .returning();

      return newEvent;
    } catch (error: any) {
      // Catch foreign key violations (Postgres code 23503)
      if (error && error.code === '23503') {
        throw new NotFoundException(`Song with id '${dto.songId}' not found`);
      }
      throw error;
    }
  }

  async getUserHistory(userId: string, limit: number, offset: number) {
    const history = await this.db.query.listeningEvents.findMany({
      where: eq(schema.listeningEvents.userId, userId),
      limit,
      offset,
      orderBy: [desc(schema.listeningEvents.playedAt)],
      with: {
        song: {
          columns: {
            id: true,
            trackName: true,
            albumName: true,
            image: true,
            duration: true,
            youtubeId: true,
          },
          with: {
            artists: {
              columns: {}, // We only need to fetch the related artist data, not the join table columns
              with: {
                artist: {
                  columns: {
                    id: true,
                    name: true,
                    normalizedName: true,
                  },
                },
              },
              orderBy: (sa, { asc }) => [asc(sa.position)],
            },
          },
        },
      },
    });

    // Flatten relations for easier consumption, following SongCatalogService pattern
    return history.map((event) => {
      const song = event.song;

      // Type guard to handle Drizzle's inference and avoid the "Property 'artists' does not exist" error
      const processedSong =
        song && !Array.isArray(song)
          ? {
              ...song,
              artists: (song as any).artists.map((sa: any) => sa.artist),
            }
          : null;

      return {
        ...event,
        song: processedSong,
      };
    });
  }

  async syncProgress(userId: string, dto: ProgressSyncDto) {
    try {
      const duration = dto?.duration ?? 0;
      const position = dto?.position ?? NaN;
      if (
        !dto?.mediaId ||
        !(duration > 0) ||
        !Number.isFinite(position) ||
        position < 0
      ) {
        return { success: true };
      }

      const nowSeconds = this.sampleTimeSeconds(dto);
      const seenAtMs = Date.now();
      const key = `${userId}:${dto.mediaId}`;
      let tracker = this.progressTrackers.get(key);
      if (
        tracker &&
        seenAtMs - tracker.lastSeenAtMs >
          ListeningService.PROGRESS_IDLE_RESET_MS
      ) {
        this.progressTrackers.delete(key);
        tracker = undefined;
      }

      if (
        tracker?.locked &&
        !(position <= 35 && position < tracker.lastPosition)
      ) {
        // Tail report after completion: write nothing until the song
        // restarts, i.e. position drops to <=35s below the last position.
        // Repeated reports at the completion position are tail, not restart.
        tracker.lastPosition = position;
        tracker.lastTime = nowSeconds;
        tracker.lastSeenAtMs = seenAtMs;
        this.rememberTracker(key, tracker);
        return { success: true };
      }

      if (!tracker || tracker.locked) {
        // First report, or a locked song restarting as above: new session.
        // A first position within 35s counts as heard from the start; a
        // later first position (seek, server restart) counts nothing yet.
        tracker = {
          lastPosition: position,
          lastTime: nowSeconds,
          heard: position <= 35 ? position : 0,
          locked: false,
          lastSeenAtMs: seenAtMs,
        };
      } else {
        const advance = position - tracker.lastPosition;
        const elapsed = nowSeconds - tracker.lastTime;
        if (advance > 0 && advance <= elapsed + 5 && elapsed <= 90) {
          tracker.heard += advance;
        }
        tracker.lastPosition = position;
        tracker.lastTime = nowSeconds;
        tracker.lastSeenAtMs = seenAtMs;
      }
      // Heard can pass the song length when parts are replayed; cap it.
      tracker.heard = Math.min(tracker.heard, duration);
      this.rememberTracker(key, tracker);

      if (tracker.heard >= 30) {
        const completed =
          duration - position <= 35 && tracker.heard >= duration / 2;
        await this.recordPlay(userId, {
          songId: dto.mediaId,
          durationListenedSeconds: Math.floor(tracker.heard),
          completed,
        });
        if (completed) {
          tracker.locked = true;
        }
      }
      return { success: true };
    } catch (error) {
      // Return 200 (success: true) even on failure to not disrupt RNTP background syncs
      const { code, message } = dbErrorDetails(error);
      this.logger.warn(
        `Progress sync failed for song ${dto.mediaId}` +
          (code !== undefined ? ` (code ${code})` : '') +
          `: ${message}`,
      );
      return { success: true };
    }
  }

  private sampleTimeSeconds(dto: ProgressSyncDto): number {
    // @rntp/player 5.13.0 stamps each tick with the device clock in the same
    // tick that reads position/duration (seconds): System.currentTimeMillis()
    // on Android, Date().timeIntervalSince1970 * 1000 on iOS. So timestamp
    // (epoch ms) is the sample time; fall back to server receive time only
    // when it is missing or unusable.
    return dto.timestamp && Number.isFinite(dto.timestamp) && dto.timestamp > 0
      ? dto.timestamp / 1000
      : Date.now() / 1000;
  }

  private rememberTracker(key: string, tracker: ProgressTracker) {
    this.progressTrackers.delete(key);
    this.progressTrackers.set(key, tracker);
    while (
      this.progressTrackers.size > ListeningService.MAX_PROGRESS_TRACKERS
    ) {
      const oldest = this.progressTrackers.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.progressTrackers.delete(oldest);
    }
  }

  async recordTasteSignal(userId: string, dto: TasteSignalDto) {
    try {
      const [newSignal] = await this.db
        .insert(schema.tasteSignals)
        .values({
          userId,
          songId: dto.songId,
          signalType: dto.signalType,
        })
        .returning();
      return newSignal;
    } catch (error) {
      // Fire-and-forget friendly
      return { success: true };
    }
  }

  async getRecentTasteSignals(userId: string, since: Date, limit: number) {
    const signals = await this.db.query.tasteSignals.findMany({
      where: and(
        eq(schema.tasteSignals.userId, userId),
        gte(schema.tasteSignals.createdAt, since),
      ),
      orderBy: [desc(schema.tasteSignals.createdAt)],
      limit,
      with: {
        song: {
          with: {
            artists: {
              with: {
                artist: true,
              },
              orderBy: (sa, { asc }) => [asc(sa.position)],
            },
          },
        },
      },
    });

    return signals.map((signal) => {
      const song = signal.song;
      const processedSong =
        song && !Array.isArray(song)
          ? {
              ...song,
              artists: (song as any).artists.map((sa: any) => sa.artist),
            }
          : null;

      return {
        ...signal,
        song: processedSong,
      };
    });
  }

  async deleteHistoryEvent(userId: string, eventId: string) {
    const [deleted] = await this.db
      .delete(schema.listeningEvents)
      .where(
        and(
          eq(schema.listeningEvents.id, eventId),
          eq(schema.listeningEvents.userId, userId),
        ),
      )
      .returning();

    if (!deleted) {
      throw new NotFoundException(
        'Listening event not found or you do not have permission to delete it',
      );
    }

    return { success: true, message: 'Listening event deleted successfully' };
  }
}
