import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, asc, eq, gte, inArray, SQL } from 'drizzle-orm';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { DRIZZLE_PROVIDER } from '../../infrastructure/database/database.module';
import * as schema from '../../infrastructure/database/schema';
import {
  RecommendationService,
  RecommendationTrack,
} from '../recommendation/recommendation.service';
import { SongCatalogService } from '../song/song-catalog.service';
import { Song } from '../song/dto/play-response.dto';

export interface HomeItem {
  songId: string | null;
  youtubeId: string | null;
  trackKey: string | null;
  trackName: string;
  artistName: string;
  image: string | null;
  duration: number | null;
}

export interface HomeSection {
  title: string;
  items: HomeItem[];
}

type HomeSectionKey =
  | 'on-repeat'
  | 'rediscover'
  | 'artist-mix'
  | 'because-you-played';

interface PlayEventRow {
  songId: string;
  playedAt: Date;
  completed: boolean | null;
  primaryArtistId: string | null;
  primaryArtistName: string | null;
}

interface SongPlayStats {
  songId: string;
  count: number;
  lastPlayedAtMs: number;
}

interface ArtistPlayStats {
  artistId: string;
  artistName: string;
  count: number;
  lastPlayedAtMs: number;
}

@Injectable()
export class HomeService {
  private readonly logger = new Logger(HomeService.name);

  private static readonly MAX_ITEMS = 20;
  private static readonly MIN_ITEMS = 5;
  private static readonly CACHE_MAX_ENTRIES = 1_000;
  private static readonly DAY_MS = 24 * 60 * 60 * 1000;
  private static readonly HOUR_MS = 60 * 60 * 1000;
  private static readonly MIN_LISTENED_SECONDS = 30;

  private readonly sectionTtlMs: Record<HomeSectionKey, number> = {
    'on-repeat': HomeService.HOUR_MS,
    rediscover: HomeService.HOUR_MS,
    'artist-mix': HomeService.HOUR_MS * 6,
    'because-you-played': HomeService.HOUR_MS * 6,
  };

  private readonly cache = new Map<
    string,
    { expiresAt: number; section: HomeSection }
  >();

  constructor(
    @Inject(DRIZZLE_PROVIDER)
    private readonly db: NeonHttpDatabase<typeof schema>,
    private readonly recommendationService: RecommendationService,
    private readonly songCatalogService: SongCatalogService,
  ) {}

  async getOnRepeat(userId: string): Promise<HomeSection> {
    return this.cachedSection('on-repeat', userId, async () => {
      const nowMs = Date.now();
      const events = await this.getPlayEvents(userId);
      const ranked = this.rankSongs(
        events.filter(
          (event) => this.playedAtMs(event) >= nowMs - 30 * HomeService.DAY_MS,
        ),
        2,
      ).slice(0, HomeService.MAX_ITEMS);
      const items = await this.libraryItems(
        ranked.map((stats) => stats.songId),
      );
      return this.finalize('On Repeat', items);
    });
  }

  async getRediscover(userId: string): Promise<HomeSection> {
    return this.cachedSection('rediscover', userId, async () => {
      const nowMs = Date.now();
      const events = await this.getPlayEvents(userId);
      const cutoffMs = nowMs - 30 * HomeService.DAY_MS;
      // Drop songs played in the last 30 days before taking the top 20,
      // so heavily played recent songs cannot crowd out older ones.
      const ranked = this.rankSongs(events, 3)
        .filter((stats) => stats.lastPlayedAtMs < cutoffMs)
        .slice(0, HomeService.MAX_ITEMS);
      const items = await this.libraryItems(
        ranked.map((stats) => stats.songId),
      );
      return this.finalize('Rediscover', items);
    });
  }

  async getArtistMix(userId: string): Promise<HomeSection> {
    return this.cachedSection('artist-mix', userId, async () => {
      const nowMs = Date.now();
      const events = (await this.getPlayEvents(userId)).filter(
        (event) =>
          event.primaryArtistId &&
          this.playedAtMs(event) >= nowMs - 90 * HomeService.DAY_MS,
      );
      const topArtist = this.rankArtists(events)[0];
      if (!topArtist) {
        return { title: 'Artist Mix', items: [] };
      }

      const title = `${topArtist.artistName} Mix`;
      const seed = this.rankSongs(
        events.filter((event) => event.primaryArtistId === topArtist.artistId),
        1,
      )[0];
      const seedSong = seed
        ? await this.songCatalogService.findById(seed.songId)
        : null;
      if (!seed || !seedSong) {
        return { title, items: [] };
      }

      const tracks = await this.fetchSingleSeedRecommendations(
        seed.songId,
        HomeService.MAX_ITEMS - 1,
      );
      const recommendations = await this.recommendationItems(
        tracks,
        new Set([seed.songId]),
      );
      return this.finalize(title, [
        this.toLibraryItem(seedSong),
        ...recommendations,
      ]);
    });
  }

