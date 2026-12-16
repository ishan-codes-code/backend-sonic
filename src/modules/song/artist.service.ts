import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq, inArray } from 'drizzle-orm';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { DRIZZLE_PROVIDER } from '../../infrastructure/database/database.module';
import * as schema from '../../infrastructure/database/schema';
import { normalizeString } from '../../shared/utils/string.utils';
import { splitArtists } from '../../shared/utils/artist.utils';

/** Chunk size for batched artist/link inserts (one round trip per chunk). */
const LINK_CHUNK_SIZE = 100;

@Injectable()
export class ArtistService {
  private readonly logger = new Logger(ArtistService.name);

  constructor(
    @Inject(DRIZZLE_PROVIDER)
    private readonly db: NeonHttpDatabase<typeof schema>,
  ) {}

  /**
   * High-level method to handle splitting, upserting, and linking artists to a song.
   * This ensures the new relational structure stays in sync with incoming data.
   */
  async linkArtistsToSong(songId: string, names: string[]) {
    await this.linkArtistsToSongs([{ songId, names }]);
  }

  /**
   * Batched form of linkArtistsToSong for many songs at once: unique
   * artists are inserted in chunks (get-or-create by normalized name, then
   * one re-select for conflicts), and song↔artist links are inserted in
   * chunks. Semantics match the per-song path: the first display name for a
   * normalized name wins, link position is the artist's index in the
   * song's name list, duplicates link once, and failures are logged and
   * skipped per chunk instead of failing the whole batch.
   */
  async linkArtistsToSongs(
    entries: Array<{ songId: string; names: string[] }>,
  ): Promise<void> {
    const artistByNorm = new Map<string, { name: string; normalizedName: string }>();
    const links: Array<{ songId: string; normalizedName: string; position: number }> = [];

    for (const { songId, names } of entries) {
      const seenForSong = new Set<string>();
      for (const [index, name] of names.entries()) {
        const norm = normalizeString(name) || name.trim().toLowerCase();
        if (!norm || seenForSong.has(norm)) continue;
        seenForSong.add(norm);
        if (!artistByNorm.has(norm)) {
          artistByNorm.set(norm, { name, normalizedName: norm });
        }
        links.push({ songId, normalizedName: norm, position: index });
      }
    }

    if (artistByNorm.size === 0) return;

    const idByNorm = new Map<string, string>();
    const artistValues = [...artistByNorm.values()];

    for (let i = 0; i < artistValues.length; i += LINK_CHUNK_SIZE) {
      const chunk = artistValues.slice(i, i + LINK_CHUNK_SIZE);
      try {
        const inserted = await this.db
          .insert(schema.artists)
          .values(chunk)
          .onConflictDoNothing()
          .returning({
            id: schema.artists.id,
            normalizedName: schema.artists.normalizedName,
          });
        for (const row of inserted) {
          idByNorm.set(row.normalizedName, row.id);
        }
      } catch (err) {
        this.logger.error(
          `Failed to insert batch of artists: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const missingNorms = [...artistByNorm.keys()].filter(
      (norm) => !idByNorm.has(norm),
    );
    if (missingNorms.length > 0) {
      try {
        const existing = await this.db
          .select({
            id: schema.artists.id,
            normalizedName: schema.artists.normalizedName,
          })
          .from(schema.artists)
          .where(inArray(schema.artists.normalizedName, missingNorms));
        for (const row of existing) {
          idByNorm.set(row.normalizedName, row.id);
        }
      } catch (err) {
        this.logger.error(
          `Failed to re-select artists: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const linkValues = links
      .filter((link) => idByNorm.has(link.normalizedName))
      .map((link) => ({
        songId: link.songId,
        artistId: idByNorm.get(link.normalizedName) as string,
        position: link.position,
      }));

    for (let i = 0; i < linkValues.length; i += LINK_CHUNK_SIZE) {
      const chunk = linkValues.slice(i, i + LINK_CHUNK_SIZE);
      try {
        await this.db
          .insert(schema.songArtists)
          .values(chunk)
          .onConflictDoNothing();
      } catch (err) {
        this.logger.error(
          `Failed to link batch of artists: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Fully synchronizes the artists for a song to match the provided list.
   * Only called if a mismatch is detected.
   */
  async syncSongArtists(songId: string, rawArtistName: string) {
    const names = splitArtists(rawArtistName);

    // 1. Delete all existing relations for this song
    await this.db
      .delete(schema.songArtists)
      .where(eq(schema.songArtists.songId, songId));

    // 2. Link the new ones
    await this.linkArtistsToSong(songId, names);
  }
}
