# Runtime configuration

The API and worker share `data/config.json` (or the file selected by
`CONFIG_PATH`, relative to the process working directory). Configuration uses
this precedence:

1. Process environment variables, including values loaded from an existing `.env` file.
2. `data/config.json`.
3. Built-in defaults.

The API writes config updates atomically while holding an exclusive lock.
Config and setup-token hash files are mode `0600`. The API alone generates
missing JWT access, JWT refresh, and worker secrets; the worker never generates
secrets. If a key is set in the environment, that value wins and the key is
reported as environment-locked by the setup status endpoint. The app cannot
change environment-locked values.

Config file keys use the same names as environment variables, for example:

```json
{
  "DATABASE_URL": "postgresql://...",
  "PORT": "3000",
  "R2_ACCOUNT_ID": "account-id",
  "R2_ACCESS_KEY": "access-key",
  "R2_SECRET_KEY": "secret-key",
  "R2_BUCKET": "bucket-name"
}
```

The API keys are `PORT`, `DATABASE_URL`, `STORAGE_MODE`,
`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `JWT_ACCESS_EXPIRES_IN`,
`JWT_REFRESH_EXPIRES_IN`, `JWT_PLAYBACK_SECRET`, `YOUTUBE_API_KEY`,
`YOUTUBE_API_KEY_DEV`, `YOUTUBE_API_KEY_BACKUP`, `YOUTUBE_API_KEY_PROD`,
`WORKER_URL`, `WORKER_SECRET`, `WORKER_STREAM_SECRET`, `WORKER_STREAM_URL`,
`API_CORS_ORIGIN`, `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY`,
`R2_SECRET_KEY`, `R2_BUCKET`, `YTDLP_COOKIES_PATH`, `YTDLP_PROXY`,
`USE_WS_DB`, and `NODE_ENV`. Keys that are no longer recognized and are left
in `data/config.json` or the environment are ignored when the config loads,
so they do not block startup.

`API_CALLBACK_URL` is the exception: it is read by the API from the process
environment (including `.env`) at job dispatch time
(`src/modules/song/song-jobs.service.ts`) and is not one of the runtime
config keys above, so it cannot be saved in `data/config.json` or set
through setup. Unset, the callback sent to the worker is
`http://localhost:3000/song/worker-callback` — only correct when both
processes share a host. On split hosts set it to an address the worker can
reach, ending in `/song/worker-callback`.

