# Sonic Backend PR Description

> Maintenance rule: update this file before every `git push` whenever routes, workflows, schema, dependencies, or operational assumptions change. This file is intended to be the current single source of truth for agents and developers working in this repository.

## Project Overview

Sonic Backend is a modern NestJS API designed for high-performance music streaming, ingestion, and library management. It follows an asynchronous, job-based architecture for media processing and uses a global deduplicated song catalog.

The system supports:
- **Unified Playback**: A single `/songs/play` endpoint that resolves songs from various sources (global catalog, direct IDs, or YouTube).
- **Intelligent Ingestion**: Background workers handle audio downloading (`yt-dlp`), normalization/conversion (`ffmpeg`), and secure storage (Cloudflare R2).
- **Radio & Recommendations**: Similar-song recommendations from YouTube Music up-next, seeded from listening history and taste signals.
- **Library & Playlists**: Structured user library with automated "Favorites" system and dynamic mosaic thumbnails.

## Purpose

The system balances shared storage efficiency with personal user experiences. Each song is stored once globally based on its unique YouTube ID. Users maintain their own "views" of this catalog via libraries and ordered playlists without duplicating media files.

## Runtime Architecture

### Stack

- **Framework**: NestJS 11 (Modular Architecture)
- **Language**: TypeScript
- **Database**: Neon Postgres (Serverless)
- **ORM**: Drizzle ORM (with Drizzle Kit for migrations)
- **Storage**: Cloudflare R2 (S3-compatible via AWS SDK)
- **Queue**: In-memory worker queue; the API dispatches jobs to the worker over HTTP.
- **Authentication**: JWT (Access & Refresh tokens with session persistence)
- **Media**: `yt-dlp-wrap` for downloads, `ffmpeg-static` for audio processing

### Boot Flow

The application runs as two distinct processes:

1. **API Server**: Entry point in [src/apps/api/main.ts](/src/apps/api/main.ts). Handles HTTP traffic, authentication, and validation.
2. **Background Worker**: Entry point in [src/apps/worker/main.ts](/src/apps/worker/main.ts). Receives HTTP processing requests and queues them in memory to prepare media.

### Service selection (`scripts/install-termux.sh` + `scripts/run.sh`)

On Termux hosts the user now chooses which process(es) a device runs:

- The installer asks `1` API only / `2` worker only / `3` both (words also
  accepted), reading from `/dev/tty` like the database prompt and re-asking
  on invalid input. Only `DATABASE_URL` is ever prompted (both processes
  need it); no other secrets are prompted. The choice can be supplied up
  front with `SERVICES=api|worker|both` or `--services=...` (either form),
  validated before anything installs; any other value is rejected. With no
  terminal, no flag/env, and no saved choice, the installer fails telling
  the user to set `SERVICES=...` and rerun.
- The choice persists in `data/services` (next to `data/config.json`),
  written only after the chosen services started and their health checks
  passed (the installer already passes the choice to `run.sh` directly for
  the current run), so a failed or interrupted install leaves a previously
  saved choice unchanged. Reruns, `--reconfigure`, updates, and the
  generated Termux:Boot script keep it without asking again. Rerunning with
  `--services=...` or `SERVICES=...` changes it. `BACKEND_BRANCH` now
  defaults to `split-worker`, and every curl URL the installer prints is
  built from it. yt-dlp installation is skipped for API-only devices.
- `run.sh` accepts the same selection as a positional argument,
  `--services=...`/`--services VALUE`, or `SERVICES`, falling back to
  `data/services` and finally to `both` (historical default; invalid values
  in any source fail before anything starts). It starts only the chosen
  service loop(s) and waits only on started PIDs; `stop` and the
  supervisor-PID/`ps` ownership check are unchanged and work with one
  service. Per-service restart/backoff (2 s) is unchanged.
