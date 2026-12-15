import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CreatePlaylistDto, UpdatePlaylistDto } from './dto/createPlaylist.dto';
import { DRIZZLE_PROVIDER } from '../../infrastructure/database/database.module';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import * as schema from '../../infrastructure/database/schema';
import { and, asc, desc, eq, gt, or } from 'drizzle-orm';
import { AddSongToPlaylistDto } from './dto/addSongToPlaylist.dto';
import { max } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { PlaylistRepository } from './playlist.repository';
import { getTableColumns } from 'drizzle-orm';
import { toSongDto } from '../song/dto/play-response.dto';
import { PlaybackSessionService } from '../playback-session/playback-session.service';
import { R2Service } from '../../infrastructure/r2/r2.service';
import { localSongFileExists } from '../../infrastructure/storage/local-storage';
import { SharingService } from './sharing.service';

const MAX_PLAYLIST_CACHE_SIZE = 1000; // Strictly bound cache to 1000 active playlists in memory

@Injectable()
export class PlaylistService {
  private readonly logger = new Logger(PlaylistService.name);
  private readonly playlistCache = new Map<string, any>();

  constructor(
    @Inject(DRIZZLE_PROVIDER)
    private readonly db: NeonHttpDatabase<typeof schema>,
    private readonly playlistRepository: PlaylistRepository,
    private readonly playbackSessionService: PlaybackSessionService,
    private readonly r2Service: R2Service,
    private readonly configService: ConfigService,
    private readonly sharingService: SharingService,
  ) {}

  /** The share secret must never reach an API response. */
  private stripShareSecret<T extends Record<string, any>>(row: T): T {
    if (row && typeof row === 'object' && 'shareSecret' in row) {
      const { shareSecret: _shareSecret, ...rest } = row;
      return rest as T;
    }
    return row;
  }

  private isLocalMode(): boolean {
    return this.configService.get<string>('STORAGE_MODE') === 'local';
  }

  async addPlaylist(userId: string, dto: CreatePlaylistDto) {
    if (dto.name.trim().toLowerCase() === 'favorites') {
      throw new BadRequestException(
        'The name "Favorites" is reserved for the system',
      );
    }

    try {
      // Always created private; dto.isPublic is ignored here. Publishing
      // happens only via PATCH isPublic once the playlist has songs.
      const [newPlaylist] = (await this.db
        .insert(schema.playlist)
        .values({
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          userId,
          isPublic: false,
          isSystem: false, // important → user created playlist
        })
        .returning()) as any;

      return {
        message: 'Playlist created successfully',
        data: this.stripShareSecret(newPlaylist),
      };
    } catch (error: any) {
      if (error instanceof HttpException) {
        throw error;
      }
      // 🔥 Handle unique constraint (very important)
      const code = error?.code || error?.cause?.code;
      if (code === '23505') {
        throw new ConflictException(
          'You already have a playlist with this name',
        );
      }
      console.log('error: ', error);
      throw new InternalServerErrorException('Failed to create playlist');
    }
  }

  async getUserPlaylists(userId: string) {
    try {
      const playlists = await this.db
        .select({
          id: schema.playlist.id,
          name: schema.playlist.name,
          description: schema.playlist.description,
          isPublic: schema.playlist.isPublic,
          isSystem: schema.playlist.isSystem,
          shareId: schema.playlist.shareId,
          createdAt: schema.playlist.createdAt,
          thumbnailUrl: schema.playlist.thumbnailUrl,
          songCount: sql<number>`count(${schema.playlistSongs.id})`,
        })
        .from(schema.playlist)
        .leftJoin(
          schema.playlistSongs,
          eq(schema.playlist.id, schema.playlistSongs.playlistId),
        )
        .where(eq(schema.playlist.userId, userId))
        .groupBy(schema.playlist.id)
        .orderBy(desc(schema.playlist.createdAt));

      return playlists;
    } catch (error) {
      console.log('error: ', error);
      throw new InternalServerErrorException('Failed to get playlists');
    }
  }

