import { Injectable, Logger } from '@nestjs/common';
import { LastFmTrackMetadata } from '../../services/lastfm.service';
import { YtMusicService } from '../../services/ytmusic.service';
import { splitArtists } from '../../shared/utils/artist.utils';
import { normalizeString } from '../../shared/utils/string.utils';
import { ListeningService } from '../listening/listening.service';
import { SongCatalogService } from '../song/song-catalog.service';
import { dbErrorDetails } from '../../shared/utils/db-error.utils';

interface SeedCacheEntry {
  expiresAt: number;
  tracks: LastFmTrackMetadata[];
}

interface RecentSeed {
  trackName: string;
  artistName: string;
  apiArtistName: string;
  normalizedTrackName: string;
  normalizedArtistName: string;
  seedWeight: number;
  youtubeId?: string;
}

interface ScoredCandidate {
  track: RecommendationTrack;
  score: number;
}

export interface RecommendationTrack {
  trackName: string;
  artistName: string;
  image: string | null;
  duration: number | null;
  trackKey: string | null;
  youtubeId: string | null;
  score: number;
}

@Injectable()
export class RecommendationService {
  private readonly logger = new Logger(RecommendationService.name);
  private readonly seedCache = new Map<string, SeedCacheEntry>();
  private readonly inFlightSeedFetches = new Map<
    string,
    Promise<LastFmTrackMetadata[]>
  >();
  private readonly seedCacheTtlMs = 30 * 24 * 60 * 60 * 1000;
  private readonly seedCacheMaxEntries = 500;
  private readonly maxLimit = 50;
  private readonly recentSeedLimit = 4;
  private readonly maxTasteSeeds = 2;
  private readonly maxTracksPerArtist = 3;
  private readonly minHistoryListenSeconds = 30;
  private readonly recentHistoryScanLimit = 40;
  private readonly perSeedFetchLimit = 25;

  constructor(
    private readonly ytMusicService: YtMusicService,
    private readonly listeningService: ListeningService,
    private readonly songCatalogService: SongCatalogService,
  ) {}

  async getRecommendationsForUser(
    userId: string,
    limit: number,
    seedSongId?: string,
  ): Promise<RecommendationTrack[]> {
    const safeLimit = this.normalizeLimit(limit);
    const { seeds, exclusionKeys } = await this.getRecentSeeds(
      userId,
      seedSongId,
    );

    if (seeds.length === 0) {
      return [];
    }

    const seedResults = await this.mapWithConcurrency(
      seeds,
      2,
      async (seed) => {
        try {
          const tracks = await this.fetchSeedTracks(seed);
          return { seed, tracks };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          this.logger.warn(
            `Similar-track fetch failed for "${seed.trackName}" by "${seed.artistName}": ${msg}`,
          );
          return { seed, tracks: [] };
        }
      },
    );

    const queue = this.buildQueue(seedResults, exclusionKeys);
    const diverse = this.applyArtistLimit(queue);

    return diverse.slice(0, safeLimit);
  }

  // Single-seed path for Home sections: results come from this seed only
  // (no taste/history blending) and never include the seed itself. Unlike
  // getRecommendationsForUser, which swallows per-seed fetch failures,
  // failures here propagate so callers can surface an upstream error.
  async getRecommendationsForSingleSeed(
    seedSongId: string,
    limit: number,
  ): Promise<RecommendationTrack[]> {
    const safeLimit = this.normalizeLimit(limit);
    const seed = await this.getAnchorSeed(seedSongId);
    if (!seed) {
      return [];
    }

    const tracks = await this.fetchSeedTracks(seed);
    const queue = this.buildQueue(
      [{ seed, tracks }],
      this.buildExclusionKeys([seed], []),
    );

    return this.applyArtistLimit(queue).slice(0, safeLimit);
  }

  private async fetchSeedTracks(
    seed: RecentSeed,
  ): Promise<LastFmTrackMetadata[]> {
    const key = `${seed.normalizedTrackName}:${normalizeString(seed.apiArtistName)}`;
    const startedAt = Date.now();
    const cached = this.getCachedSeedTracks(key);
    if (cached) {
      this.logSeedResult(seed, 'cache hit', cached.length, startedAt);
      return cached;
    }

    const inFlight = this.inFlightSeedFetches.get(key);
    if (inFlight) {
      const tracks = await inFlight;
      this.logSeedResult(seed, 'shared', tracks.length, startedAt);
      return tracks;
    }

    const fetchPromise = this.ytMusicService
      .getSimilarTracks(
        seed.trackName,
        seed.apiArtistName,
        this.perSeedFetchLimit,
        seed.youtubeId,
      )
      .then((tracks) => {
        if (tracks.length > 0) {
          this.seedCache.set(key, {
            expiresAt: Date.now() + this.seedCacheTtlMs,
            tracks,
          });
          while (this.seedCache.size > this.seedCacheMaxEntries) {
            const oldest = this.seedCache.keys().next();
            if (oldest.done) break;
            this.seedCache.delete(oldest.value);
          }
        }
        return tracks;
      })
      .finally(() => {
        this.inFlightSeedFetches.delete(key);
      });
    this.inFlightSeedFetches.set(key, fetchPromise);
    const tracks = await fetchPromise;
    this.logSeedResult(seed, 'fetched', tracks.length, startedAt);
    return tracks;
  }