- Installer health checks and final output follow the choice: API health
  (`:3000`) only for API/both, worker health on the effective `WORKER_PORT`
  (resolved from the environment, then `$REPO/.env`, then
  `data/config.json`, default `3001`; the response must carry the worker's
  `state` field, and `waiting-for-config` warns instead of failing) only
  for worker/both,
  setup-token/LAN lines only when the API runs, started-services summary
  with only those services' log paths, and a next-step message for
  single-service choices naming `WORKER_URL`, the shared `WORKER_SECRET`,
  and `API_CALLBACK_URL` (API-side env, default
  `http://localhost:3000/song/worker-callback`; see `docs/CONFIG.md`).
- Docs for this branch were rewritten to match: `README.md` is now a
  split-service self-host guide (best-effort notice pointing at
  `release/v4` for the supported single-service setup; app named
  "Sonic Music"), `docs/CONFIG.md` updated in place, `.env.example` added
  and `.env.api.example`/`.env.worker.example` aligned to placeholders-only
  (`REPLACE_WITH_...`, optional keys commented), `LICENSE` (MIT) added with
  `"license": "MIT"` in `package.json` and the root entry of
  `package-lock.json`.

### Worker Docker Image

`Dockerfile.worker` builds the worker as a Docker service (Render):

- Base `node:22-bookworm` (resolved `undici@8.14.0` requires Node `>= 22.19.0`).
- System deps: `ffmpeg`, `python3`/`python3-pip`, plus latest `yt-dlp` via pip. JS deps via `npm ci` with install scripts enabled (`ffmpeg-static` and `bcrypt` need them).
- The image ships no `cookies.txt`; `.dockerignore` excludes `node_modules`, `dist`, `data`, `logs`, `.env*`, `cookies.txt`, `.git`, `coverage`.
- `CMD` runs `node dist/apps/worker/main.js`. Without `DATABASE_URL`/`WORKER_SECRET`/database connectivity the worker keeps serving `GET /health` as `waiting-for-config` on `WORKER_PORT` (default 3001) instead of exiting.

### Module Layout

- **`ApiModule`**: Core composition in [src/apps/api/api.module.ts](/src/apps/api/api.module.ts). Orchestrates global modules (Config, Throttler, Database, R2) and feature modules (Auth, Songs, Playlist, Search, Recommendation, Listening, Home).
- **`WorkerModule`**: Composition in [src/apps/worker/worker.module.ts](/src/apps/worker/worker.module.ts). Houses the `SongProcessor` logic.

## Data Model

Schema lives in [src/infrastructure/database/schema.ts](/src/infrastructure/database/schema.ts).

### Core Tables

- **`users`**: Profile management with `favoritesPlaylistId` to link user to their system favorites.
- **`sessions`**: Durable session tracking linked to refresh token hashes.
- **`songs`**: Unified global catalog.
  - Key fields: `youtubeId` (unique), `r2Key`, `normalizedTitle`, `normalizedArtist`, `trackKey`.
- **`lyrics`**: One cached LRCLIB result per song (`songId` unique, FK to `songs` with cascade delete).
  - Key fields: `status` (`synced` | `plain` | `instrumental` | `none`), `syncedLines` (jsonb `[{ t, text }]` in milliseconds), `plain`, `matchKey` (sha256 of `[title, artist, album, duration]` at fetch time; a mismatch refetches), `source`, `lrclibId`, `fetchedAt`, `expiresAt` (7-day TTL, set only for `none`).
- **`playlist`**: User-owned song collections.
  - Supports `isSystem` (for Favorites, etc.), `isPublic`, and `thumbnailUrl` (string array of covers).
  - Sharing: `isPublic` now means "published to sonic-web". `shareId` (nullable, unique) is the sonic-web id used to build share links; `shareSecret` (nullable) is the sonic-web bearer secret and never appears in any API response or log; `sharePending` (default false) marks a sync/revoke still owed to sonic-web.