  async getPlaylistById(userId: string, playlistId: string) {
    try {
      const playlist = await this.db
        .select({
          id: schema.playlist.id,
          name: schema.playlist.name,
          description: schema.playlist.description,
          isPublic: schema.playlist.isPublic,
          isSystem: schema.playlist.isSystem,
          shareId: schema.playlist.shareId,
          createdAt: schema.playlist.createdAt,
          updatedAt: schema.playlist.updatedAt,
          thumbnailUrl: schema.playlist.thumbnailUrl,
          songCount: sql<number>`count(${schema.playlistSongs.id})`,
        })
        .from(schema.playlist)
        .leftJoin(
          schema.playlistSongs,
          eq(schema.playlist.id, schema.playlistSongs.playlistId),
        )
        .where(
          and(
            eq(schema.playlist.id, playlistId),
            or(
              eq(schema.playlist.userId, userId),
              and(
                eq(schema.playlist.isPublic, true),
                eq(schema.playlist.isSystem, false),
              ),
            ),
          ),
        )
        .groupBy(schema.playlist.id)
        .limit(1);

      if (!playlist || playlist.length === 0) {
        throw new NotFoundException('Playlist not found');
      }

      return playlist[0];
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      console.log('error: ', error);
      throw new InternalServerErrorException('Failed to get playlist');
    }
  }

