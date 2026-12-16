import { HttpService } from '@nestjs/axios';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { lastValueFrom } from 'rxjs';
import { DRIZZLE_PROVIDER } from '../../infrastructure/database/database.module';
import * as schema from '../../infrastructure/database/schema';
import {
  SONIC_WEB_SYNC_DEBOUNCE_MS_DEFAULT,
  SONIC_WEB_URL_DEFAULT,
} from '../../infrastructure/config/runtime-config';
import { normalizeString } from '../../shared/utils/string.utils';
import { SongCatalogService } from '../song/song-catalog.service';
import { ArtistService } from '../song/artist.service';

/** Outbound timeout for every sonic-web call. */
export const SHARING_TIMEOUT_MS = 8_000;

/** How often pending publishes/revocations are retried. */
export const SHARING_SWEEP_INTERVAL_MS = 10 * 60_000;

/** sonic-web share ids: exactly 10 alphanumeric characters. */
export const SHARE_ID_PATTERN = /^[A-Za-z0-9]{10}$/;

const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

/** Missing-song insert chunk size for save-copy (one round trip per chunk). */
const SAVE_INSERT_CHUNK_SIZE = 100;

/**
 * Prefix of the deterministic placeholder r2_key stored on metadata-only
 * song rows created by save-copy. It can never collide with a real key
 * (local: `songs/<youtubeId>.m4a`, r2: `<youtubeId>.m4a`) and every
 * existence check treats it as missing: local parsing only accepts the
 * `songs/<youtubeId>.m4a` form, and R2 listings use the `songs/` prefix.
 * The worker overwrites it via `SongCatalogService.updateR2Key` when the
 * real file is downloaded.
 */
export const PENDING_R2_KEY_PREFIX = 'pending/';

export function buildPlaceholderR2Key(youtubeId: string): string {
  return `${PENDING_R2_KEY_PREFIX}${youtubeId}.pending`;
}

export function isPlaceholderR2Key(r2Key: string | null | undefined): boolean {
  return typeof r2Key === 'string' && r2Key.startsWith(PENDING_R2_KEY_PREFIX);
}

export interface SonicWebTrack {
  youtubeId: string;
  trackName: string;
  artists: string[];
  albumName?: string;
  duration: number;
  image?: string;
  externalId?: string;
}

export interface SonicWebBody {
  name: string;
  description: string;
  tracks: SonicWebTrack[];
}

export interface SharedSnapshot {
  name: string;
  description: string | null;
  tracks: any[];
}

function artistNameOf(entry: any): string {
  const name = entry?.artist?.name ?? entry?.name;
  return typeof name === 'string' ? name.trim() : '';
}

/** Map one stored song row to the sonic-web track shape, or null to drop it. */
export function toSonicWebTrack(song: any): SonicWebTrack | null {
  const youtubeId = song?.youtubeId;
  if (typeof youtubeId !== 'string' || !YOUTUBE_ID_PATTERN.test(youtubeId)) {
    return null;
  }
  const trackName =
    typeof song.trackName === 'string' ? song.trackName.trim() : '';
  if (!trackName) return null;

  const artists = (Array.isArray(song.artists) ? song.artists : [])
    .map(artistNameOf)
    .filter(Boolean)
    .slice(0, 50);
  if (artists.length === 0) return null;

  const rawDuration = song.duration;
  if (
    typeof rawDuration !== 'number' ||
    !Number.isFinite(rawDuration) ||
    rawDuration <= 0
  ) {
    return null;
  }

  const track: SonicWebTrack = {
    youtubeId,
    trackName,
    artists,
    duration: Math.round(rawDuration),
  };
  if (typeof song.albumName === 'string' && song.albumName.trim()) {
    track.albumName = song.albumName;
  }
  if (typeof song.image === 'string' && song.image.startsWith('https://')) {
    track.image = song.image;
  }
  if (typeof song.externalId === 'string' && song.externalId.trim()) {
    track.externalId = song.externalId;
  }
  return track;
}

/**
 * Build the sonic-web POST/PUT body from a loaded playlist (with songs and
 * artists). Invalid tracks are dropped so sonic-web validation passes.
 */
