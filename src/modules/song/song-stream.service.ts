import { HttpException, HttpStatus, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { R2Service } from '../../infrastructure/r2/r2.service';
import {
  localSongFileExists,
  parseLocalR2Key,
} from '../../infrastructure/storage/local-storage';
import { SongCatalogService } from './song-catalog.service';
import { Song } from './dto/play-response.dto';

// R2 presigned URLs expire in 300s. Cache for 240s to stay safely under the limit.
const STREAM_URL_TTL_MS = 240_000;

// Prune stale entries every 5 minutes to prevent unbounded memory growth.
const CACHE_PRUNE_INTERVAL_MS = 5 * 60_000;

interface CacheEntry {
  url: string;
  expiresAt: number;
}

@Injectable()
export class SongStreamService implements OnModuleDestroy {
  private readonly logger = new Logger(SongStreamService.name);
  private readonly urlCache = new Map<string, CacheEntry>();
  private readonly pruneTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly songCatalogService: SongCatalogService,
    private readonly r2Service: R2Service,
    private readonly configService: ConfigService,
  ) {
    this.pruneTimer = setInterval(() => this.pruneExpiredEntries(), CACHE_PRUNE_INTERVAL_MS);
  }

  private isLocalMode(): boolean {
    return this.configService.get<string>('STORAGE_MODE') === 'local';
  }

  onModuleDestroy() {
    clearInterval(this.pruneTimer);
  }

  async getStreamUrlBySongId(
    songId: string,
  ): Promise<{ type: 'ready'; streamUrl: string; song: Song }> {
    const song = await this.songCatalogService.findById(songId);

    if (!song) {
      throw new HttpException('Song not found', HttpStatus.NOT_FOUND);
    }

    const streamUrl = await this.getCachedOrFreshUrl(song.r2Key);

    return { type: 'ready', streamUrl, song };
  }

  async getStreamUrlForSong(song: Song): Promise<string> {
    return this.getCachedOrFreshUrl(song.r2Key);
  }

  /**
   * Single shared storage-existence check used by play, job status and the
   * worker. Local mode checks the ~/songs file (sync, never throws, no R2
   * calls); R2 mode issues a HeadObject (true on success, false only on
   * confirmed not-found, anything else rethrown). No caching.
   */
  async songFileExists(
    r2Key: string,
    abortSignal?: AbortSignal,
  ): Promise<boolean> {
    abortSignal?.throwIfAborted();
    if (this.isLocalMode()) {
      return localSongFileExists(r2Key);
    }
    return abortSignal
      ? this.r2Service.fileExists(r2Key, abortSignal)
      : this.r2Service.fileExists(r2Key);
  }

  // ─── Internal helpers ───────────────────────────────────────────────────

  /**
   * Keyed by r2Key (unique per song): after a user-correction audio swap the
   * row points at a new key, so the old signed URL is never served stale.
   */
  async getCachedOrFreshUrl(r2Key: string): Promise<string> {
    if (this.isLocalMode()) {
      // Local URLs embed the per-request API base, so they must never be
      // cached across requests. Return the relative stream path instead.
      const youtubeId = parseLocalR2Key(r2Key);
      if (!youtubeId || !localSongFileExists(r2Key)) {
        throw new HttpException('Song file not found', HttpStatus.NOT_FOUND);
      }
      return `/stream/${youtubeId}`;
    }

    const cached = this.urlCache.get(r2Key);

    if (cached && Date.now() < cached.expiresAt) {
      this.logger.debug(`Cache HIT for r2Key=${r2Key}`);
      return cached.url;
    }

    this.logger.debug(
      `Cache MISS for r2Key=${r2Key} — fetching fresh signed URL`,
    );
    const url = await this.r2Service.getSignedUrl(r2Key);

    this.urlCache.set(r2Key, {
      url,
      expiresAt: Date.now() + STREAM_URL_TTL_MS,
    });
    return url;
  }

  private pruneExpiredEntries(): void {
    const now = Date.now();
    let pruned = 0;
    for (const [key, entry] of this.urlCache) {
      if (now >= entry.expiresAt) {
        this.urlCache.delete(key);
        pruned++;
      }
    }
    if (pruned > 0) {
      this.logger.debug(`Pruned ${pruned} expired stream URL cache entries`);
    }
  }
}
