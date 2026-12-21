import {
  pgTable,
  uuid,
  varchar,
  boolean,
  timestamp,
  text,
  integer,
  jsonb,
  uniqueIndex,
  index,
  primaryKey,
  pgEnum,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';

export const userRoleEnum = pgEnum('user_role', ['user', 'admin']);

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: varchar('name', { length: 150 }).notNull(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  emailVerified: boolean('email_verified').default(false),
  favoritesPlaylistId: uuid('favorites_playlist_id').references(
    () => playlist.id,
    { onDelete: 'set null' },
  ),
  role: userRoleEnum('role').default('user').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const sessions = pgTable('sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  refreshTokenHash: varchar('refresh_token_hash', { length: 255 }).notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const songs = pgTable('songs', {
  id: uuid('id').defaultRandom().primaryKey(),

  // 🎬 SOURCE (AUDIO)
  youtubeId: text('youtube_id').notNull().unique(),
  r2Key: text('r2_key').notNull().unique(),

  // 🎵 METADATA
  trackName: text('track_name').notNull(),
  albumName: text('album_name'),
  duration: integer('duration').notNull(),

  image: text('image'),
  // optional cache
  trackKey: text('track_key'),

  // 🌐 EXTERNAL MAPPING (OPTIONAL)
  // Used to map this record to external systems (e.g., MusicBrainz, iTunes, etc.)
  externalId: text('external_id'),

  // 🧪 NORMALIZATION (CRITICAL)
  normalizedTrackName: text('normalized_track_name').notNull(),

  // 🧾 DEBUG / FALLBACK
  youtubeTitle: text('youtube_title'),

  matchSource: text('match_source', {
    enum: ['ytm_hint', 'ytm_search', 'data_api', 'user_correction'],
  }),

  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => [
  index('songs_external_id_idx').on(table.externalId),
  index('songs_track_key_idx').on(table.trackKey),
  index('songs_normalized_track_name_idx').on(table.normalizedTrackName),
]);

export const playlist = pgTable(
  'playlist',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: varchar('name', { length: 150 }).notNull(),
    description: varchar('description', { length: 255 }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    isPublic: boolean('is_public').default(false).notNull(),
    isSystem: boolean('is_system').default(false).notNull(),
    // Playlist sharing via sonic-web. isPublic now means "published to
    // sonic-web". shareSecret is the sonic-web bearer secret; it must
    // never appear in any API response or log line.
    shareId: text('share_id').unique(),
    shareSecret: text('share_secret'),
    sharePending: boolean('share_pending').default(false).notNull(),
    thumbnailUrl: text('thumbnail_url').array(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex('unique_user_playlist_name').on(table.userId, table.name),
    index('user_id_idx').on(table.userId),
  ],
);

export const playlistSongs = pgTable(
  'playlist_songs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    playlistId: uuid('playlist_id')
      .notNull()
      .references(() => playlist.id, { onDelete: 'cascade' }),
    songId: uuid('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    addedAt: timestamp('added_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('unique_playlist_song_idx').on(table.playlistId, table.songId),
    index('playlist_order_idx').on(table.playlistId, table.position),
    index('playlist_id_idx').on(table.playlistId),
    index('song_id_idx').on(table.songId),
  ],
);

// ─── Artists (permanent) ─────────────────────────────────────────────────────

export const artists = pgTable('artists', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  // Lowercase, symbol-stripped version for dedup (e.g. "jasmine sandlas")
  normalizedName: text('normalized_name').notNull().unique(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Many-to-many: song ↔ artist (permanent join table)
export const songArtists = pgTable(
  'song_artists',
  {
    songId: uuid('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    artistId: uuid('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    // 0 = primary/first artist, 1+ = featured artists (in source order)
    position: integer('position').notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.songId, table.artistId] }),
    index('sa_artist_id_idx').on(table.artistId),
    index('sa_song_id_idx').on(table.songId),
  ],
);

export const listeningEvents = pgTable(
  'listening_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    songId: uuid('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    playedAt: timestamp('played_at').defaultNow().notNull(),
    durationListenedSeconds: integer('duration_listened_seconds').default(0),
    completed: boolean('completed').default(false),
    playSource: text('play_source', {
      enum: ['search', 'playlist', 'radio', 'queue', 'history'],
    }),
  },
  (table) => [
    // Composite index for fast history retrieval: SELECT ... WHERE user_id = ? ORDER BY played_at DESC
    index('le_user_played_idx').on(table.userId, table.playedAt),

    // Composite index for ultra-fast coalescing check: SELECT ... WHERE user_id = ? AND song_id = ? AND played_at >= ? ORDER BY played_at DESC
    index('le_user_song_played_idx').on(table.userId, table.songId, table.playedAt),

    // Maintain single song_id index for cascade deletes or stats aggregations
    index('le_song_id_idx').on(table.songId),
  ],
);

// ─── Playlist sharing (durable revocations for deleted playlists) ──────────
// When a published playlist is deleted locally, its row (and share secret)
// is gone. If the sonic-web DELETE cannot complete, the pending revoke is
// kept here so the background sweep can retry it.

export const shareRevocations = pgTable('share_revocations', {
  shareId: text('share_id').primaryKey(),
  shareSecret: text('share_secret').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ─── Lyrics (LRCLIB cache, one row per song) ────────────────────────────────

export const lyrics = pgTable('lyrics', {
  id: uuid('id').defaultRandom().primaryKey(),
  songId: uuid('song_id')
    .notNull()
    .unique()
    .references(() => songs.id, { onDelete: 'cascade' }),
  status: text('status', {
    enum: ['synced', 'plain', 'instrumental', 'none'],
  }).notNull(),
  syncedLines:
    jsonb('synced_lines').$type<Array<{ t: number; text: string }>>(),
  plain: text('plain'),
  matchKey: text('match_key'),
  source: text('source'),
  lrclibId: integer('lrclib_id'),
  fetchedAt: timestamp('fetched_at').defaultNow().notNull(),
  expiresAt: timestamp('expires_at'),
});

// ─── Relations ───────────────────────────────────────────────────────────────

export const tasteSignals = pgTable(
  'taste_signals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    songId: uuid('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    signalType: text('signal_type', { enum: ['manual_queue', 'play_next'] }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('ts_user_created_idx').on(table.userId, table.createdAt),
  ]
);

export const tasteSignalsRelations = relations(
  tasteSignals,
  ({ one }) => ({
    user: one(users, {
      fields: [tasteSignals.userId],
      references: [users.id],
    }),
    song: one(songs, {
      fields: [tasteSignals.songId],
      references: [songs.id],
    }),
  }),
);

export const listeningEventsRelations = relations(
  listeningEvents,
  ({ one }) => ({
    user: one(users, {
      fields: [listeningEvents.userId],
      references: [users.id],
    }),
    song: one(songs, {
      fields: [listeningEvents.songId],
      references: [songs.id],
    }),
  }),
);

export const usersRelations = relations(users, ({ many }) => ({
  sessions: many(sessions),
  playlists: many(playlist),
  listeningEvents: many(listeningEvents),
  tasteSignals: many(tasteSignals),
}));

export const songsRelations = relations(songs, ({ many, one }) => ({
  artists: many(songArtists),
  listeningEvents: many(listeningEvents),
  tasteSignals: many(tasteSignals),
  lyrics: one(lyrics, {
    fields: [songs.id],
    references: [lyrics.songId],
  }),
}));

export const lyricsRelations = relations(lyrics, ({ one }) => ({
  song: one(songs, {
    fields: [lyrics.songId],
    references: [songs.id],
  }),
}));

export const artistsRelations = relations(artists, ({ many }) => ({
  songs: many(songArtists),
}));

export const playlistRelations = relations(playlist, ({ many, one }) => ({
  songs: many(playlistSongs),
  user: one(users, {
    fields: [playlist.userId],
    references: [users.id],
  }),
}));

export const playlistSongsRelations = relations(playlistSongs, ({ one }) => ({
  playlist: one(playlist, {
    fields: [playlistSongs.playlistId],
    references: [playlist.id],
  }),
  song: one(songs, {
    fields: [playlistSongs.songId],
    references: [songs.id],
  }),
}));

export const songArtistsRelations = relations(songArtists, ({ one }) => ({
  song: one(songs, {
    fields: [songArtists.songId],
    references: [songs.id],
  }),
  artist: one(artists, {
    fields: [songArtists.artistId],
    references: [artists.id],
  }),
}));