- **`share_revocations`**: Durable pending revokes (`shareId` PK, `shareSecret`, `createdAt`) for published playlists deleted locally before their sonic-web DELETE completed.
- **`playlist_songs`**: Junction table with a mandatory `position` field for sequencing.

## Source Structure

- `src/apps/`: Entry points for API and Worker.
- `src/modules/auth/`: JWT-based auth and automatic "Favorites" initialization.
- `src/modules/songs/`: Granular song management (catalog, file handling, streaming, YouTube resolution, and the LRCLIB lyrics cache: parser, client, matcher, service, controller).
- `src/modules/playlist/`: CRUD operations with dynamic thumbnailing (mosaic of first 4 unique covers), plus `SharingService` for sonic-web publish/sync/revoke and shared-link preview/save-copy.
- `src/modules/search/`: YouTube Music song search with a 5-minute cache.
- `src/modules/recommendation/`: Radio recommendations (YouTube Music up-next) with caching.
- `src/services/`: YouTube Music client used by radio recommendations.
- `src/infrastructure/`: Low-level integrations (DB, R2, Queue, Common Guards).

## Key Components

### Unified Playback System (`SongsService`)

The `/songs/play` flow is the core of the app:
1. **Direct Lookup**: Resolves by specific `songId` if provided.
2. **Catalog Match**: Normalizes input `title` + `artist` and checks the `songs` table for an existing record.
3. **YouTube Resolution**: If not found in the catalog, resolves a YouTube source using a multi-signal scoring heuristic (Topics, Vevo, etc.).
4. **Response**: Returns `{ type: 'ready', streamUrl }` if cached in R2, or `{ type: 'job', jobId }` if processing is required.

### Background Job Flow (`SongProcessorService`)

1. Extracts audio via `yt-dlp`.
2. Converts to optimized AAC (`.m4a`) via `ffmpeg`.
3. Uploads to Cloudflare R2 and persists the song entry to the database.
4. Returns worker job status and final `streamUrl` and `song` metadata through the existing HTTP endpoints.

Download reliability notes:

- Each job has a 180 s hard limit driven by one `AbortController` passed
  through the whole download. On abort, yt-dlp (detached, own process group)
  is group-SIGKILLed including its FFmpeg children, the duration/faststart
  FFmpeg processes are killed, and an in-flight R2 upload is aborted. The
  queue slot is freed only after the job actually stopped, and a timeout
  always ends as `failed`, never `completed`. Wait estimates stay on 60 s for
  the active job plus 45 s per waiting job.
- Each download runs in its own folder under `<os.tmpdir()>/sonic-downloads`
  (yt-dlp output, partials, originals, FFmpeg output). The folder is removed
  after success, failure, or abort, once its processes stopped; leftovers are
  removed on worker startup before jobs are accepted.
- Failures carry one fixed safe message (timed out, video unavailable,
  YouTube blocked, too long, too short, storage failed, general failure). The
  worker classifies every error into this list, sends it in the failure
  callback and worker `GET /status`, and keeps the full error in its own log.
  The API accepts only list members, stores the message with the failed job,
  and `GET /song/job/:id` returns `{ status: 'failed', song: null, message }`.
  Clearing a failure for retry clears the message.
- API pending jobs expire 30 s after the job limit (checked lazily on status
  polls and new requests, no timer). An expired job — or a busy job the worker
  reports as `not_found` — is resolved from the database and storage: file
  present returns `completed`, confirmed missing marks `failed` (no new
  download from that poll), and a storage-check failure stays `503` without
  marking failed. New play requests retry expired jobs.
- `AllExceptionsFilter` (shared by API, worker, and setup mode) logs every
  500+ response with method, queryless path, status, error name/code/cause,
  and stack frame lines only. Bodies, headers, queries, tokens, SQL, params,
  detail fields, and class 22/23 DB messages are never logged; connection
  strings are redacted. Response bodies and statuses are unchanged.