  /**
   * Fetch a playlist with its tracks. The cache stores song metadata only
   * (entries); track availability is re-checked per request against storage,
   * so a missing file is retried on every load. Stream URLs are built per
   * request from `apiBaseUrl` (local mode) so one client's address is never
   * served to another. `apiBaseUrl` is ignored in r2 mode.
   */
  async getPlaylistWithSongs(
    userId: string,
    playlistId: string,
    deviceId: string,
    apiBaseUrl?: string,
  ) {
    try {
      const cached = this.playlistCache.get(playlistId);

      let playlistData: any;

      if (
        cached &&
        (cached.user.id === userId || (cached.isPublic && !cached.isSystem))
      ) {
        // LRU Update: Delete and re-insert to move it to the end of the insertion order (most recently used)
        this.playlistCache.delete(playlistId);
        this.playlistCache.set(playlistId, cached);
        playlistData = cached;
      } else {
        const playlist = await this.db.query.playlist.findFirst({
          where: and(
            eq(schema.playlist.id, playlistId),
            or(
              eq(schema.playlist.userId, userId),
              and(
                eq(schema.playlist.isPublic, true),
                eq(schema.playlist.isSystem, false),
              ),
            ),
          ),
          with: {
            user: true,
            songs: {
              with: {
                song: {
                  with: {
                    artists: {
                      with: {
                        artist: true,
                      },
                      orderBy: [asc(schema.songArtists.position)],
                    },
                  },
                },
              },
              orderBy: [asc(schema.playlistSongs.position)],
            },
          },
        });

        if (!playlist) {
          throw new NotFoundException('Playlist not found');
        }

        playlistData = {
          id: playlist.id,
          name: playlist.name,
          description: playlist.description,
          isPublic: playlist.isPublic,
          isSystem: playlist.isSystem,
          shareId: playlist.shareId,
          thumbnailUrl: playlist.thumbnailUrl,
          createdAt: playlist.createdAt,
          updatedAt: playlist.updatedAt,
          user: {
            id: playlist.user.id,
            name: playlist.user.name,
            email: playlist.user.email,
          },
          entries: playlist.songs.map((ps) => {
            const song = ps.song as any;
            return {
              song: {
                ...song,
                artists: song.artists?.map((sa: any) => sa.artist) || [],
              },
              position: ps.position,
            };
          }),
        };

        // Bounded Cache Protection: Evict the least recently used item (the oldest insertion entry)
        if (this.playlistCache.size >= MAX_PLAYLIST_CACHE_SIZE) {
          const oldestKey = this.playlistCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.playlistCache.delete(oldestKey);
          }
        }

        this.playlistCache.set(playlistId, playlistData);
      }

      const tracks = await this.buildTracks(playlistData.entries ?? [], apiBaseUrl);

      const playbackToken =
        await this.playbackSessionService.getOrCreatePlaybackToken(
          userId,
          deviceId,
        );

      const playlistFields = { ...playlistData };
      delete playlistFields.entries;
      return {
        ...playlistFields,
        tracks,
        playbackToken,
      };
    } catch (error: any) {
      if (error instanceof HttpException) {
        throw error;
      }

      const code = error?.cause?.code || error?.code;

      switch (code) {
        case '22P02':
          throw new BadRequestException('Invalid playlist id');
        default:
          console.log('error:', error);
          throw new InternalServerErrorException('Failed to get playlist');
      }
    }
  }

  /**
   * Build per-request track DTOs. Local mode checks the ~/songs file per
   * track (no R2 calls); R2 mode uses one complete paginated prefix listing
   * for the whole playlist (no HeadObject per track). A track whose file is
   * missing is returned with an empty streamUrl plus its jobId; NO download
   * is started here. The app resolves such tracks on demand through
   * POST /song/play (see PR_DESCRIPTION.md). If the R2 listing fails, a 503
   * is thrown. An empty playlist makes no storage calls.
   */
  private async buildTracks(
    entries: Array<{ song: any; position: number }>,
    apiBaseUrl?: string,
  ) {
    if (entries.length === 0) {
      return [];
    }

    const local = this.isLocalMode();
    let existingKeys = new Set<string>();
    if (!local) {
      try {
        existingKeys = await this.r2Service.listAllKeys('songs/');
      } catch (err) {
        this.logger.error(
          'Storage listing failed for playlist load',
          err instanceof Error ? err.message : err,
        );
        throw new HttpException(
          'Storage is temporarily unavailable. Please try again later.',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
    }

    const tracks: any[] = [];
    for (const entry of entries) {
      const r2Key = entry.song?.r2Key;
      const exists = local
        ? !!r2Key && localSongFileExists(r2Key)
        : !!r2Key && existingKeys.has(r2Key);
      if (!exists) {
        tracks.push({
          ...toSongDto(entry.song, apiBaseUrl),
          streamUrl: '',
          jobId: entry.song.youtubeId,
          position: entry.position,
        });
      } else {
        tracks.push({
          ...toSongDto(entry.song, apiBaseUrl),
          position: entry.position,
        });
      }
    }
    return tracks;
  }

  async addSongToPlaylist(userId: string, dto: AddSongToPlaylistDto) {
    const { playlistId, songId } = dto;

    try {
      // 1️⃣ Check playlist ownership
      const playlist = await this.playlistRepository.findByIdAndUserId(
        userId,
        playlistId,
      );

      if (!playlist) {
        throw new NotFoundException('Playlist not found');
      }

      // 2️⃣ Get song info for thumbnail update
      const song = await this.db.query.songs.findFirst({
        where: eq(schema.songs.id, songId),
        columns: { image: true },
      });

      // 3️⃣ Get next position (max + 1)
      const lastSong = await this.db
        .select({
          maxPosition: max(schema.playlistSongs.position),
        })
        .from(schema.playlistSongs)
        .where(eq(schema.playlistSongs.playlistId, playlistId));

      const nextPosition = (lastSong[0]?.maxPosition ?? -1) + 1;

      // 4️⃣ Insert song
      await this.db.insert(schema.playlistSongs).values({
        playlistId,
        songId,
        position: nextPosition,
      });

      // 5️⃣ Update Playlist Thumbnail
      if (song?.image) {
        const currentThumbs = playlist.thumbnailUrl || [];
        if (!currentThumbs.includes(song.image) && currentThumbs.length < 4) {
          await this.db
            .update(schema.playlist)
            .set({ thumbnailUrl: [...currentThumbs, song.image] })
            .where(eq(schema.playlist.id, playlistId));
        }
      }

      this.playlistCache.delete(playlistId);

      if (playlist.isPublic) {
        await this.db
          .update(schema.playlist)
          .set({ sharePending: true })
          .where(eq(schema.playlist.id, playlistId));
        void this.sharingService
          .syncNow(playlistId)
          .finally(() => this.playlistCache.delete(playlistId));
      }

      return {
        message: 'Song added to playlist',
      };
    } catch (error: any) {
      console.log('error:', error);

      // 🔥 Handle duplicate (unique constraint)
      if (error.code === '23505') {
        throw new ConflictException('Song already exists in playlist');
      }

      if (error instanceof NotFoundException) {
        throw error;
      }

      throw new InternalServerErrorException('Failed to add song');
    }
  }

  async removeSongFromPlaylist(
    userId: string,
    playlistId: string,
    songId: string,
  ) {
    try {
      const playlist = await this.playlistRepository.findByIdAndUserId(
        userId,
        playlistId,
      );

      if (!playlist) {
        throw new NotFoundException('Playlist not found');
      }

      // 2. Resolve song image
      const song = await this.db.query.songs.findFirst({
        where: eq(schema.songs.id, songId),
        columns: { image: true },
      });

      const result = await this.playlistRepository.removeSongFromPlaylist(
        playlistId,
        songId,
      );

      if (!result) {
        throw new NotFoundException('Song not found in playlist');
      }

      // 3. Update Thumbnail if it was present and no other song uses it
      if (song?.image) {
        const currentThumbs = playlist.thumbnailUrl || [];
        if (currentThumbs.includes(song.image)) {
          // Check if any other song in THIS playlist still has the same image
          const otherSongWithSameImage = await this.db
            .select({ id: schema.songs.id })
            .from(schema.playlistSongs)
            .innerJoin(
              schema.songs,
              eq(schema.playlistSongs.songId, schema.songs.id),
            )
            .where(
              and(
                eq(schema.playlistSongs.playlistId, playlistId),
                eq(schema.songs.image, song.image),
              ),
            )
            .limit(1);

          if (otherSongWithSameImage.length === 0) {
            const updatedThumbs = currentThumbs.filter(
              (img) => img !== song.image,
            );
            await this.db
              .update(schema.playlist)
              .set({ thumbnailUrl: updatedThumbs })
              .where(eq(schema.playlist.id, playlistId));
          }
        }
      }

      this.playlistCache.delete(playlistId);

      if (playlist.isPublic) {
        await this.db
          .update(schema.playlist)
          .set({ sharePending: true })
          .where(eq(schema.playlist.id, playlistId));
        void this.sharingService
          .syncNow(playlistId)
          .finally(() => this.playlistCache.delete(playlistId));
      }

      return {
        message: 'Song removed from playlist',
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      console.log('error:', error);
      throw new InternalServerErrorException('Failed to remove song');
    }
  }
  async deletePlaylist(userId: string, playlistId: string) {
    try {
      const playlist = await this.playlistRepository.findByIdAndUserId(
        userId,
        playlistId,
      );
      if (!playlist) {
        throw new NotFoundException('Playlist not found');
      }

      if (playlist.isSystem) {
        throw new BadRequestException('System playlists cannot be deleted');
      }

      // Durable revoke first: once the row (and its secret) is gone, a
      // failed remote DELETE could never be retried. If this insert
      // fails, abort the delete instead of losing the secret.
      const shareId = (playlist as any).shareId;
      const shareSecret = (playlist as any).shareSecret;
      if (shareId && shareSecret) {
        try {
          await this.db
            .insert(schema.shareRevocations)
            .values({ shareId, shareSecret })
            .onConflictDoNothing();
        } catch (error: any) {
          this.logger.error(
            `Failed to persist pending revoke before playlist delete (${error?.code ?? error?.cause?.code ?? error?.constructor?.name ?? 'Error'})`,
          );
          throw new InternalServerErrorException('Failed to delete playlist');
        }
      }

      const result = (await this.playlistRepository.deletePlaylist(
        userId,
        playlistId,
      )) as any;

      if (!result || result.length === 0) {
        throw new NotFoundException('Playlist not found');
      }

      this.playlistCache.delete(playlistId);

      const deletedShareId = (result[0] as any)?.shareId;
      const deletedShareSecret = (result[0] as any)?.shareSecret;
      if (deletedShareId && deletedShareSecret) {
        void this.sharingService.handleDeletedShare(
          deletedShareId,
          deletedShareSecret,
        );
      }

      return {
        message: 'Playlist deleted successfully',
      };
    } catch (error: any) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(
        `Failed to delete playlist (${error?.code ?? error?.cause?.code ?? error?.constructor?.name ?? 'Error'})`,
      );
      throw new InternalServerErrorException('Failed to delete playlist');
    }
  }

  async createFavoritesPlaylist(userId: string) {
    // 1️⃣ Check if already exists
    const existing = await this.db.query.playlist.findFirst({
      where: and(
        eq(schema.playlist.userId, userId),
        eq(schema.playlist.isSystem, true),
      ),
    });

    if (existing) return existing;

    try {
      // 2️⃣ Create playlist
      const [newPlaylist] = (await this.db
        .insert(schema.playlist)
        .values({
          name: 'Favorites',
          description: 'Your favorite tracks, all in one place.',
          userId,
          isSystem: false,
          isPublic: false,
        })
        .returning()) as any;

      return newPlaylist;
    } catch (err: any) {
      // Handle race condition (duplicate creation)
      // Re-fetch if another request already created it
      const retry = await this.db.query.playlist.findFirst({
        where: and(
          eq(schema.playlist.userId, userId),
          eq(schema.playlist.isSystem, true),
        ),
      });

      if (retry) return retry;

      throw err;
    }
  }

  async findUserPlaylistIdsBySong(userId: string, songId: string) {
    try {
      const playlists = await this.db
        .select({
          id: schema.playlist.id,
        })
        .from(schema.playlistSongs)
        .innerJoin(
          schema.playlist,
          eq(schema.playlistSongs.playlistId, schema.playlist.id),
        )
        .where(
          and(
            // song exists
            eq(schema.playlistSongs.songId, songId),

            // belongs to user
            eq(schema.playlist.userId, userId),

            // exclude system playlists
            eq(schema.playlist.isSystem, false),
          ),
        );

      return playlists.map((playlist) => playlist.id);
    } catch (error: any) {
      // already normalized
      if (error instanceof HttpException) {
        throw error;
      }

      // invalid uuid / malformed input
      if (error?.code === '22P02') {
        throw new BadRequestException('Invalid request data');
      }

      // known db constraint violations
      if (
        error?.code === '23503' ||
        error?.code === '23505' ||
        error?.code === '23514'
      ) {
        throw new BadRequestException('Invalid request');
      }

      // internal logging only
      console.error('findPlaylistsContainingSong error:', {
        message: error?.message,
        code: error?.code,
      });

      // safe generic response
      throw new InternalServerErrorException('Something went wrong');
    }
  }

  async updatePlaylist(
    userId: string,
    playListId: string,
    dto: UpdatePlaylistDto,
  ) {
    const existing = await this.db.query.playlist.findFirst({
      where: and(
        eq(schema.playlist.id, playListId),
        eq(schema.playlist.userId, userId),
      ),
    });

    if (!existing) {
      throw new NotFoundException('Playlist not found');
    }

    if (existing.isSystem && dto.isPublic === true) {
      throw new BadRequestException(
        'Favorites and system playlists cannot be shared.',
      );
    }

    const wasPublic = existing.isPublic;
    let updatedPlaylist: any = existing;

    try {
      // Name/description (and an immediate unpublish) land in the DB first;
      // isPublic=true is only set by a successful publish below. When the
      // playlist is (or stays) public, sharePending=true is committed in
      // this same update so the remote intent is durable before any HTTP.
      const editingWhilePublic =
        wasPublic &&
        dto.isPublic !== false &&
        (dto.name !== undefined || dto.description !== undefined);
      const setFields: Record<string, any> = {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.description !== undefined && {
          description: dto.description,
        }),
        ...(dto.isPublic === false &&
          wasPublic && { isPublic: false, sharePending: true }),
        ...(editingWhilePublic && { sharePending: true }),
      };

      if (Object.keys(setFields).length > 0) {
        const updated = await this.db
          .update(schema.playlist)
          .set(setFields)
          .where(
            and(
              eq(schema.playlist.id, playListId),
              eq(schema.playlist.userId, userId),
              eq(schema.playlist.isSystem, false),
            ),
          )
          .returning();

        if (updated.length === 0) {
          throw new NotFoundException('Playlist not found');
        }
        updatedPlaylist = updated[0];
      }
    } catch (error: any) {
      if (error instanceof HttpException) {
        throw error;
      }

      const code = error?.cause?.code || error?.code;

      switch (code) {
        case '22P02':
          throw new BadRequestException('Invalid playlist id');

        case '23505':
          throw new ConflictException('Playlist already exists');

        case '23503':
          throw new BadRequestException('Referenced resource does not exist');

        default:
          throw new InternalServerErrorException('Failed to update playlist');
      }
    }

    this.playlistCache.delete(playListId);

    // false → true: the user waits on sonic-web; on failure the playlist
    // stays private (name/description edits above remain saved). The cache
    // is dropped again after publish settles so a load that raced the
    // publish cannot keep serving the pre-publish snapshot.
    if (dto.isPublic === true && !wasPublic) {
      try {
        await this.sharingService.publish(playListId);
      } finally {
        this.playlistCache.delete(playListId);
      }
      const refreshed = await this.db.query.playlist.findFirst({
        where: eq(schema.playlist.id, playListId),
      });
      return this.stripShareSecret(refreshed ?? updatedPlaylist);
    }

    // true → false: revoke without making the request wait on sonic-web.
    if (dto.isPublic === false && wasPublic) {
      void this.sharingService
        .revokePlaylistShare(playListId)
        .finally(() => this.playlistCache.delete(playListId));
      return this.stripShareSecret(updatedPlaylist);
    }

    // Edit while public: push the new snapshot asynchronously.
    if (
      wasPublic &&
      (dto.name !== undefined ||
        dto.description !== undefined ||
        dto.isPublic === true)
    ) {
      void this.sharingService
        .syncNow(playListId)
        .finally(() => this.playlistCache.delete(playListId));
    }

    return this.stripShareSecret(updatedPlaylist);
  }

  /** Preview a shared playlist fetched from sonic-web. */
  async previewSharedPlaylist(shareId: string) {
    return this.sharingService.fetchPreview(shareId);
  }

  /** Save a private copy of a shared playlist for the caller. */
  async saveSharedPlaylist(userId: string, shareId: string) {
    return this.sharingService.saveSharedPlaylist(userId, shareId);
  }
}