  async getBecauseYouPlayed(userId: string): Promise<HomeSection> {
    // The seed is resolved from the database on every request, so a newly
    // completed song changes the section immediately; only the 6h
    // recommendation payload is cached, keyed by user + seed song.
    const events = await this.getPlayEvents(userId);
    const seedEvent = events
      .filter((event) => event.completed)
      .sort(
        (a, b) =>
          this.playedAtMs(b) - this.playedAtMs(a) ||
          a.songId.localeCompare(b.songId),
      )[0];
    if (!seedEvent) {
      return { title: 'Because you played', items: [] };
    }

    return this.cachedSection(
      'because-you-played',
      userId,
      async () => {
        const seedSong = await this.songCatalogService.findById(
          seedEvent.songId,
        );
        if (!seedSong) {
          return { title: 'Because you played', items: [] };
        }

        const tracks = await this.fetchSingleSeedRecommendations(
          seedEvent.songId,
          HomeService.MAX_ITEMS,
        );
        const items = await this.recommendationItems(
          tracks,
          new Set([seedEvent.songId]),
        );
        return this.finalize(`Because you played ${seedSong.trackName}`, items);
      },
      seedEvent.songId,
    );
  }

  private async cachedSection(
    sectionKey: HomeSectionKey,
    userId: string,
    compute: () => Promise<HomeSection>,
    cacheKeySuffix?: string,
  ): Promise<HomeSection> {
    const cacheKey = cacheKeySuffix
      ? `${userId}:${sectionKey}:${cacheKeySuffix}`
      : `${userId}:${sectionKey}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.section;
    }
    if (cached) {
      this.cache.delete(cacheKey);
    }

    // Failures throw before this point and are never cached, and empty
    // sections are not cached either so new plays show up right away.
    const section = await compute();
    if (section.items.length > 0) {
      this.cache.set(cacheKey, {
        expiresAt: Date.now() + this.sectionTtlMs[sectionKey],
        section,
      });
      while (this.cache.size > HomeService.CACHE_MAX_ENTRIES) {
        const oldest = this.cache.keys().next();
        if (oldest.done) break;
        this.cache.delete(oldest.value);
      }
    }
    return section;
  }

  private async getPlayEvents(userId: string): Promise<PlayEventRow[]> {
    return this.db
      .select({
        songId: schema.listeningEvents.songId,
        playedAt: schema.listeningEvents.playedAt,
        completed: schema.listeningEvents.completed,
        primaryArtistId: schema.songArtists.artistId,
        primaryArtistName: schema.artists.name,
      })
      .from(schema.listeningEvents)
      .leftJoin(
        schema.songArtists,
        and(
          eq(schema.songArtists.songId, schema.listeningEvents.songId),
          eq(schema.songArtists.position, 0),
        ),
      )
      .leftJoin(
        schema.artists,
        eq(schema.artists.id, schema.songArtists.artistId),
      )
      .where(
        and(
          eq(schema.listeningEvents.userId, userId),
          gte(
            schema.listeningEvents.durationListenedSeconds,
            HomeService.MIN_LISTENED_SECONDS,
          ),
        ),
      );
  }

  private rankSongs(events: PlayEventRow[], minCount: number): SongPlayStats[] {
    const bySong = new Map<string, SongPlayStats>();
    for (const event of events) {
      const playedAtMs = this.playedAtMs(event);
      const stats = bySong.get(event.songId) ?? {
        songId: event.songId,
        count: 0,
        lastPlayedAtMs: playedAtMs,
      };
      stats.count += 1;
      stats.lastPlayedAtMs = Math.max(stats.lastPlayedAtMs, playedAtMs);
      bySong.set(event.songId, stats);
    }

    // No slice here: callers filter first (e.g. rediscover drops recent
    // songs) and only then take the top MAX_ITEMS.
    return [...bySong.values()]
      .filter((stats) => stats.count >= minCount)
      .sort(
        (a, b) =>
          b.count - a.count ||
          b.lastPlayedAtMs - a.lastPlayedAtMs ||
          a.songId.localeCompare(b.songId),
      );
  }

  private rankArtists(events: PlayEventRow[]): ArtistPlayStats[] {
    const byArtist = new Map<string, ArtistPlayStats>();
    for (const event of events) {
      if (!event.primaryArtistId) continue;
      const playedAtMs = this.playedAtMs(event);
      const stats = byArtist.get(event.primaryArtistId) ?? {
        artistId: event.primaryArtistId,
        artistName: event.primaryArtistName ?? '',
        count: 0,
        lastPlayedAtMs: playedAtMs,
      };
      stats.count += 1;
      stats.lastPlayedAtMs = Math.max(stats.lastPlayedAtMs, playedAtMs);
      byArtist.set(event.primaryArtistId, stats);
    }

    return [...byArtist.values()].sort(
      (a, b) =>
        b.count - a.count ||
        b.lastPlayedAtMs - a.lastPlayedAtMs ||
        a.artistId.localeCompare(b.artistId),
    );
  }

  private playedAtMs(event: PlayEventRow): number {
    return new Date(event.playedAt).getTime();
  }

  private finalize(title: string, items: HomeItem[]): HomeSection {
    return items.length < HomeService.MIN_ITEMS
      ? { title, items: [] }
      : { title, items: items.slice(0, HomeService.MAX_ITEMS) };
  }

  private async libraryItems(songIds: string[]): Promise<HomeItem[]> {
    if (songIds.length === 0) {
      return [];
    }
    const songs = await this.querySongs(inArray(schema.songs.id, songIds));
    const byId = new Map(
      songs.map((song) => [song.id, this.toLibraryItem(song)]),
    );
    // Keep the ranking order, whatever order the query returned.
    return songIds
      .map((songId) => byId.get(songId))
      .filter((item): item is HomeItem => item !== undefined);
  }

  private async recommendationItems(
    tracks: RecommendationTrack[],
    excludeSongIds: Set<string>,
  ): Promise<HomeItem[]> {
    const youtubeIds = [
      ...new Set(
        tracks
          .map((track) => track.youtubeId)
          .filter((value): value is string => !!value),
      ),
    ];
    const trackKeys = [
      ...new Set(
        tracks
          .map((track) => track.trackKey)
          .filter((value): value is string => !!value),
      ),
    ];
    // Lookup failures propagate so cachedSection never caches a degraded
    // result built from raw tracks; a successful lookup with no match
    // simply falls through to the next key below.
    const byYoutubeId = new Map(
      (
        await (youtubeIds.length > 0
          ? this.querySongs(inArray(schema.songs.youtubeId, youtubeIds))
          : Promise.resolve([]))
      ).map((song) => [song.youtubeId, song]),
    );
    const byTrackKey = new Map(
      (
        await (trackKeys.length > 0
          ? this.querySongs(inArray(schema.songs.trackKey, trackKeys))
          : Promise.resolve([]))
      )
        .filter((song) => !!song.trackKey)
        .map((song) => [song.trackKey as string, song]),
    );

    const items: HomeItem[] = [];
    const emittedLibraryIds = new Set<string>();
    for (const track of tracks) {
      const librarySong =
        (track.youtubeId ? byYoutubeId.get(track.youtubeId) : undefined) ??
        (track.trackKey ? byTrackKey.get(track.trackKey) : undefined);
      if (librarySong) {
        // Two recommendations can resolve to the same library song (one by
        // youtubeId, one by trackKey); emit it only at its first occurrence.
        if (
          !excludeSongIds.has(librarySong.id) &&
          !emittedLibraryIds.has(librarySong.id)
        ) {
          emittedLibraryIds.add(librarySong.id);
          items.push(this.toLibraryItem(librarySong));
        }
        continue;
      }
      items.push({
        songId: null,
        youtubeId: track.youtubeId,
        trackKey: track.trackKey,
        trackName: track.trackName,
        artistName: track.artistName,
        image: track.image,
        duration: track.duration,
      });
    }
    return items;
  }

  private async querySongs(where: SQL): Promise<Song[]> {
    const rows = await this.db.query.songs.findMany({
      where,
      with: {
        artists: {
          with: { artist: true },
          orderBy: [asc(schema.songArtists.position)],
        },
      },
    });
    return rows.map(
      (row) =>
        ({
          ...row,
          artists: row.artists.map((songArtist) => songArtist.artist),
        }) as Song,
    );
  }

  private async fetchSingleSeedRecommendations(
    seedSongId: string,
    limit: number,
  ): Promise<RecommendationTrack[]> {
    try {
      return await this.recommendationService.getRecommendationsForSingleSeed(
        seedSongId,
        limit,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Home recommendations failed for seed ${seedSongId}: ${message}`,
      );
      throw new ServiceUnavailableException('Recommendations unavailable');
    }
  }

  private toLibraryItem(song: Song): HomeItem {
    return {
      songId: song.id,
      youtubeId: song.youtubeId ?? null,
      trackKey: song.trackKey ?? null,
      trackName: song.trackName,
      artistName: song.artists?.[0]?.name ?? '',
      image: song.image ?? null,
      duration: song.duration ?? null,
    };
  }
}