- yt-dlp auth for bot-check/429 responses: the `YTDLP_COOKIES_PATH` file is
  copied (mode `0600`) into each download folder because secret files may be
  read-only and yt-dlp writes cookies back, and the copy is removed with the
  folder; a missing or unreadable file only warns and the download proceeds
  without cookies. Optional `YTDLP_PROXY` is passed as `--proxy` with
  credentials redacted from every log and error, including the stderr tail.
  Worker start logs once whether cookies and proxy are configured (no
  values). Unset variables behave as before.

### Playlist & Library Management

- **Automated Favorites**: New users receive a "Favorites" system playlist on signup. It can be edited (description) and published/shared (`isPublic`) like any playlist, but it can never be renamed (`400 "Favorites can't be renamed"`) or deleted. Other users still cannot open it by id on this server; sharing works through the sonic-web link only.
- **Dynamic Thumbnailing**: Adding or removing songs automatically triggers a refresh of the `thumbnailUrl` array (max 4 unique covers).
- **Sequencing**:
  - **Adding**: Appends with `max(position) + 1`.
  - **Removing**: Automatic decrementing of `position` for all subsequent songs in the playlist to prevent sequence gaps.
- **Playlist loads never start downloads**: `GET /playlist/:id/songs` returns a missing track with `streamUrl: ''` and its `jobId` (the `youtubeId`) and starts nothing. The app resolves such a track on demand (for the next ~3 songs) through the existing playback path — no new endpoint exists for this:
  1. `POST /song/play` with `{ "songId": "<track id>" }` (metadata fields must be absent on this path), or with `{ trackName, artistName, youtubeId }` where `artistName` is the track artists joined with `", "`. The stored row is found and, because its file is missing, the normal re-download job is created from the stored metadata.
  2. On `{ type: "job", jobId }`, poll `GET /song/job/:jobId` as today until `completed`, then stream the returned song.