  private logSeedResult(
    seed: RecentSeed,
    outcome: 'cache hit' | 'fetched' | 'shared',
    trackCount: number,
    startedAt: number,
  ): void {
    this.logger.log(
      `Radio seed "${seed.trackName}" by "${seed.artistName}": ${outcome} (${trackCount} tracks, ${Date.now() - startedAt}ms)`,
    );
  }

  private getCachedSeedTracks(key: string): LastFmTrackMetadata[] | undefined {
    const entry = this.seedCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.seedCache.delete(key);
      return undefined;
    }
    return entry.tracks;
  }

  private async mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    fn: (item: T) => Promise<R>,
  ): Promise<R[]> {
    const results: R[] = new Array<R>(items.length);
    let nextIndex = 0;
    const workers = Array.from(
      { length: Math.min(limit, items.length) },
      async () => {
        while (nextIndex < items.length) {
          const index = nextIndex++;
          results[index] = await fn(items[index]);
        }
      },
    );
    await Promise.all(workers);
    return results;
  }

  private async getRecentSeeds(
    userId: string,
    seedSongId?: string,
  ): Promise<{ seeds: RecentSeed[]; exclusionKeys: Set<string> }> {
    const seeds: RecentSeed[] = [];
    const seen = new Set<string>();

    const anchor = await this.getAnchorSeed(seedSongId);
    if (anchor) {
      seen.add(
        this.getTrackKey(
          anchor.normalizedTrackName,
          anchor.normalizedArtistName,
        ),
      );
      seeds.push(anchor);
    }

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const tasteSignals = await this.listeningService.getRecentTasteSignals(
      userId,
      twoHoursAgo,
      5,
    );

    const history = await this.listeningService.getUserHistory(
      userId,
      this.recentHistoryScanLimit,
      0,
    );

    let tasteCount = 0;
    for (const signal of tasteSignals) {
      if (tasteCount >= this.maxTasteSeeds) break;
      if (seeds.length >= this.recentSeedLimit) break;
      const seed = this.toRecentSeed(signal, 0.8);
      if (!seed) continue;

      const key = this.getTrackKey(
        seed.normalizedTrackName,
        seed.normalizedArtistName,
      );
      if (seen.has(key)) continue;

      seen.add(key);
      seeds.push(seed);
      tasteCount += 1;
    }

    for (const event of history) {
      if (seeds.length >= this.recentSeedLimit) break;
      if (!this.isQualifyingHistory(event)) continue;

      const song = (event as { song?: { duration?: number | null } }).song;
      const seedWeight =
        0.5 *
        this.getListeningSignalWeight(event, song ?? null);
      const seed = this.toRecentSeed(event, seedWeight);
      if (!seed) continue;

      const key = this.getTrackKey(
        seed.normalizedTrackName,
        seed.normalizedArtistName,
      );
      if (seen.has(key)) continue;

      seen.add(key);
      seeds.push(seed);
    }

    return { seeds, exclusionKeys: this.buildExclusionKeys(seeds, history) };
  }

  private async getAnchorSeed(seedSongId?: string): Promise<RecentSeed | null> {
    if (!seedSongId) return null;

    let song;
    try {
      song = await this.songCatalogService.findById(seedSongId);
    } catch (error: unknown) {
      const { code, message } = dbErrorDetails(error);
      this.logger.warn(
        `Anchor seed lookup failed for song "${seedSongId}"` +
          (code !== undefined ? ` (code ${code})` : '') +
          `: ${message}`,
      );
      return null;
    }
    if (!song) return null;

    return this.toRecentSeed({ song }, 1.0);
  }

  private isQualifyingHistory(event: {
    durationListenedSeconds?: number | null;
    song?: { duration?: number | null } | null;
  }): boolean {
    const listened = event.durationListenedSeconds ?? 0;
    if (listened >= this.minHistoryListenSeconds) return true;
    const duration = event.song?.duration ?? 0;
    return duration > 0 && listened >= duration / 2;
  }

  private buildExclusionKeys(seeds: RecentSeed[], history: any[]): Set<string> {
    const keys = new Set<string>();
    for (const seed of seeds) {
      keys.add(this.trackKey(seed.trackName, seed.artistName));
    }
    for (const event of history) {
      const song = (event as { song?: any }).song as
        | {
            trackName?: string;
            artists?: Array<{ name?: string }>;
          }
        | null
        | undefined;
      if (!song?.trackName || !song.artists?.length) continue;
      const artistName = song.artists
        .map((a) => a.name)
        .filter(Boolean)
        .join(', ');
      if (!artistName) continue;
      keys.add(this.trackKey(song.trackName, artistName));
    }
    return keys;
  }

  private toRecentSeed(event: any, seedWeight: number): RecentSeed | null {
    const song = event.song as {
      trackName?: string;
      duration?: number;
      youtubeId?: string;
      artists?: Array<{ name?: string }>;
    } | null;
    const allArtists = song?.artists || [];
    const primaryArtist = allArtists[0];
    if (!song?.trackName || !primaryArtist?.name) return null;

    const artistName = allArtists.map((a) => a.name).join(', ');
    const normalizedTrackName = normalizeString(song.trackName);
    const normalizedArtistName = normalizeString(artistName);
    if (!normalizedTrackName || !normalizedArtistName) return null;

    return {
      trackName: song.trackName,
      artistName: artistName,
      apiArtistName: primaryArtist.name,
      normalizedTrackName,
      normalizedArtistName,
      seedWeight,
      youtubeId: song.youtubeId,
    };
  }

  private getListeningSignalWeight(
    event: {
      completed?: boolean | null;
      durationListenedSeconds?: number | null;
    },
    song: { duration?: number | null } | null,
  ): number {
    let weight = 1;

    if (event.completed) {
      weight += 0.2;
    }

    const listenedSeconds = event.durationListenedSeconds ?? 0;
    const songDurationSeconds = song?.duration ?? 0;
    if (listenedSeconds > 0 && songDurationSeconds > 0) {
      const listenRatio = Math.min(listenedSeconds / songDurationSeconds, 1);

      if (listenRatio >= 0.8) {
        weight += 0.2;
      } else if (listenRatio >= 0.5) {
        weight += 0.1;
      } else if (listenRatio < 0.2) {
        weight -= 0.2;
      }
    }

    return Number(Math.max(0.5, Math.min(weight, 1.4)).toFixed(2));
  }

  private buildQueue(
    seedResults: Array<{ seed: RecentSeed; tracks: LastFmTrackMetadata[] }>,
    recentKeys: Set<string>,
  ): RecommendationTrack[] {
    const candidates = new Map<string, ScoredCandidate>();

    for (const { seed, tracks } of seedResults) {
      tracks.forEach((track, rank) => {
        const normalizedTrackName = normalizeString(track.title);
        const normalizedArtistName = normalizeString(track.artist);
        if (!normalizedTrackName || !normalizedArtistName) return;

        const key = this.trackKey(track.title, track.artist);
        if (recentKeys.has(key)) return;

        const score = this.scoreCandidate(rank, seed.seedWeight);
        const existing = candidates.get(key);

        if (existing) {
          existing.score += score * 0.35;
          existing.track.score = Number(existing.score.toFixed(4));
          return;
        }

        candidates.set(key, {
          score,
          track: {
            trackName: track.title.trim(),
            artistName: track.artist.trim(),
            image: track.image ?? null,
            duration: track.duration ?? null,
            trackKey: track.trackKey ?? null,
            youtubeId: track.youtubeId ?? null,
            score: Number(score.toFixed(4)),
          },
        });
      });
    }

    return [...candidates.values()]
      .sort((a, b) => b.score - a.score)
      .map((candidate) => ({
        ...candidate.track,
        score: Number(candidate.score.toFixed(4)),
      }));
  }

  private scoreCandidate(resultRank: number, seedWeight: number): number {
    const resultWeight = 1 / Math.sqrt(resultRank + 1);
    return seedWeight * resultWeight;
  }

  private applyArtistLimit(tracks: RecommendationTrack[]): RecommendationTrack[] {
    const counts = new Map<string, number>();
    const kept: RecommendationTrack[] = [];
    const skipped: RecommendationTrack[] = [];
    for (const track of tracks) {
      const primary = splitArtists(track.artistName)[0] ?? '';
      const key = normalizeString(primary);
      const count = counts.get(key) ?? 0;
      if (count < this.maxTracksPerArtist) {
        counts.set(key, count + 1);
        kept.push(track);
      } else {
        skipped.push(track);
      }
    }
    return [...kept, ...skipped];
  }

  private trackKey(title: string, artist: string): string {
    const primaryArtist = splitArtists(artist)[0] ?? '';
    return `${normalizeString(title)}:${normalizeString(primaryArtist)}`;
  }

  private getTrackKey(trackName: string, artistName: string): string {
    return `${trackName}:${artistName}`;
  }

  private normalizeLimit(limit: number): number {
    if (!Number.isFinite(limit)) return 20;
    return Math.max(1, Math.min(this.maxLimit, Math.floor(limit)));
  }
}