`YTDLP_COOKIES_PATH` points at a Netscape-format cookies file used to
authenticate yt-dlp downloads (this is what clears "Sign in to confirm
you're not a bot" and HTTP 429 responses). Render secret files work: the file
is copied into each download's temp folder because secret files may be
read-only and yt-dlp writes cookies back, and the mode `0600` copy is removed
with the folder. When unset, `<working directory>/cookies.txt` is used when
present. A missing or unreadable explicitly-configured file only logs a
warning (never the file contents) and the download proceeds without cookies.
`YTDLP_PROXY` (optional) is passed to yt-dlp as `--proxy`; its credentials
are redacted from every log and error, including the yt-dlp stderr tail. At
worker start the log reports once whether cookies and proxy are configured,
without values. Unset variables behave exactly as before (Termux).

`STORAGE_MODE` is `"local"` or `"r2"`, settable through `POST /setup/config`
or as an environment override like any other key. A missing or blank value
means `"r2"`; any other value is rejected by setup (and, when it arrives via
the environment, keeps setup required until fixed).

Setup is complete only when every mode-required key is set and non-blank.
In `r2` mode: `DATABASE_URL`, `R2_ACCOUNT_ID` (or legacy
`CLOUDFLARE_ACCOUNT_ID`), `R2_ACCESS_KEY`, `R2_SECRET_KEY`, `R2_BUCKET`,
`WORKER_STREAM_URL`, `JWT_PLAYBACK_SECRET`, and `YOUTUBE_API_KEY`.
A trailing slash on `WORKER_STREAM_URL` is stripped when
the config loads, so stream URLs never contain `//`. In `local` mode only
`DATABASE_URL` and `YOUTUBE_API_KEY` are required: no R2
keys, no `WORKER_STREAM_URL`, and no user-provided playback secret. When a
local setup is saved and no playback secret exists anywhere (environment,
request, or stored file), the API generates one and persists it alongside the
other values; an existing secret is never replaced, and restarts keep the
saved value.

The worker keys are `WORKER_PORT`, `DATABASE_URL`, `STORAGE_MODE`,
`WORKER_SECRET`, `WORKER_CORS_ORIGIN`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY`,
`R2_SECRET_KEY`, and `R2_BUCKET`, plus `YTDLP_COOKIES_PATH` and
`YTDLP_PROXY` for downloads (see above). Both the API and the worker use the saved
mode after setup: the API restarts after every config save, and the worker
restarts (under the supervisor) whenever any saved key except `WORKER_SECRET`
changes, which includes `STORAGE_MODE`.

## Local storage mode

Local mode stores audio in `~/songs`, resolved from the process home
directory. The database schema and the `songs/<youtubeId>.m4a` key format are
unchanged; the local path is the home directory joined with the key, giving
`~/songs/<youtubeId>.m4a`. Only that exact form is ever resolved, and only
files inside `~/songs` are ever served; nothing else in the home directory is
touched, and an already-existing `~/songs` keeps its unrelated files.
`~/songs` itself must be a real directory at the expected location: a symlink
is rejected rather than followed, and any operation that finds the folder
missing, swapped, or otherwise unsafe fails instead of falling back.

Saving a local setup first creates `~/songs` and verifies write, read, and
delete with a probe file that is removed afterwards; the save fails with a
clear error when the folder cannot be used, and there is no fallback folder.
Downloads keep the existing download, duration, and faststart steps, each in
its own folder under `<os.tmpdir()>/sonic-downloads` with a 180 s abort
timeout, then the finished file is copied to a temporary file inside `~/songs`
and atomically renamed to its final name; the song is marked ready only after
the rename, the download folder is cleaned up on success, failure, or abort,
and local mode makes no R2 calls. Failures report one fixed safe message (see
`PR_DESCRIPTION.md`); the full error stays in the worker log.

A database row alone never means a local song is ready. When a file is
missing, every play path (direct play, metadata play, playlist tracks, and
job status) starts a new download instead of returning a broken URL:
single-song paths return a `job` response, job status returns `active`, and
playlist tracks are returned with an empty `streamUrl` plus the `jobId` to
poll.

Changing `STORAGE_MODE` on an already configured server is allowed but
performs no migration and no data movement: content available under the new
mode keeps working, and anything missing under local mode is re-downloaded on
demand. There is no storage switching UI, song migration, phone storage, or
web page in scope.

Split-host caveat: local mode resolves `~/songs` on each process's own host
(the worker writes there, the API serves from there). API and worker on
different machines therefore do not share local files — use `r2` mode for
split hosts and reserve `local` for both processes on one host.

## Admin song storage

An admin (login plus the admin role) can see which song files use space and
delete them to free it. Both routes live under `/admin`, are registered in
`ApiModule` only (not `SetupModule` or the worker), and use the current
storage mode the same way playback does. No schema changes.

`GET /admin/songs` lists the current storage only and returns
`{ mode: 'local'|'r2', totalCount, totalBytes, songs: [{ youtubeId, songId,
title, artists, image, sizeBytes, lastPlayedAt }] }`. Only `songs/<id>.m4a`
keys count in both modes; everything else is ignored. R2 lists keys with
sizes under `songs/` across all pages (no per-file `HeadObject`); local mode
reads `~/songs` through the validated directory helpers (regular files only,
never following symlinks). Song rows are fetched by `r2Key` with artists
ordered by position in batches of 500, and last played is
`max(listening_events.played_at)` across all users grouped by song, also
batched. Files without a row return nulls with `artists: []`; rows without a
file are omitted. The default sort is `sizeBytes` descending, then
`youtubeId`. `lastPlayedAt` is an ISO 8601 UTC string or null, interpreted
exactly as drizzle reads `playedAt` so the server timezone cannot shift it.
An unsafe, missing, or unreadable folder, any R2 failure, or any DB failure
is a `503` with a safe message; partial lists are never returned.

`DELETE /admin/songs/:youtubeId` deletes one file from the current storage
only and returns `{ deleted: true, youtubeId }`. The id is validated and the
key is built server-side (`400` when invalid); paths or keys are never
accepted from the client. While the id is pending or busy in the shared
`SongJobsService` the delete is rejected with `409 "This song is downloading.
Try again shortly."` R2 deletes that one object; local mode deletes only a
regular file via `unlinkInMusicDir` with a validated handle, refusing
symlinks or directories. A missing file is success; storage failures are
`503`. No database row is deleted or updated (which would cascade to playlist
entries, listening history, taste signals, and artist links), so the next
play re-downloads through the existing flow.

## Admin users

`POST /auth/signup` accepts an optional `setupToken`. Omitted, it creates a
pending user (`role: "user"`, waiting for approval). A valid setup token
creates an approved admin (`role: "admin"`), even when admins already exist.
A present-but-invalid token (including an empty string) is `400` and creates
nothing; `role` and approval are server-decided and never accepted from the
client. The token is never logged or returned, so keep it private: it is an
administrator credential and the recovery path if no admin remains.

Login checks the password before approval. A wrong password is `401 "Invalid
credentials"`; a correct password on a pending account is `401 "Waiting for
admin approval. Ask your server admin."`

Admin routes live under `/admin`, are registered in `ApiModule` only, and
require login plus the admin role (`JwtAuthGuard` then `AdminGuard`).
`GET /admin/users` returns every user as
`[{ id, name, email, role, approved, createdAt }]` (`approved` is
`emailVerified === true`; `null` counts as false; no password hashes). The app
filters this one list and counts pending users itself. `POST
/admin/users/:id/approve` approves a pending user; `POST
/admin/users/:id/reject` deletes a pending user only (the pending-only
condition is in the delete itself, so a concurrent approval cannot delete an
approved user or admin; sessions, playlists including Favorites, listening
history, and taste signals go with the row via cascades); `POST
/admin/users/:id/make-admin` promotes an approved user; `POST
/admin/users/:id/remove-admin` demotes to `"user"` while keeping approval. An
admin cannot remove their own admin role (`400`). IDs are UUIDs (`400` when
invalid); a missing user is `404` and a disallowed action is `400`.

## Local streaming endpoint

In local mode the API serves audio itself at `GET /stream/<youtubeId>` (HEAD
is supported too). Requests authenticate with
`Authorization: Bearer <playback token>`; the API verifies the signature
against `JWT_PLAYBACK_SECRET`, the expiry, and scope `"stream"`, and rejects
login tokens. Tokens are never logged. Full responses are `200`, single-range
responses are `206`, unsatisfiable ranges are `416` with
`Content-Range: bytes */<size>`, and missing files are `404`. Audio headers
(`Content-Type: audio/mp4`, `Accept-Ranges: bytes`, `Content-Length`, and
`Content-Range` for ranges) are set, and bytes stream from disk without
loading the whole file into memory. IDs are validated, path and symlink
escapes are rejected, and the endpoint answers `404` in `r2` mode.

Play responses embed `<API base>/stream/<youtubeId>`. The base is derived per
request from the request the phone used to reach the API: the host comes from
the first `X-Forwarded-Host` entry when present, else the `Host` header, and
is strictly validated (hostname/IP with optional port only, no credentials or
paths); the scheme comes from `X-Forwarded-Proto` when it is exactly
`http`/`https` (how proxies and tunnels report the outer HTTPS connection),
else the direct connection protocol. Localhost is never assumed: it appears
only when the client itself used it. This cannot redirect one client's token
elsewhere, because each derived URL is returned only to the requester that
supplied those headers and absolute local stream URLs are never cached or
shared across requests (the playlist and stream-URL caches hold metadata
only).

## Setup flow

On first API boot, a high-entropy setup token is printed once and only its
SHA-256 hash is stored under the config directory. Keep the token private; the
API does not reveal it again, and anyone holding it can create admin accounts
through signup. `GET /setup/status` and `POST /setup/config` require it in
`X-Setup-Token`, are rate-limited, and never return secret values. Status
reports per-key configuration booleans and environment-locked keys.

`POST /setup/config` accepts whitelisted string keys. The mobile app sends
all mode-required keys except `DATABASE_URL` (which the Termux installer
already stored) in one request, leaving out environment-locked keys: in `r2`
mode that is `STORAGE_MODE` (optional, defaults to `"r2"`), the R2 keys,
`WORKER_STREAM_URL`, `JWT_PLAYBACK_SECRET`, and `YOUTUBE_API_KEY`; in
`local` mode it is `STORAGE_MODE: "local"` plus `YOUTUBE_API_KEY`
(`JWT_PLAYBACK_SECRET` may be supplied
but is generated when omitted). A supplied `DATABASE_URL` must pass
`select 1`; database migrations then run before values are saved. The API
responds with migration status, the effective `storageMode`, and
`generatedKeys` (secret names only, never values), then exits cleanly after
the response. Run it under `scripts/run.sh` or the Termux installer so it is
restarted automatically. Setup-token authorization remains available for later
edits; protect the token as an administrator credential. `GET /setup/status`
additionally reports `storageModes: ["local", "r2"]`, the modes this backend
supports; older backends omit the field, which the app must treat as
`"r2" only`.

Updating either JWT secret invalidates existing JWTs. Updating `WORKER_SECRET`
is read by the worker without a restart; the API restarts after config saves.
Worker changes that affect its initialized dependencies cause a worker restart.
Hosts with ephemeral filesystems (including Render) should provide secrets as
environment variables so they survive restarts.

## Termux install

In Termux, run:

```sh
curl -fsSL https://raw.githubusercontent.com/ishan-codes-code/backend-sonic/split-worker/scripts/install-termux.sh | bash
```

`BACKEND_BRANCH` defaults to `split-worker` on this branch, and every curl
URL the installer prints is built from it. The installer first asks which
services this device should run (`1` API only, `2` worker only, `3` both;
re-asks on invalid input, reading from `/dev/tty`). Skip the prompt with
`SERVICES=api|worker|both` or `--services=...`; any other value is rejected,
and with no terminal and no saved choice the installer fails telling you to
set `SERVICES=...` and rerun. The choice is saved in `data/services` next
to `data/config.json` — only after the chosen services started and their
health checks passed, so a failed or interrupted install leaves a previously
saved choice unchanged — and reruns, `--reconfigure`, and updates keep it;
rerun with `--services=...` or `SERVICES=...` to change it. The generated
Termux:Boot script relies on the same saved file (`scripts/run.sh` reads it
when no argument or `SERVICES` is given).

The installer installs dependencies (yt-dlp only when the worker runs;
skipped for API-only), builds, prompts for `DATABASE_URL` for every choice
(both processes need it; no other secrets are prompted — API keys come from
the app setup wizard and `WORKER_SECRET` matching is printed as a next-step
message), then supervises only the chosen services via
`scripts/run.sh api|worker|both`. `run.sh stop` and its supervisor-PID check
work with one service running exactly as with two. The worker uses its
in-memory queue and waits for database connectivity; no separate queue
service is required. Final output names the services started and only
their log paths, and checks the matching health endpoint (`:3000` API;
worker on its effective `WORKER_PORT` — resolved from the environment,
then `.env`, then `data/config.json`, default `3001` — requiring the
worker's `state` health field so an API answering on that port cannot pass
as the worker; a worker reporting `waiting-for-config` warns instead of
failing). For API/both choices use the printed LAN URL and one-time setup
token in the mobile app. If setup is incomplete and no token is printed,
rerun the installer with `--reconfigure` to generate a new token (it also
re-prompts for the database URL, and keeps the saved services choice).
Install the Termux:Boot Android app and rerun the installer to configure
startup after device reboot. Termux may require disabling battery
optimization for reliable background operation.

## Health endpoint

`GET /health` is public and excluded from throttling. It always responds with
HTTP 200 and reports the application/version contract, whether setup is
required (any mode-required key missing or blank, or an invalid
`STORAGE_MODE`), a database probe state (`ok`, `down`, or `unconfigured`,
reported separately from setup completeness), the effective storage backend
(`local`, `r2` when all R2 credentials are present, else `none`), and
`storageModes: ["local", "r2"]`, the modes this backend supports. The app
detects local-storage support through `features.storageModes` and must reject
backends where the field is missing (older backends predate local mode) when
the user selects local storage. The database probe runs `select 1` with a
six-second timeout. The response contains no secrets, URLs, or keys.