export function buildSonicWebBody(playlist: any): SonicWebBody {
  const entries: any[] = Array.isArray(playlist?.songs) ? playlist.songs : [];
  const tracks: SonicWebTrack[] = [];
  for (const entry of entries) {
    const song = entry?.song ?? entry;
    const mapped = toSonicWebTrack(song);
    if (mapped) tracks.push(mapped);
    if (tracks.length >= 500) break;
  }
  return {
    name: typeof playlist?.name === 'string' ? playlist.name.trim() : '',
    description:
      typeof playlist?.description === 'string' ? playlist.description : '',
    tracks,
  };
}

interface RemoteResult {
  status: number;
  data: any;
}

const SHARING_UNAVAILABLE_MESSAGE =
  'Playlist sharing is temporarily unavailable. Try again later.';
const SHARING_RATE_LIMITED_MESSAGE =
  'Playlist sharing is rate limited. Try again later.';

/**
 * Publishes playlist snapshots to sonic-web and keeps them in sync.
 *
 * `isPublic` means "published on sonic-web". Publishing is the only call
 * the user waits on (it returns the share id); edits while public and
 * revokes are fire-and-forget, with `sharePending` plus the sweep as the
 * durable retry. The share secret is never logged.
 */
@Injectable()
export class SharingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SharingService.name);
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private sweeping = false;
  private readonly shareQueues = new Map<string, Promise<void>>();
  private readonly syncTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    @Inject(DRIZZLE_PROVIDER)
    private readonly db: NeonHttpDatabase<typeof schema>,
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    private readonly songCatalogService: SongCatalogService,
    private readonly artistService: ArtistService,
  ) {}

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      void this.sweepNow();
    }, SHARING_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    // No flush: every scheduled sync committed sharePending=true first,
    // so the next boot's sweep retries whatever was still debounced.
    for (const timer of this.syncTimers.values()) clearTimeout(timer);
    this.syncTimers.clear();
  }

  /**
   * Trailing debounce for public-playlist syncs, in ms. Reads
   * `SONIC_WEB_SYNC_DEBOUNCE_MS` (default 5m); unparsable values fall back
   * to the default and negatives clamp to 0, which disables the debounce.
   */
  private syncDebounceMs(): number {
    const raw =
      this.configService.get<string>('SONIC_WEB_SYNC_DEBOUNCE_MS') ??
      SONIC_WEB_SYNC_DEBOUNCE_MS_DEFAULT;
    const parsed = Math.floor(Number(raw));
    if (!Number.isFinite(parsed)) return Number(SONIC_WEB_SYNC_DEBOUNCE_MS_DEFAULT);
    return Math.max(0, parsed);
  }

  private baseUrl(): string {
    const configured =
      this.configService.get<string>('SONIC_WEB_URL') || SONIC_WEB_URL_DEFAULT;
    return configured.replace(/\/+$/, '');
  }

  // ─── Exception factories ─────────────────────────────────────────────────

  private unavailableError(): HttpException {
    return new HttpException(
      { message: SHARING_UNAVAILABLE_MESSAGE, code: 'SHARING_UNAVAILABLE' },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }

  private rateLimitedError(): HttpException {
    return new HttpException(
      { message: SHARING_RATE_LIMITED_MESSAGE, code: 'SHARING_RATE_LIMITED' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private shareNotFoundError(): HttpException {
    return new HttpException(
      { message: 'Shared playlist not found.', code: 'SHARE_NOT_FOUND' },
      HttpStatus.NOT_FOUND,
    );
  }

  /** Map a failed publish response to the exception the caller waits on. */
  private publishErrorFor(status: number): HttpException {
    if (status === 429) return this.rateLimitedError();
    if (status === 400) {
      return new BadRequestException(
        'This playlist could not be published. Add songs and check its name, then try again.',
      );
    }
    return this.unavailableError();
  }

  // ─── Remote calls (never log the secret) ─────────────────────────────────

  private async remote(
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    body?: unknown,
    secret?: string,
  ): Promise<RemoteResult> {
    const url = `${this.baseUrl()}${path}`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (secret) headers['authorization'] = `Bearer ${secret}`;
    const config = {
      headers,
      timeout: SHARING_TIMEOUT_MS,
      validateStatus: () => true,
    };
    try {
      const raw =
        method === 'get'
          ? this.httpService.get(url, config)
          : method === 'post'
            ? this.httpService.post(url, body, config)
            : method === 'put'
              ? this.httpService.put(url, body, config)
              : this.httpService.delete(url, config);
      const response: any =
        raw && typeof (raw as any).subscribe === 'function'
          ? await lastValueFrom(raw as any)
          : await raw;
      return { status: response.status, data: response.data };
    } catch (error: any) {
      // Network failure / timeout / non-2xx surfaced as a rejection.
      return { status: error?.response?.status ?? 0, data: undefined };
    }
  }

  private is2xx(status: number): boolean {
    return status >= 200 && status < 300;
  }

  // ─── DB helpers ──────────────────────────────────────────────────────────

  private async loadPlaylist(playlistId: string) {
    return this.db.query.playlist.findFirst({
      where: eq(schema.playlist.id, playlistId),
      with: {
        songs: {
          with: {
            song: {
              with: {
                artists: {
                  with: { artist: true },
                  orderBy: [asc(schema.songArtists.position)],
                },
              },
            },
          },
          orderBy: [asc(schema.playlistSongs.position)],
        },
      },
    });
  }

  /**
   * Run sharing operations for one playlist strictly one after another.
   * Each task re-reads the playlist row when it runs, so queued work
   * always acts on the latest state. The map entry is dropped when idle.
   */
  private enqueue(playlistId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.shareQueues.get(playlistId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.shareQueues.set(playlistId, tail);
    void tail.then(() => {
      if (this.shareQueues.get(playlistId) === tail) {
        this.shareQueues.delete(playlistId);
      }
    });
    return run;
  }

  /** Log-safe error identifier: a DB/code string or class name, never a message. */
  private safeErrorCode(error: unknown): string {
    const err: any = error;
    const code = err?.code ?? err?.cause?.code;
    if (typeof code === 'string' && code) return code;
    return err?.constructor?.name ?? 'Error';
  }

  /**
   * Set sharePending only when the playlist's current public state still
   * matches the operation that just ran (re-read at clear/set time), so a
   * late sync success cannot clear a newer revoke intent and vice versa.
   */
  private snapshotTime(value: unknown): number | null {
    if (value instanceof Date) {
      const time = value.getTime();
      return Number.isFinite(time) ? time : null;
    }
    if (typeof value === 'string' || typeof value === 'number') {
      const time = new Date(value).getTime();
      return Number.isFinite(time) ? time : null;
    }
    return null;
  }

  /** True when no newer edit landed after the snapshot was loaded. */
  private isSnapshotCurrent(currentUpdatedAt: unknown, expected: unknown): boolean {
    const expectedTime = this.snapshotTime(expected);
    if (expectedTime === null) return true;
    const currentTime = this.snapshotTime(currentUpdatedAt);
    return currentTime === null || currentTime === expectedTime;
  }

  private async setPendingIfState(
    playlistId: string,
    pending: boolean,
    expectPublic: boolean,
    expectedUpdatedAt?: unknown,
  ): Promise<void> {
    const current: any = await this.db.query.playlist.findFirst({
      where: eq(schema.playlist.id, playlistId),
      columns: { isPublic: true, updatedAt: true },
    });
    if (!current || current.isPublic !== expectPublic) return;
    // Clearing is conditional on the delivered snapshot: a newer edit
    // (newer updatedAt) keeps its pending flag for the sweep to retry.
    if (!pending && !this.isSnapshotCurrent(current.updatedAt, expectedUpdatedAt)) {
      return;
    }
    await this.db
      .update(schema.playlist)
      .set({ sharePending: pending })
      .where(eq(schema.playlist.id, playlistId));
  }

  /**
   * Persist credentials of a just-created remote share. Returns false when
   * no row was updated (playlist gone or no longer public); throws on DB
   * failure. Callers must revoke the orphaned share on false/throw.
   */
  private async persistCreatedShare(
    playlistId: string,
    shareId: string,
    shareSecret: string,
    markPublic: boolean,
    expectedUpdatedAt?: unknown,
  ): Promise<boolean> {
    // Store the new credentials regardless, but clear pending only when
    // the delivered snapshot is still current; a newer edit keeps it.
    let sharePending = false;
    if (this.snapshotTime(expectedUpdatedAt) !== null) {
      const current: any = await this.db.query.playlist.findFirst({
        where: eq(schema.playlist.id, playlistId),
        columns: { updatedAt: true },
      });
      if (current && !this.isSnapshotCurrent(current.updatedAt, expectedUpdatedAt)) {
        sharePending = true;
      }
    }
    const where = markPublic
      ? eq(schema.playlist.id, playlistId)
      : and(
          eq(schema.playlist.id, playlistId),
          eq(schema.playlist.isPublic, true),
        );
    const rows = await this.db
      .update(schema.playlist)
      .set(
        markPublic
          ? { shareId, shareSecret, isPublic: true, sharePending }
          : { shareId, shareSecret, sharePending },
      )
      .where(where)
      .returning({ id: schema.playlist.id });
    return rows.length > 0;
  }

  /** Revoke a just-created share that could not be recorded; queue it if that fails. */
  private async revokeOrphanedShare(shareId: string, secret: string): Promise<void> {
    try {
      const done = await this.revokeRemote(shareId, secret);
      if (!done) {
        await this.db
          .insert(schema.shareRevocations)
          .values({ shareId, shareSecret: secret })
          .onConflictDoNothing();
      }
    } catch (error) {
      this.logger.error(
        `Failed to revoke orphaned share ${shareId} (${this.safeErrorCode(error)})`,
      );
    }
  }

  private async setSharePending(playlistId: string, pending: boolean) {
    await this.db
      .update(schema.playlist)
      .set({ sharePending: pending })
      .where(eq(schema.playlist.id, playlistId));
  }

  // ─── Publish (the one call the user waits on) ────────────────────────────

  /**
   * Publish a private playlist to sonic-web and mark it public. Reuses the
   * existing share id via PUT when the playlist was previously revoked.
   * On failure the playlist stays private (`isPublic` unchanged).
   */
  async publish(playlistId: string): Promise<void> {
    this.cancelScheduledSync(playlistId);
    return this.enqueue(playlistId, () => this.doPublish(playlistId));
  }

  private async doPublish(playlistId: string): Promise<void> {
    const playlist: any = await this.loadPlaylist(playlistId);
    if (!playlist) {
      throw new NotFoundException('Playlist not found');
    }
    const body = buildSonicWebBody(playlist);
    if (body.tracks.length === 0) {
      throw new BadRequestException(
        'Add at least one song to this playlist before publishing it.',
      );
    }

    if (playlist.shareId && playlist.shareSecret) {
      const put = await this.remote(
        'put',
        `/api/playlists/${playlist.shareId}`,
        body,
        playlist.shareSecret,
      );
      if (this.is2xx(put.status)) {
        await this.db
          .update(schema.playlist)
          .set({ isPublic: true, sharePending: false })
          .where(eq(schema.playlist.id, playlistId));
        this.logger.log(
          `Re-published playlist ${playlistId} as share ${playlist.shareId}`,
        );
        return;
      }
      if (put.status !== 404) {
        throw this.publishErrorFor(put.status);
      }
      // 404: sonic-web no longer knows this id; fall through to a fresh POST.
    }

    const post = await this.remote('post', '/api/playlists', body);
    if (!this.is2xx(post.status)) {
      throw this.publishErrorFor(post.status);
    }
    const shareId = post.data?.id;
    const shareSecret = post.data?.secret;
    if (typeof shareId !== 'string' || !shareId || typeof shareSecret !== 'string' || !shareSecret) {
      this.logger.error(
        `Publish for playlist ${playlistId} returned status ${post.status} without share credentials`,
      );
      throw this.unavailableError();
    }

    // The share exists remotely now: never leave it unrecorded. If the
    // credentials cannot be persisted, revoke it (or queue the revoke).
    let persisted = false;
    try {
      persisted = await this.persistCreatedShare(
        playlistId,
        shareId,
        shareSecret,
        true,
      );
    } catch {
      persisted = false;
    }
    if (!persisted) {
      await this.revokeOrphanedShare(shareId, shareSecret);
      throw this.unavailableError();
    }
    this.logger.log(`Published playlist ${playlistId} as share ${shareId}`);
  }

  // ─── Fire-and-forget sync while public ───────────────────────────────────

  /**
   * Push the current snapshot of a public playlist (PUT, or POST for a
   * legacy public playlist that was never shared or whose share is gone).
   * Never throws; failures set `sharePending` so the sweep retries.
   */
  async syncNow(playlistId: string): Promise<void> {
    return this.enqueue(playlistId, () => this.doSyncNow(playlistId));
  }

  /**
   * Schedule a trailing debounced sync for a public playlist.
   * Re-scheduling resets the timer, so N rapid edits produce exactly one
   * PUT with the latest snapshot (syncNow re-reads the row when it runs).
   * Callers must commit `sharePending=true` first (they do), so a crash
   * mid-debounce is retried by the sweep. A 0ms debounce runs immediately.
   * `onSettled` runs when the fired sync finishes (not when cancelled).
   */
  scheduleSync(playlistId: string, onSettled?: () => void): void {
    this.cancelScheduledSync(playlistId);
    const delay = this.syncDebounceMs();
    if (delay <= 0) {
      void this.syncNow(playlistId).finally(() => onSettled?.());
      return;
    }
    const timer = setTimeout(() => {
      this.syncTimers.delete(playlistId);
      void this.syncNow(playlistId).finally(() => onSettled?.());
    }, delay);
    timer.unref?.();
    this.syncTimers.set(playlistId, timer);
  }

  /**
   * Drop a pending debounced sync, if any. Publish, revoke, and playlist
   * delete cancel first so a stale timer can never PUT after them.
   */
  cancelScheduledSync(playlistId: string): void {
    const timer = this.syncTimers.get(playlistId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.syncTimers.delete(playlistId);
    }
  }

  private async doSyncNow(playlistId: string): Promise<void> {
    try {
      const playlist: any = await this.loadPlaylist(playlistId);
      if (!playlist || !playlist.isPublic) return;

      const snapshotUpdatedAt = playlist.updatedAt;
      const body = buildSonicWebBody(playlist);

      if (playlist.shareId && playlist.shareSecret) {
        const put = await this.remote(
          'put',
          `/api/playlists/${playlist.shareId}`,
          body,
          playlist.shareSecret,
        );
        if (this.is2xx(put.status)) {
          await this.setPendingIfState(
            playlistId,
            false,
            true,
            snapshotUpdatedAt,
          );
          return;
        }
        if (put.status !== 404) {
          this.logger.warn(
            `Sync PUT failed for share ${playlist.shareId} (status ${put.status}); will retry`,
          );
          await this.setPendingIfState(playlistId, true, true);
          return;
        }
        // 404: sonic-web no longer knows this id; fall through to a fresh POST.
      }

      const post = await this.remote('post', '/api/playlists', body);
      const shareId = post.data?.id;
      const shareSecret = post.data?.secret;
      if (
        !this.is2xx(post.status) ||
        typeof shareId !== 'string' ||
        !shareId ||
        typeof shareSecret !== 'string' ||
        !shareSecret
      ) {
        this.logger.warn(
          `Sync POST failed for playlist ${playlistId} (status ${post.status}); will retry`,
        );
        await this.setPendingIfState(playlistId, true, true);
        return;
      }

      let persisted = false;
      try {
        persisted = await this.persistCreatedShare(
          playlistId,
          shareId,
          shareSecret,
          false,
          snapshotUpdatedAt,
        );
      } catch {
        persisted = false;
      }
      if (!persisted) {
        await this.revokeOrphanedShare(shareId, shareSecret);
        await this.setPendingIfState(playlistId, true, true);
      }
    } catch (error) {
      this.logger.warn(
        `Sync failed for playlist ${playlistId}; will retry (${this.safeErrorCode(error)})`,
      );
      try {
        await this.setPendingIfState(playlistId, true, true);
      } catch {
        // Playlist may be gone; nothing durable to mark.
      }
    }
  }

  // ─── Revoke ──────────────────────────────────────────────────────────────

  /**
   * DELETE on sonic-web. True when done (2xx, 404, 410, or 403). A 403
   * means sonic-web rejects the stored secret, so retrying can never
   * succeed: drop the pending state, warn without printing the secret.
   */
  private async revokeRemote(shareId: string, secret: string): Promise<boolean> {
    const res = await this.remote(
      'delete',
      `/api/playlists/${shareId}`,
      undefined,
      secret,
    );
    if (res.status === 403) {
      this.logger.warn(
        `Revoke for share ${shareId} returned 403; treating as done (stored secret rejected)`,
      );
      return true;
    }
    return this.is2xx(res.status) || res.status === 404 || res.status === 410;
  }

  /**
   * Revoke a playlist that was just unpublished. Never throws; failures set
   * `sharePending` (the share id/secret are kept so a later re-publish can
   * PUT and revive the same id).
   */
  async revokePlaylistShare(playlistId: string): Promise<void> {
    this.cancelScheduledSync(playlistId);
    return this.enqueue(playlistId, () => this.doRevokePlaylistShare(playlistId));
  }

  private async doRevokePlaylistShare(playlistId: string): Promise<void> {
    try {
      const playlist: any = await this.db.query.playlist.findFirst({
        where: eq(schema.playlist.id, playlistId),
      });
      if (!playlist?.shareId || !playlist?.shareSecret) return;
      // Public again by the time this runs: a queued re-publish owns the
      // share now, so the revoke must not fire.
      if (playlist.isPublic) return;

      const done = await this.revokeRemote(
        playlist.shareId,
        playlist.shareSecret,
      );
      await this.setPendingIfState(playlistId, !done, false);
      if (!done) {
        this.logger.warn(
          `Revoke pending for share ${playlist.shareId}; the sweep will retry`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Revoke failed for playlist ${playlistId}; will retry (${this.safeErrorCode(error)})`,
      );
      try {
        await this.setPendingIfState(playlistId, true, false);
      } catch {
        // Playlist may be gone.
      }
    }
  }

  /**
   * Revoke after the local playlist row is deleted. The pending revoke is
   * inserted into `share_revocations` before the row delete (see
   * PlaylistService.deletePlaylist); it is removed here only after the
   * remote DELETE succeeds, and left for the sweep otherwise. Never throws.
   */
  async handleDeletedShare(shareId: string, secret: string): Promise<void> {
    try {
      const done = await this.revokeRemote(shareId, secret);
      if (done) {
        await this.db
          .delete(schema.shareRevocations)
          .where(eq(schema.shareRevocations.shareId, shareId));
        return;
      }
      await this.db
        .insert(schema.shareRevocations)
        .values({ shareId, shareSecret: secret })
        .onConflictDoNothing();
      this.logger.warn(
        `Revoke for deleted share ${shareId} deferred to the durable queue`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to handle deleted share ${shareId} (${this.safeErrorCode(error)})`,
      );
    }
  }

  // ─── Retry sweep ─────────────────────────────────────────────────────────

  /** One sweep pass: pending playlist syncs/revokes, then durable revocations. */
  async sweepNow(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const pending = await this.db
        .select({
          id: schema.playlist.id,
          isPublic: schema.playlist.isPublic,
          isSystem: schema.playlist.isSystem,
          shareId: schema.playlist.shareId,
          shareSecret: schema.playlist.shareSecret,
        })
        .from(schema.playlist)
        .where(eq(schema.playlist.sharePending, true));

      for (const row of pending) {
        if (row.isPublic) {
          await this.syncNow(row.id);
        } else if (row.shareId && row.shareSecret) {
          await this.revokePlaylistShare(row.id);
        } else {
          await this.setSharePending(row.id, false);
        }
      }

      const revocations = await this.db
        .select({
          shareId: schema.shareRevocations.shareId,
          shareSecret: schema.shareRevocations.shareSecret,
        })
        .from(schema.shareRevocations);

      for (const revocation of revocations) {
        const done = await this.revokeRemote(
          revocation.shareId,
          revocation.shareSecret,
        );
        if (done) {
          await this.db
            .delete(schema.shareRevocations)
            .where(eq(schema.shareRevocations.shareId, revocation.shareId));
        }
      }
    } catch (error) {
      this.logger.error(
        `Sharing sweep failed (${this.safeErrorCode(error)})`,
      );
    } finally {
      this.sweeping = false;
    }
  }

  // ─── Shared link: preview + save a copy ──────────────────────────────────

  /** Fetch a published snapshot from sonic-web. Throws mapped errors. */
  async fetchSharedPlaylist(shareId: string): Promise<SharedSnapshot> {
    if (!SHARE_ID_PATTERN.test(shareId ?? '')) {
      throw this.shareNotFoundError();
    }
    const res = await this.remote('get', `/api/playlists/${shareId}`);
    if (this.is2xx(res.status)) {
      const data = res.data ?? {};
      return {
        name: typeof data.name === 'string' ? data.name : '',
        description: typeof data.description === 'string' ? data.description : null,
        tracks: Array.isArray(data.tracks) ? data.tracks : [],
      };
    }
    if (res.status === 404 || res.status === 410) {
      throw this.shareNotFoundError();
    }
    if (res.status === 429) throw this.rateLimitedError();
    throw this.unavailableError();
  }

  async fetchPreview(shareId: string) {
    const snapshot = await this.fetchSharedPlaylist(shareId);
    return {
      name: snapshot.name,
      description: snapshot.description,
      tracks: snapshot.tracks,
      trackCount: snapshot.tracks.length,
    };
  }

  /**
   * Create a private copy of a shared playlist for `userId`. Existing songs
   * are reused by youtubeId (one batch select); missing songs get
   * metadata-only rows with deterministic placeholder r2_keys (no
   * download) via chunked batched inserts. Name collisions get a
   * " (2)", " (3)" suffix. The neon-http driver has no transactions, so
   * the playlist rows are batched and cleaned up on failure; catalog song
   * rows are global and intentionally kept.
   */
  async saveSharedPlaylist(userId: string, shareId: string) {
    const snapshot = await this.fetchSharedPlaylist(shareId);

    const baseName = savedPlaylistBaseName(snapshot.name);
    const description = snapshot.description
      ? snapshot.description.slice(0, 255)
      : null;

    // Pass 1: normalize and dedupe the snapshot tracks, preserving order.
    interface WantedTrack {
      youtubeId: string;
      trackName: string;
      artists: string[];
      albumName: string | null;
      image: string | null;
      externalId: string | null;
      duration: number;
    }
    const wanted: WantedTrack[] = [];
    const seenYoutubeIds = new Set<string>();
    for (const track of snapshot.tracks.slice(0, 500)) {
      const youtubeId = track?.youtubeId;
      if (typeof youtubeId !== 'string' || !YOUTUBE_ID_PATTERN.test(youtubeId)) {
        continue;
      }
      if (seenYoutubeIds.has(youtubeId)) continue;
      seenYoutubeIds.add(youtubeId);

      const trackName =
        typeof track.trackName === 'string' ? track.trackName.trim() : '';
      if (!trackName) continue;

      wanted.push({
        youtubeId,
        trackName,
        artists: (Array.isArray(track.artists) ? track.artists : [])
          .map((a: unknown) => (typeof a === 'string' ? a.trim() : ''))
          .filter(Boolean)
          .slice(0, 50),
        albumName:
          typeof track.albumName === 'string' && track.albumName.trim()
            ? track.albumName
            : null,
        image:
          typeof track.image === 'string' && track.image ? track.image : null,
        externalId:
          typeof track.externalId === 'string' && track.externalId.trim()
            ? track.externalId
            : null,
        duration: savedDuration(track.duration),
      });
    }

    // Pass 2: one batch select of existing songs by youtubeId.
    const idByYoutubeId = new Map<string, string>();
    if (wanted.length > 0) {
      const existing = await this.db
        .select({ id: schema.songs.id, youtubeId: schema.songs.youtubeId })
        .from(schema.songs)
        .where(
          inArray(
            schema.songs.youtubeId,
            wanted.map((w) => w.youtubeId),
          ),
        );
      for (const row of existing) {
        idByYoutubeId.set(row.youtubeId, row.id);
      }
    }

    // Pass 3: one batched insert per chunk for the missing songs.
    // onConflictDoNothing keeps concurrent inserts race-safe; rows that
    // lost the race are resolved by the re-select below.
    const insertedSongIds = new Set<string>();
    const missing = wanted.filter((w) => !idByYoutubeId.has(w.youtubeId));
    for (let i = 0; i < missing.length; i += SAVE_INSERT_CHUNK_SIZE) {
      const chunk = missing.slice(i, i + SAVE_INSERT_CHUNK_SIZE);
      const inserted = await this.db
        .insert(schema.songs)
        .values(
          chunk.map((w) => ({
            youtubeId: w.youtubeId,
            r2Key: buildPlaceholderR2Key(w.youtubeId),
            trackName: w.trackName,
            normalizedTrackName: normalizeString(w.trackName),
            albumName: w.albumName,
            duration: w.duration,
            image: w.image,
            externalId: w.externalId,
            youtubeTitle: w.trackName,
            matchSource: null,
          })),
        )
        .onConflictDoNothing({ target: schema.songs.youtubeId })
        .returning({ id: schema.songs.id, youtubeId: schema.songs.youtubeId });
      for (const row of inserted) {
        idByYoutubeId.set(row.youtubeId, row.id);
        insertedSongIds.add(row.id);
      }
    }

    // Pass 4: re-select ids for rows lost to concurrent inserts.
    const unresolved = wanted
      .filter((w) => !idByYoutubeId.has(w.youtubeId))
      .map((w) => w.youtubeId);
    if (unresolved.length > 0) {
      const resolved = await this.db
        .select({ id: schema.songs.id, youtubeId: schema.songs.youtubeId })
        .from(schema.songs)
        .where(inArray(schema.songs.youtubeId, unresolved));
      for (const row of resolved) {
        idByYoutubeId.set(row.youtubeId, row.id);
      }
    }

    // Assemble in snapshot order; only songs inserted above get artist links.
    const songIds: string[] = [];
    const thumbnailUrl: string[] = [];
    const artistEntries: Array<{ songId: string; names: string[] }> = [];
    for (const w of wanted) {
      const songId = idByYoutubeId.get(w.youtubeId);
      if (!songId || songIds.includes(songId)) continue;
      songIds.push(songId);
      if (insertedSongIds.has(songId) && w.artists.length > 0) {
        artistEntries.push({ songId, names: w.artists });
      }
      if (
        w.image &&
        !thumbnailUrl.includes(w.image) &&
        thumbnailUrl.length < 4
      ) {
        thumbnailUrl.push(w.image);
      }
    }

    if (artistEntries.length > 0) {
      await this.artistService.linkArtistsToSongs(artistEntries);
    }

    const name = await this.createSavedPlaylistRow(userId, baseName, description, thumbnailUrl);

    if (songIds.length > 0) {
      try {
        const linkRows = songIds.map((songId, position) => ({
          playlistId: name.id,
          songId,
          position,
        }));
        for (let i = 0; i < linkRows.length; i += SAVE_INSERT_CHUNK_SIZE) {
          await this.db
            .insert(schema.playlistSongs)
            .values(linkRows.slice(i, i + SAVE_INSERT_CHUNK_SIZE));
        }
      } catch (error) {
        // Batch cleanup: removing the playlist cascades to playlist_songs.
        try {
          await this.db
            .delete(schema.playlist)
            .where(eq(schema.playlist.id, name.id));
        } catch {
          // Best effort; surface the original failure.
        }
        throw error;
      }
    }

    return { id: name.id, name: name.name, trackCount: songIds.length };
  }

  /** Insert the saved playlist, walking " (2)", " (3)" past name collisions. */
  private async createSavedPlaylistRow(
    userId: string,
    baseName: string,
    description: string | null,
    thumbnailUrl: string[],
  ) {
    const existingRows = await this.db
      .select({ name: schema.playlist.name })
      .from(schema.playlist)
      .where(eq(schema.playlist.userId, userId));
    const taken = new Set(existingRows.map((r) => r.name));

    for (let attempt = 1; attempt <= 10_000; attempt++) {
      const candidate = savedPlaylistName(baseName, attempt);
      if (isReservedPlaylistName(candidate) || taken.has(candidate)) {
        continue;
      }
      try {
        const [created] = await this.db
          .insert(schema.playlist)
          .values({
            name: candidate,
            description,
            userId,
            isPublic: false,
            isSystem: false,
            thumbnailUrl,
          })
          .returning({ id: schema.playlist.id, name: schema.playlist.name });
        if (created) return created;
      } catch (error: any) {
        const code = error?.code || error?.cause?.code;
        if (code === '23505') {
          taken.add(candidate);
          continue;
        }
        throw error;
      }
    }
    throw new BadRequestException('Could not create a playlist name.');
  }
}

function savedDuration(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

function savedPlaylistBaseName(name: unknown): string {
  const trimmed = typeof name === 'string' ? name.trim().slice(0, 150) : '';
  return trimmed || 'Shared playlist';
}

function savedPlaylistName(baseName: string, attempt: number): string {
  if (attempt === 1) return baseName;
  const suffix = ` (${attempt})`;
  return `${baseName.slice(0, 150 - suffix.length)}${suffix}`;
}

function isReservedPlaylistName(name: string): boolean {
  return name.trim().toLowerCase() === 'favorites';
}