- **Playlist sharing (sonic-web)**: This server is the source of truth; sonic-web (`SONIC_WEB_URL`, default `https://music-sonic.vercel.app`) holds a published snapshot. `SharingService` (`src/modules/playlist/sharing.service.ts`, 8 s timeouts, secret never logged) publishes on `isPublic` false→true via `POST /api/playlists` (or `PUT` to revive a previously revoked share id), syncs edits while public via a trailing debounced `PUT` (per-playlist timer, default 5 minutes via `SONIC_WEB_SYNC_DEBOUNCE_MS`, `0` disables; N rapid edits yield one PUT with the latest snapshot; a PUT 404 falls through to a fresh POST), and revokes via `DELETE` on unpublish or delete (404/410/403 count as done; 403 means the stored secret was rejected, so pending state is dropped with a secret-free warning). Publish/sync/revoke for one playlist run through an in-process per-playlist queue and re-read the row when they run, so overlapping operations cannot race (a queued revoke skips if the playlist is public again; a queued sync skips if it is private again). Local commits record intent first — unpublish and public edits set `sharePending=true` in the same DB update, add/remove song on a public playlist writes it just before syncing — and it is cleared only when the matching remote operation succeeds while the playlist state still matches and no newer edit landed after that snapshot was loaded (a newer `updatedAt` keeps the pending flag for the sweep; replacement credentials from a POST are still stored). A scheduled sync also invalidates the playlist songs cache when it settles, so a replaced share id is not served stale. If a just-created share's credentials cannot be persisted (DB error or 0 rows updated), the share is revoked immediately or queued in `share_revocations`. Deleting a shared playlist inserts its `share_revocations` row before the playlist row is deleted (aborting the delete if that fails) and removes it only after the remote DELETE succeeds. Failures set `sharePending`; an in-process sweep every 10 minutes retries pending PUTs/revokes (calling `syncNow` directly, never debounced) and durable `share_revocations`. Publish, revoke, and playlist delete are immediate and cancel any pending debounced sync for that playlist; `sharePending` is committed before a sync is scheduled, so a crash mid-debounce is retried by the sweep. Publishing is the only user-waited call: sonic-web 503/unreachable returns `503 { message, code: "SHARING_UNAVAILABLE" }` and 429 returns `429 { code: "SHARING_RATE_LIMITED" }`, leaving the playlist private; 0 tracks is a `400` (this includes an empty Favorites). Favorites/system playlists publish, sync, and revoke like any other playlist (500-track cap kept). Rollback note: a version that cannot share system playlists clears pending system rows without a remote DELETE and cannot unpublish them, so unpublish any published Favorites on this version (or verify remote cleanup) before rolling back or running mixed versions on one database. `shareId` is returned by `GET /playlist/getAll`, `GET /playlist/:id`, and `GET /playlist/:id/songs`; `shareSecret` is never returned. `POST /playlist/create` always creates a private playlist (`isPublic` in the body is ignored); publish via `PATCH /playlist/:id { isPublic: true }` once songs exist.
- **Save a copy from a link**: `GET /playlist/shared/:shareId/preview` proxies the sonic-web snapshot (404/410 → `404 { code: "SHARE_NOT_FOUND" }`, 503 → `SHARING_UNAVAILABLE`). `POST /playlist/shared/:shareId/save` creates a private copy: existing songs are reused by `youtubeId`; missing ones become metadata-only rows with a deterministic placeholder `r2Key` (`pending/<youtubeId>.pending`, overwritten by the worker's `updateR2Key` on download and treated as missing by every existence check), artists linked via `ArtistService`; name collisions gain ` (2)`, ` (3)` suffixes. The reserved name "Favorites" is always skipped, so a save-copy named "Favorites" becomes "Favorites (2)".

## API Surface

### Authentication
- `POST /auth/signup`: User registration (requires manual verification before first login).
- `POST /auth/login`: Credential validation (checks for verified email).
- `POST /auth/refresh`: Token rotation.
- `POST /auth/logout`: Session termination.

### Songs & Playback
- `POST /songs/play`: Unified playback (returns ready URL or job ID). Accepts `{ songId }` or `{ trackName, artistName, albumName?, duration?, image?, externalId?/trackKey?/youtubeId? (at least one) }`; a usable `youtubeId` hint skips matching and downloads that video directly.
- `GET /songs/job/:jobId`: Polling song processing status.
- `GET /songs/:id/lyrics`: Cached LRCLIB lyrics for one song (JWT required; 404 for an unknown song). Returns `{ status, synced, plain, source }` from the `lyrics` cache, fetching from LRCLIB on a miss, an expired `none`, or any title/artist/album/duration change since the fetch; concurrent fetches for the same song share one request, and a transient LRCLIB failure returns 503 without caching.
- `GET /songs/getAll`: Listing global catalog.
- `POST /song/:id/correct` (body `{ url }`, YouTube link or bare id): user correction — downloads the video and swaps it into the SAME song row (playlists/history intact; skips only the expected-duration comparison — downloadAudio's 30–600s absolute limits still apply). `200 { changed: false }` when the link matches the current video; `201 { changed: true, type: 'job', jobId }` when a replace job was queued (poll `GET /song/job/:jobId`); `400` for a non-YouTube link; `404` for an unknown song; `409 { message, existingSongId }` when another row uses that video (`409 { message }` when the video is already being downloaded by another job). The worker job carries `replaceSongId`; stream URLs are cached by `r2Key` so the swap invalidates them.

### Playlists
- `POST /playlist/create`: Create new playlist. Always created private — `isPublic` in the body is ignored; publish afterwards via `PATCH /playlist/:id` once it has songs.
- `GET /playlist/getAll`: List user playlists with song counts (includes `shareId`).
- `GET /playlist/:id/songs`: Get ordered songs from a playlist (includes `shareId`; missing files return `streamUrl: ''` + `jobId`, no download started).
- `POST /playlist/song/add`: Add song to a playlist (triggers thumbnail update; schedules a debounced sonic-web sync when public).
- `DELETE /playlist/:id/song/:songId`: Remove song (triggers thumbnail cleanup & re-indexing; schedules a debounced sync when public).
- `PATCH /playlist/:id`: Rename/description/`isPublic` toggle. `false→true` publishes synchronously (503 `SHARING_UNAVAILABLE` / 429 `SHARING_RATE_LIMITED` leave it private); `true→false` revokes asynchronously; edits while public schedule a debounced sync. Favorites allows description + `isPublic`; renaming it is `400 "Favorites can't be renamed"`.
- `DELETE /playlist/:id`: Delete whole playlist (system playlists can never be deleted; revokes the sonic-web share, durably queued on failure).
- `GET /playlist/shared/:shareId/preview` (JWT): Preview a sonic-web snapshot `{ name, description, tracks, trackCount }`; `shareId` must match `^[A-Za-z0-9]{10}$`.
- `POST /playlist/shared/:shareId/save` (JWT): Save a private copy of a shared playlist; returns `{ id, name, trackCount }`.

### Listening History

- `POST /listening/progress-sync`: Native player progress ticks (`{ mediaId, position, duration, timestamp }`, about every 30s; progress-sync token or access token). Returns `{ success: true }` even on internal failure so background syncs are not disrupted. `position` and `duration` are in seconds. In `@rntp/player` 5.13.0 the `timestamp` is captured in the same tick that reads position/duration (`System.currentTimeMillis()` on Android, `Date().timeIntervalSince1970 * 1000` on iOS), so it is the sample time in epoch milliseconds and elapsed time is derived from it; the server receive time is only a fallback when `timestamp` is missing or unusable. Reports with missing or non-positive `duration` are ignored.
- Heard-time tracking (in-memory, per user + song, capped at 10,000 entries, reset after 30 minutes idle): a report adds `position - lastPosition` to `heard` only when that advance is positive, no more than elapsed + 5s, and elapsed is at most 90s (so seeks, rewinds, and long gaps add nothing, while 1–2 missed reports still count). A first report counts `position` as heard only when position is at most 35s. Nothing is written until heard reaches 30s; the stored `durationListenedSeconds` is the heard value and only ever increases.
- Completion and locking: a row completes when `duration - position <= 35` and heard is at least `duration / 2`. A completed row is never updated again, including `playedAt`. Reports after completion are ignored until the song restarts (position back to at most 35s and below the last reported position, so repeated reports at the completion position stay tail reports); heard is capped at duration even when parts of the song are replayed; the restart is a new session that inserts a new row once it reaches 30s heard, even inside the 30-minute merge window. Uncompleted rows keep merging within 30 minutes as before.
- `GET /listening/history`, `DELETE /listening/history/:id`, `POST /listening/taste-signal`: unchanged.

### Home Sections

- `GET /home/on-repeat` ("On Repeat"), `GET /home/rediscover` ("Rediscover"), `GET /home/artist-mix` ("<Artist> Mix"), `GET /home/because-you-played` ("Because you played <Song>"): JWT required, current user only. Each returns `{ title, items }` with at most 20 items of `{ songId|null, youtubeId|null, trackKey|null, trackName, artistName, image|null, duration|null }`; library songs always carry `songId`, and fewer than 5 items returns `items: []`. A "play" is a `listening_events` row with `durationListenedSeconds >= 30`.
- Selection: on-repeat is songs with at least 2 plays in the last 30 days, by play count then most recent; rediscover is songs with at least 3 plays total and none in the last 30 days, by play count; artist-mix takes the primary artist with the most plays in the last 90 days, puts the user's most played song of theirs first, then single-seed recommendations; because-you-played seeds only from the most recent completed play and never includes it. Recommendation items that match a library song by `youtubeId` or `trackKey` carry its `songId`, and each library song is emitted only once (first occurrence) before the 5-item minimum is applied.
- `RecommendationService.getRecommendationsForSingleSeed` is the single-seed path behind the last two sections: it reuses the same similar-track fetch, dedupe, and per-artist limit as `getRecommendationsForUser` but with no taste/history blending and with fetch failures propagated instead of swallowed. `GET /recommend` is unchanged.
- Caching is in memory per user and section, capped at 1,000 entries: 1h for on-repeat and rediscover, 6h for artist-mix and because-you-played. Failures and empty sections are not cached, and a YouTube failure answers `503` for that endpoint only instead of an empty success. Because-you-played resolves its seed from the database on every request and keys its 6h cache by user plus seed song, so a newly completed song changes the section immediately. Library and recommendation song lookups are batched (`inArray` by id, `youtubeId`, or `trackKey`) with ranking and recommendation order preserved; a `youtubeId` miss falls back to `trackKey`, and lookup failures propagate instead of caching degraded items.

### Search & Recommendations
- `GET /search?q=...&limit=...`: Search YouTube Music songs (limit 1..20, default 10). Returns `[{ youtubeId, trackName, artistName, albumName, durationSec, image, source: 'ytm' }]`; filters out known durations < 30s or > 1200s; 5-minute cache; 503 when YTM is unavailable.
- `GET /recommend?limit=...&seedSongId=...`: Similar tracks for the user (radio seeds from history/taste, YTM up-next). Items carry `youtubeId` for direct playback. There is no genre-based tracks endpoint.

### Admin storage (login + admin role; full API only, not SetupModule or worker)
- `GET /admin/storage`: Current storage mode and R2 settings state (booleans only, never secrets).
- `POST /admin/storage`: Switch `STORAGE_MODE` between `local` and `r2` with settings; restarts the API.
- `GET /admin/songs`: Storage inventory for the current mode only.
  - `200: { mode: 'local'|'r2', totalCount, totalBytes, songs: [{ youtubeId, songId: string|null, title: string|null, artists: string[], image: string|null, sizeBytes, lastPlayedAt: string|null }] }`
  - Only `songs/<id>.m4a` keys count in both modes; everything else is ignored. Files without a song row return nulls with `artists: []`; rows without a file are omitted. Sorted by `sizeBytes` descending, then `youtubeId`. `lastPlayedAt` is an ISO 8601 UTC string or null.
  - `401` without login, `403` for non-admin, `503` on any storage or DB failure (never partial, safe message only).
- `DELETE /admin/songs/:youtubeId`: Delete one file from the current storage only.
  - `200: { deleted: true, youtubeId }`. The key is built server-side from the id; `400` when invalid.
  - `409 "This song is downloading. Try again shortly."` while the id is pending or busy. A missing file is success. `503` on storage failure.
  - Never touches database rows (no cascade to playlists, history, taste signals, or artist links). The next play re-downloads through the existing flow.

## Design Decisions

- **Title/Artist Normalization**: All manual lookups use lowercase, trimmed, bracket-free strings to maximize hit rate.
- **Track Key**: `songs.trackKey` is `<normalized title>-<normalized artist>` from `buildTrackKey` in `src/shared/utils/track.utils.ts`; the output is stored in the database, so its format must not change.
- **Signed URLs**: Media is never public; R2 generates short-lived URLs for secure streaming.
- **Heuristic Scoring**: YouTube resolution prioritizes "Topic" channels and "Official Video" tags to ensure quality audio.

## Known Limitations

- **Reordering**: Manual drag-and-drop position re-indexing is not yet exposed via a single "batch" endpoint.

## Suggested Maintenance Practice

Update this file before each `git push` if you change:
- Route signatures or Request DTOs.
- Background worker logic or job contracts.
- Database schema (migrations).
- External API integrations (YouTube Music, LRCLIB).
