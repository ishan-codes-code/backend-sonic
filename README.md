# Sonic Music backend (self-hosted, split API + worker)

Self-hosted backend for the Sonic Music app. On this branch the HTTP API and
the download worker run as **two separate processes**, and you choose where
each one runs.

> **Best effort branch.** `split-worker` keeps the older two-process
> arrangement. It is not kept in step with `main`, so it may
> miss features and fixes from the single-service version. For the supported
> single-service setup, use the
> [`main` branch](https://github.com/ishan-codes-code/backend-sonic/tree/main)
> instead.

## Contents

- [1. What this branch is](#1-what-this-branch-is)
- [2. Requirements](#2-requirements)
- [3. Architecture](#3-architecture)
- [4. Quick start: Termux (Android)](#4-quick-start-termux-android)
- [5. Quick start: PC or server](#5-quick-start-pc-or-server)
- [6. First-time setup in the app](#6-first-time-setup-in-the-app)
- [7. Configuration](#7-configuration)
- [8. Storage](#8-storage)
- [9. Example setups](#9-example-setups)
- [10. Exposing the worker outside your network](#10-exposing-the-worker-outside-your-network)
- [11. YouTube blocking downloads](#11-youtube-blocking-downloads)
- [12. Updating, backups, and troubleshooting](#12-updating-backups-and-troubleshooting)
- [13. Development](#13-development)
- [14. Security notes](#14-security-notes)

## 1. What this branch is

This is the backend for the [Sonic Music app](https://github.com/ishan-codes-code/sonic-jam).
You run it yourself, on a phone, PC, or small server, and point the app at it.

It is **two services**:

- **API** — accounts, playlists, listening history, search, and playback
  decisions. This is the only part the app talks to. Listens on `PORT`
  (default `3000`).
- **Worker** — downloads audio with yt-dlp, converts it with FFmpeg, stores
  the file, and writes the song row to the database. Listens on
  `WORKER_PORT` (default `3001`).

The split lets downloads run on a different machine than the API — for
example the API on a small cloud host and the worker on a home PC or an
Android phone running Termux, where outbound downloads from a home network
also dodge some of YouTube's datacenter-IP blocking (see section 11).

Both services need the **same database** (`DATABASE_URL`) and the **same
shared secret** (`WORKER_SECRET`). Section 3 explains how they talk;
section 7 lists exactly which variables each side needs.

## 2. Requirements

You need these before you start:

- **A Neon Postgres URL.** Sign up at [console.neon.tech](https://console.neon.tech),
  create a project (the free tier is fine), and copy the connection string
  from the project's Connect dialog. It starts with `postgresql://`. Both
  services use the same database.
- **A YouTube Data API key.** In the
  [Google Cloud Console](https://console.cloud.google.com/apis/credentials),
  create or select a project, enable **YouTube Data API v3**, then create a
  key under **Credentials > Create credentials > API key**. You can enter it
  in the app's setup wizard (section 6), or set `YOUTUBE_API_KEY` on the API
  side instead.
- **The Sonic Music app**, from [github.com/ishan-codes-code/sonic-jam](https://github.com/ishan-codes-code/sonic-jam).
- **Network reachability between the two machines** (section 3). The API
  must be able to reach the worker, and the worker must be able to reach the
  API's callback address. On one machine both are `localhost` and nothing
  extra is needed.

The Termux and Docker paths below install everything else (Node.js, FFmpeg,
Python, yt-dlp). The plain npm path needs Node.js 22.19 or newer plus FFmpeg,
Python 3, and yt-dlp on `PATH` for the worker host.

## 3. Architecture

```
                            ┌──────────────────────────── API host ───────────────────────────┐
  Sonic Music app           │  API process (:3000)                                            │
  ───────────────►  HTTP    │    accounts · playlists · history · search · playback decisions │
                    (user)  │    generates JWT + WORKER_SECRET into data/config.json if unset │
                            └───────▲───────────────────────────────────┬─────────────────────┘
                                    │                                   │
                       callback POST│  POST /song/worker-callback       │ POST /process
                                    │  header x-worker-secret           │ GET  /status/:id
                                    │                                   │ header x-worker-secret
                            ┌───────┴───────────────────────────────────▼─────────────────────┐
                            │  Worker host                                                     │
                            │  Worker process (:3001)                                          │
                            │    yt-dlp download → FFmpeg convert → store file                 │
                            │    updates the songs row in the database                         │
                            └──────────────────────────────────────────────────────────────────┘
```

How they talk:

- **App → API.** Normal phone-to-server HTTP against the API's `PORT`
  (default `3000`). Enter the API's URL in the app — never the worker's.
- **API → worker.** When a song needs downloading, the API sends
  `POST {WORKER_URL}/process` with the job payload and the
  `x-worker-secret` header, and later polls `GET {WORKER_URL}/status/:id`
  the same way. `WORKER_URL` defaults to `http://localhost:3001`.
- **Worker → API (callback).** The API puts a callback URL in every job
  payload (`webhookUrl`), and the worker POSTs the outcome to it —
  `completed`, or `failed` with a safe error message — again with the
  `x-worker-secret` header. The callback address comes from the API-side
  `API_CALLBACK_URL` environment variable and defaults to
  `http://localhost:3000/song/worker-callback`, which only works when both
  services share a machine. **On separate machines you must set
  `API_CALLBACK_URL` to an address the worker can reach** (section 9).
- **Both → database and storage.** Both processes connect to the same
  `DATABASE_URL`. The worker stores downloaded files (Cloudflare R2, or
  `~/songs` on its own host in local mode) and updates the `songs` row; the
  API reads rows but never downloads.

Reachability, in short:

| From | To | Why |
| --- | --- | --- |
| App | API (`PORT`, default 3000) | All user traffic |
| API | Worker (`WORKER_URL`, default `:3001`) | Dispatch + status polls |
| Worker | API callback (`API_CALLBACK_URL`) | Job completion/failure |
| API + worker | Neon database (`DATABASE_URL`) | Shared state |
| Worker (and API in local mode) | Storage (R2 or `~/songs`) | Song files |

Playback: in `r2` mode the API hands the app a stream URL under
`WORKER_STREAM_URL` (an external Cloudflare stream worker, section 8). In
`local` mode the API serves `GET /stream/<youtubeId>` itself from `~/songs`
on the **API host** — so local mode across two machines does not work (the
worker writes files on its own host); use local mode only when both services
run on the same machine, and `r2` mode for split machines.

Health checks: `GET /health` on the API (`:3000`) reports setup/db state.
`GET /health` on the worker (`:3001`) always answers and reports `state`:
`ok` when it has `DATABASE_URL`, `WORKER_SECRET`, and database connectivity,
otherwise `waiting-for-config` (it keeps serving health instead of exiting).

## 4. Quick start: Termux (Android)

In Termux, run:

```sh
curl -fsSL https://raw.githubusercontent.com/ishan-codes-code/backend-sonic/split-worker/scripts/install-termux.sh | bash
```

The installer clones the `split-worker` branch into `~/backend-sonic`
(its default; set `BACKEND_BRANCH` only to use a different branch).

First it asks which services this device should run:

```
Which services should this device run?
  1) API only
  2) Worker only
  3) Both API and worker
```

Enter `1`, `2`, or `3` (the words `api`, `worker`, `both` work too); an
invalid answer is re-asked. Skip the prompt with `SERVICES=api`,
`SERVICES=worker`, or `SERVICES=both`, or with a flag:

```sh
curl -fsSL https://raw.githubusercontent.com/ishan-codes-code/backend-sonic/split-worker/scripts/install-termux.sh | bash -s -- --services=api
curl -fsSL https://raw.githubusercontent.com/ishan-codes-code/backend-sonic/split-worker/scripts/install-termux.sh | SERVICES=worker bash
```

Any other value is rejected. If there is no terminal to prompt on and no
saved choice, the installer stops and tells you to set `SERVICES=...` and
rerun. Your choice is saved in `~/backend-sonic/data/services`, so reruns,
updates, and `--reconfigure` keep it without asking again. To change it,
rerun the installer with `--services=...` or `SERVICES=...`.

What else it asks and does:

- It asks for your Neon database URL — both services need it, so this runs
  for every choice — unless `DATABASE_URL` is already set in the
  environment or saved in `data/config.json`. It checks the connection,
  creates the tables, and saves the URL. You get up to 5 attempts. (With
  `--reconfigure` it always asks again.) No other secrets are prompted:
  API-side keys are entered in the app's setup wizard (section 6), and
  `WORKER_SECRET` matching is covered by the next-step message below.
- It installs Termux packages (Git, Node.js, Python, FFmpeg, build tools,
  curl, iproute2, termux-api), installs yt-dlp with pip on worker devices
  (skipped for API-only), installs Node dependencies, rebuilds the native
  `bcrypt` module, and builds both services.
- It requests a wake lock with `termux-wake-lock` when available. The wake
  lock needs the Termux:API app; the installer tells you if it is missing.
- It starts only the chosen services under the supervisor
  (`scripts/run.sh api|worker|both`), checks the right health endpoint
  (`:3000` for the API, `:3001` for the worker), and prints which services
  started plus the log paths for those services only.
- If you picked one service only, it prints a next-step message: where the
  other half runs, and which values must match across both machines
  (`WORKER_URL`, the shared `WORKER_SECRET`, and `API_CALLBACK_URL`).
- If the Termux:Boot app is installed, it creates
  `~/.termux/boot/start-sonic.sh` so the chosen services start after a
  reboot (the boot script reads the saved choice). Otherwise it prints a
  reminder: install Termux:Boot and rerun the installer. Android battery
  optimization for Termux may also need to be disabled for reliable
  background running.

Start, stop, and logs:

```sh
# stop whatever this device runs (API, worker, or both)
~/backend-sonic/scripts/run.sh stop

# start again in the background (reads the saved choice in data/services)
nohup ~/backend-sonic/scripts/run.sh >> ~/backend-sonic/logs/supervisor.log 2>&1 &

# start an explicit choice instead (overrides the saved one for this run)
nohup ~/backend-sonic/scripts/run.sh worker >> ~/backend-sonic/logs/supervisor.log 2>&1 &

# follow the logs (the setup token, if printed, is in api.log)
tail -f ~/backend-sonic/logs/api.log
tail -f ~/backend-sonic/logs/worker.log
```

`run.sh` also accepts `SERVICES=api|worker|both`. The supervisor restarts a
service automatically if it exits, including after a setup save.

Rerunning the installer updates an existing install (see section 12) and
keeps your saved service choice unless you pass a new one. To issue a new
setup token when setup is incomplete and no token is in the API log, rerun
it with `--reconfigure` (API/both devices):

```sh
curl -fsSL https://raw.githubusercontent.com/ishan-codes-code/backend-sonic/split-worker/scripts/install-termux.sh | bash -s -- --reconfigure
```

## 5. Quick start: PC or server

Clone once per host (the API host and the worker host each get their own
checkout; `npm run build` compiles both services, and each host runs only
the entry point it needs):

```sh
git clone --branch split-worker https://github.com/ishan-codes-code/backend-sonic.git
cd backend-sonic
```

Create the database tables once, from either host, with the shared
`DATABASE_URL` set in `.env` (see below):

```sh
npm ci
npm run db:push
npm run build
```

On npm hosts with `NODE_ENV=production` (for example Render, for both the
API and the worker), the build command must be
`npm ci --include=dev && npm run build`, because TypeScript is a dev
dependency — a plain `npm ci` there omits it and the build fails.

### API host (npm)

Copy the API template and set at least `DATABASE_URL` and `WORKER_URL`
(keep `WORKER_SECRET` unset to let the API generate it on first boot, then
copy the same value to the worker — or set the same random value on both
sides yourself; never paste it anywhere public):

```sh
cp .env.api.example .env
# edit .env: DATABASE_URL, WORKER_URL, and (split machines) API_CALLBACK_URL
npm run start:prod
```

The API listens on `PORT` (default `3000`). Check it with
`curl http://localhost:3000/health`; the first-boot setup token is printed
in this terminal (section 6). A plain npm run has no supervisor: the API
exits on purpose after a setup save so the new configuration takes effect,
so start it again with `npm run start:prod` after a save. (On a PC you can
instead run `bash scripts/run.sh api` to get Termux-style supervision.)

### Worker host (npm)

The worker host needs FFmpeg, Python 3, and yt-dlp on `PATH` in addition to
Node.js 22.19+:

```sh
cp .env.worker.example .env
# edit .env: DATABASE_URL, plus WORKER_SECRET matching the API side
npm run start:worker:prod
```

The worker listens on `WORKER_PORT` (default `3001`). Check it with
`curl http://localhost:3001/health` — `state` should become `ok` once
`DATABASE_URL`, `WORKER_SECRET`, and database connectivity are in place;
until then it serves health as `waiting-for-config` and does not accept
jobs. `bash scripts/run.sh worker` works here too, for supervision.

### Worker host (Docker)

This branch ships a worker image (`Dockerfile.worker`, Node 22 with FFmpeg,
Python, and yt-dlp). There is no API Dockerfile on this branch — run the
API with npm as above.

```sh
docker build -f Dockerfile.worker -t sonic-worker .
docker run -d --name sonic-worker --restart unless-stopped \
  -p 3001:3001 --env-file .env.worker \
  sonic-worker
curl http://localhost:3001/health
docker logs -f sonic-worker
```

Notes:

- `.env.worker` is your worker env file (start from `.env.worker.example`).
  It must contain the shared `DATABASE_URL` and the `WORKER_SECRET` that
  matches the API side.
- The `-p 3001:3001` mapping assumes the default `WORKER_PORT`; change both
  sides together if you set a different one. `WORKER_PORT` inside the
  container is read from the env file.
- In `r2` mode the worker needs no local volume: files go to the bucket.
  In `local` mode (same-machine setups only, section 8) the worker writes
  `~/songs` on its own host — inside the container that is `/root/songs`,
  so add `-v sonic-songs:/root/songs` or downloaded songs are lost with
  the container.
- If the worker reads `data/config.json` instead of env vars, mount a
  volume at `/app/data` so the file survives container recreation.
- `--restart unless-stopped` matters: the worker exits on purpose when
  saved configuration it depends on changes, and Docker must bring it back.

### Both services on one PC

Run both npm commands above in two terminals (API from `.env.api.example`,
worker from `.env.worker.example`, same `DATABASE_URL` and same
`WORKER_SECRET`). With both on one machine the defaults already line up:
`WORKER_URL=http://localhost:3001` and the default callback
`http://localhost:3000/song/worker-callback` need no changes. Or use the
supervisor: `bash scripts/run.sh both`.

## 6. First-time setup in the app

1. Start the API (section 4 or 5) and the worker, then open the Sonic Music app.
2. Enter the **API's** server URL. On Termux the installer prints it
   (`http://<phone LAN IP>:3000`). On the same PC it is
   `http://localhost:3000`. For access from outside your network, use the
   tunnel URL from section 10. Never enter the worker's URL here.
3. The app checks the API. While setup is required, its wizard asks for the
   **setup token**. It is printed once, at the API's first boot: the Termux
   installer prints the last `SETUP TOKEN:` line from `api.log`, Docker/npm
   hosts print it in the API's logs/terminal. Treat it as an administrator
   credential and keep it private.
4. In the wizard, choose a storage mode and enter the required keys
   (section 8): for local mode that is your YouTube Data API key; the
   advanced `r2` mode also needs the R2 keys, the stream worker URL, and
   the playback secret. `DATABASE_URL` is not asked again when the Termux
   installer or your `.env` already provided it. A key set in the
   environment is locked and cannot be changed in the wizard. The API
   saves the values and restarts to apply them (under the Termux
   supervisor or Docker this is automatic; a plain npm run needs a manual
   restart).
5. Create your account in the app, entering the setup token when asked.
   That creates an approved admin account.
6. Later signups without the token create pending accounts. Nobody can log
   in until an admin approves them in the app; a pending login gets
   "Waiting for admin approval. Ask your server admin."

Note: setup only talks to the API. The worker picks up saved configuration
on its own (it restarts under its supervisor when saved keys other than
`WORKER_SECRET` change; a `WORKER_SECRET` change is picked up live). On a
worker-only Termux device there is no setup token and no wizard — the
worker's `DATABASE_URL` comes from the installer prompt and its remaining
values from its environment or `data/config.json` (section 7).

## 7. Configuration

Each process reads, in this precedence order:

1. Environment variables, including values loaded from a `.env` file in the
   working directory
2. `data/config.json` (or the file named by `CONFIG_PATH`, relative to the
   working directory) — same key names as the environment variables
3. Built-in defaults

On the API host, setup saves write `data/config.json` (mode `0600`). A key
set in the environment wins over the file, is reported as environment-locked
by `GET /setup/status`, and cannot be changed in the wizard. On a
worker-only host there is no setup wizard: provide the worker's values via
its environment/`.env` or by editing its own `data/config.json` directly
(same key names), then restart the worker. Note that shell `export`s only
last for the current shell session (and processes started from it); to
survive a reboot, save the settings in `~/backend-sonic/.env` or
`data/config.json` on the worker host.

**Auto-generated secrets (API only).** When unset, the API generates
`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `JWT_HISTORY_SECRET`, and
`WORKER_SECRET` on first boot and persists them into its
`data/config.json`. The worker never generates secrets — on a separate
worker host you must provide the same `WORKER_SECRET` value yourself
(copy it from the API's `data/config.json`, or set the same random value in
both environments). Never print or paste this secret anywhere public
(section 14). On hosts that wipe their disk, set the JWT secrets and
`WORKER_SECRET` as fixed environment values (for example
`openssl rand -hex 48`), or they are regenerated on every restart —
changing a JWT secret logs everyone out, and changing `WORKER_SECRET`
breaks API↔worker calls until both sides match again.

### API-side variables

| Key | Purpose | Default / notes |
| --- | --- | --- |
| `PORT` | API listen port | `3000` |
| `DATABASE_URL` | Neon Postgres URL | Required (shared) |
| `WORKER_URL` | Worker base URL the API calls | `http://localhost:3001` |
| `WORKER_SECRET` | Shared secret, header `x-worker-secret` | Auto-generated if unset; must match worker |
| `API_CALLBACK_URL` | Callback URL sent to the worker | Env-only; default `http://localhost:3000/song/worker-callback` |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Login token signing | Auto-generated if unset |
| `JWT_HISTORY_SECRET` | History token signing | Auto-generated if unset |
| `JWT_ACCESS_EXPIRES_IN` / `JWT_REFRESH_EXPIRES_IN` | Token lifetimes | `15m` / `30d` |
| `JWT_PLAYBACK_SECRET` | Playback token signing | Required for `r2`; auto-generated for `local` |
| `YOUTUBE_API_KEY` | YouTube Data API v3 key | Required for setup; wizard or env |
| `WORKER_STREAM_URL` | Stream worker base URL (`r2` playback) | Required for `r2`; trailing slash stripped |
| `WORKER_STREAM_SECRET` | For your external stream worker | Optional; see `docs/CONFIG.md` |
| `API_CORS_ORIGIN` | Allowed browser origins, comma-separated | Optional |
| `SONIC_WEB_URL`, `SONIC_WEB_SYNC_DEBOUNCE_MS` | Playlist sharing to sonic-web | Optional; defaults apply |

`API_CALLBACK_URL` is read from the API process environment (export or
`.env`); it is not one of the `data/config.json` setup keys, and the wizard
cannot set it. For split machines it must be an address the **worker** can
reach, ending in `/song/worker-callback`.

### Worker-side variables

| Key | Purpose | Default / notes |
| --- | --- | --- |
| `WORKER_PORT` | Worker listen port | `3001` |
| `DATABASE_URL` | Same Neon database as the API | Required (shared) |
| `WORKER_SECRET` | Shared secret, header `x-worker-secret` | Required; must match API, never auto-generated |
| `WORKER_CORS_ORIGIN` | Allowed browser origins, comma-separated | Optional; unset disables CORS |
| `YTDLP_COOKIES_PATH` | Cookies file for yt-dlp | Optional, section 11 |
| `YTDLP_PROXY` | Proxy passed to yt-dlp | Optional, section 11 |

### Shared variables (both sides)

| Key | Purpose | Default / notes |
| --- | --- | --- |
| `STORAGE_MODE` | `local` or `r2` | Unset/blank means `r2`; set `local` explicitly |
| `R2_ACCOUNT_ID` | Cloudflare R2 account | Required for `r2` (`CLOUDFLARE_ACCOUNT_ID` works as fallback) |
| `R2_ACCESS_KEY`, `R2_SECRET_KEY`, `R2_BUCKET` | R2 storage credentials | Required for `r2` |

Setup is complete only when every mode-required key is set and non-blank:
`r2` needs `DATABASE_URL`, the R2 keys, `WORKER_STREAM_URL`,
`JWT_PLAYBACK_SECRET`, and `YOUTUBE_API_KEY`; `local` needs only
`DATABASE_URL` and `YOUTUBE_API_KEY`. See
[docs/CONFIG.md](docs/CONFIG.md) for the full behavior. The API restarts
after each configuration save; the worker restarts under its supervisor
when saved keys other than `WORKER_SECRET` change.

Templates: `.env.api.example` (API), `.env.worker.example` (worker), and
`.env.example` (both sections combined). Copy a template to `.env`, replace
every `REPLACE_WITH_...` placeholder, and keep optional keys commented out
when unused — a blank active value still counts as set for some keys.

## 8. Storage

### Local (same machine only)

In local mode the worker stores downloaded audio in `~/songs` on the
**worker's host** (each file is `~/songs/<youtubeId>.m4a`), and the API
serves it from `~/songs` on the **API host** at `GET /stream/<youtubeId>`.
That only lines up when both processes share one host and one `~/songs`
folder — e.g. Termux with choice `3) Both`, or both npm services on one PC.
It needs only `DATABASE_URL`, `YOUTUBE_API_KEY`, and `STORAGE_MODE=local`
set explicitly, because an unset `STORAGE_MODE` is treated as `r2`.

If a song's file is missing, the next play downloads it again. The `~/songs`
folder must be a real directory; a symlink in its place is rejected.

### R2 (use this for split machines)

In `r2` mode the worker uploads each file to a Cloudflare R2 bucket
(`R2_ACCOUNT_ID`, `R2_ACCESS_KEY`, `R2_SECRET_KEY`, `R2_BUCKET` — the same
values on both sides), and the API hands the app stream URLs under
`WORKER_STREAM_URL`. Those URLs are served by an external Cloudflare
stream worker that you set up separately; **that stream-worker code is not
in this repository**, and nothing here installs or configures it. Playback
tokens are signed with `JWT_PLAYBACK_SECRET`, which must match what your
stream worker expects.

Switching `STORAGE_MODE` does not move any files. Content that is missing
under local mode is downloaded again on demand. If `STORAGE_MODE` is set in
the environment or `.env`, it is locked, so the app's storage switch cannot
change it; to switch from the app, leave it unset and choose in the wizard.

## 9. Example setups

### A. API on a cloud host, worker on Termux or a PC

Use `r2` mode (local mode cannot cross machines, section 8).

- **API host** (npm, section 5; or Termux choice `1`): set in its
  environment/`.env` — `PORT`, `DATABASE_URL`, `STORAGE_MODE=r2`, the R2
  keys, `WORKER_STREAM_URL`, `JWT_PLAYBACK_SECRET`, `WORKER_URL` pointing
  at the worker's reachable address (for example
  `https://<worker-hostname>` via section 10, or `http://<worker-ip>:3001`
  on a trusted network), `WORKER_SECRET` (one random value, same on both
  sides), and `API_CALLBACK_URL=https://<api-hostname>/song/worker-callback`
  (or `http://<api-ip>:3000/song/worker-callback`). `YOUTUBE_API_KEY` can
  come from the setup wizard instead. On hosts that wipe their disk, also
  fix `JWT_ACCESS_SECRET`/`JWT_REFRESH_SECRET`/`JWT_HISTORY_SECRET` in the
  environment (section 7).
- **Worker host** (Termux choice `2`, npm, or Docker): same `DATABASE_URL`,
  same `WORKER_SECRET`, `STORAGE_MODE=r2` with the same R2 keys — via its
  environment/`.env`, or in its `data/config.json`. On Termux, shell
  `export`s last only for the current shell session (and processes started
  from it) — they do not survive a reboot or reach the boot-started
  supervisor. For reboot startup, save the settings in
  `~/backend-sonic/.env` or `~/backend-sonic/data/config.json` instead.
  The worker must be able to reach
  `API_CALLBACK_URL`; the API must be able to reach `WORKER_URL`. Check
  `http://<worker>:3001/health` shows `state: "ok"` before playing anything.

### B. Both on one machine

Termux choice `3`, or both npm services on one PC (section 5). The defaults
line up with no URL changes: `WORKER_URL=http://localhost:3001` and the
default callback `http://localhost:3000/song/worker-callback`. Either
storage mode works; `local` is the simple choice (section 8). The Termux
installer prints the LAN URL to enter in the app.

## 10. Exposing the worker outside your network

Cloudflare Tunnel is mentioned here as a **networking-only** way to make a
service reachable: it forwards traffic, it does not change what either
process does. Install `cloudflared` (see Cloudflare's
[downloads page](https://developers.cloudflare.com/tunnel/downloads/)) and
run it on the host that serves the port you want to expose. This works the
same for the worker (`:3001`) and for the API (`:3000`, e.g. so a worker
behind NAT can reach `API_CALLBACK_URL`).

Quick tunnel, for a test (no Cloudflare account needed) — on the **worker**
host:

```sh
cloudflared tunnel --url http://localhost:3001
```

This prints a temporary `https://<random>.trycloudflare.com` URL. Set that
as `WORKER_URL` on the API side. It stops working when you stop the command,
and the address changes on every run. Anyone who has the URL can reach the
worker's HTTP surface, so treat quick tunnels as temporary. A public tunnel
exposes the worker's `/health` endpoint without authentication; job
operations (`POST /process`, `GET /status/:id`) still require the shared
secret (`WORKER_SECRET`).

Named tunnel, for regular use (needs a domain on Cloudflare):

1. In the Cloudflare dashboard go to **Networking > Tunnels** and create a
   tunnel. Run the install command it shows on the worker host.
2. Add a published application route: your hostname, with the service URL
   set to `http://localhost:3001`.
3. Set `WORKER_URL=https://<your-hostname>` on the API side.

Step by step, this is Cloudflare's
[Create a tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)
guide.

Note the distinction: the **stream worker** behind `WORKER_STREAM_URL`
(plays already-downloaded songs in `r2` mode) is a separate Cloudflare
Worker that you deploy and configure yourself — its code is not in this
repository, and a tunnel does not replace it. Tunnels here only expose the
download worker's `:3001` (and symmetrically the API's `:3000`).

## 11. YouTube blocking downloads

YouTube sometimes refuses downloads from automated tools. In the app the
download fails with "YouTube blocked this download. Please try again
later." The **worker** log shows the underlying yt-dlp error, usually a
"Sign in to confirm you're not a bot" check or an HTTP 429 (too many
requests) response. Requests from cloud and datacenter IP addresses are
blocked more often than requests from a home network — one reason to run
the worker at home (sections 4 and 9) while the API sits on a cloud host.

Two optional settings (on the **worker** host) help:

- **Cookies.** Export a Netscape-format `cookies.txt` for youtube.com from
  your browser (for example with a "Get cookies.txt LOCALLY" style export
  extension) and save it on the worker host. Then point the worker at it:

  ```sh
  YTDLP_COOKIES_PATH=/path/to/cookies.txt
  ```

  Set it in the worker's environment, `.env`, or `data/config.json`. When
  unset, a `cookies.txt` file in the worker's working directory is used if
  present. Keep the file private. The worker copies it (mode `0600`) into
  each download's temp folder because secret files may be read-only and
  yt-dlp writes cookies back; the copy is removed with the folder. If a
  configured file is missing or unreadable, the worker logs a warning
  (never the contents) and downloads continue without cookies. At startup
  the worker log reports whether cookies and proxy are configured
  (`yt-dlp auth: cookies ..., proxy ...`), without values.
- **Proxy.** Set `YTDLP_PROXY` to a proxy URL (for example
  `http://user:pass@host:port`) to route yt-dlp through it. Percent-encode
  special characters in the proxy password (for example `@`, `:`, `/`,
  `?`, `#` as `%40`, `%3A`, `%2F`, `%3F`, `%23`). Credentials in the proxy
  URL are redacted from all worker logs and errors.

Unset variables behave exactly as before.

## 12. Updating, backups, and troubleshooting

### Updating

- **Termux:** rerun the installer command from section 4. It stops the
  running services, fetches and fast-forwards the checkout, reinstalls
  dependencies, rebuilds, and restarts the same services (your choice in
  `data/services` is kept unless you pass `--services=...`).
- **API/worker npm hosts:** on each host, `git pull`, `npm ci`,
  `npm run db:push` (for schema changes), `npm run build`, then restart
  that service (`npm run start:prod` or `npm run start:worker:prod`).
- **Worker Docker:** pull the new code, rebuild, and recreate the container
  with the same env file and volumes:

  ```sh
  git pull
  docker build -f Dockerfile.worker -t sonic-worker .
  docker rm -f sonic-worker
  # then rerun the docker run command from section 5
  ```

### Backups

Back up, per host:

- **API host:** `data/` next to the service (holds `config.json` with the
  generated JWT/`WORKER_SECRET` values and `setup-token.sha256`). Losing it
  on a disk-wiping host means new secrets and a new setup token at next
  boot (section 7) — set the secrets as environment values there instead.
- **Worker host:** `~/songs` in local mode (or your R2 bucket's contents in
  `r2` mode), your worker `data/config.json` if you use one, and your
  `cookies.txt` if you use one (section 11).

Accounts, playlists, and history live in the Neon database itself; keep the
`DATABASE_URL` somewhere safe so you can reconnect a restored service.

### Troubleshooting

Check both health endpoints and both logs first:
`GET http://<api>:3000/health` and `GET http://<worker>:3001/health`.

- **Callback failures / jobs stuck "active" (callback 404,
  `API_CALLBACK_URL` unset).** Downloads finish on the worker but the app
  waits, then the job expires. The worker log shows
  `Failed to send success webhook to ...` (or the failure variant). On
  split machines the default API callback
  (`http://localhost:3000/song/worker-callback`) points at the worker's own
  machine — set `API_CALLBACK_URL` on the **API** to an address the worker
  can reach, ending in `/song/worker-callback`; a wrong path answers `404`
  from the API. Restart the API after changing it (it is read at job
  dispatch time from the API environment).
- **Wrong shared secret.** API→worker calls and worker→API callbacks fail
  with `401`. The API log shows worker request failures; the worker log
  shows rejected calls. Make `WORKER_SECRET` identical on both sides (API
  generates it into its `data/config.json` when unset — a separate worker
  host must be given that same value; a worker host with no
  `WORKER_SECRET` at all stays `waiting-for-config` instead). Restart both
  services after fixing. Never paste the secret into issues, chats, or
  logs while debugging.
- **Worker unreachable.** New downloads fail immediately (the API logs
  `Failed to send worker request ...`). Check `WORKER_URL` on the API
  (scheme, host, port), that the worker is running, and that the API host
  can actually reach it (firewall, tunnel, or LAN routing). The worker's
  own `/health` answering locally but not from the API host points at the
  network path, not the worker.
- **Worker stuck in `waiting-for-config`.** Its `/health` `state` says so:
  it needs `DATABASE_URL`, `WORKER_SECRET`, and a reachable database
  (`db` field says `unconfigured` without a URL, `down` when it cannot
  connect). Fix the worker host's environment/`data/config.json` and
  restart the worker.
- **Setup token missing or rejected (API host only).** The token is printed
  once, on the API's first boot, as a `SETUP TOKEN:` line in the API logs.
  On Termux (API/both), rerun the installer with `--reconfigure` to print a
  new one. Elsewhere, stop the API, remove `data/setup-token.sha256` in its
  `data/` folder, and start it again.
- **Database errors.** The API `/health` reports `db` as `ok`, `down`, or
  `unconfigured`. `unconfigured` means no `DATABASE_URL` on that side, so
  the API only runs setup endpoints (and a worker would wait). `down` means
  it cannot connect: check the URL (including password and host), and make
  sure the tables exist (`npm run db:push`, section 5) — run it once for
  the shared database, not once per process.
- **"YouTube blocked this download..."** See section 11: refresh the
  cookies file on the worker host, try a proxy, or wait and retry.
- **"This video doesn't match the song."** The downloaded audio's length
  did not match the song, so the download was rejected as the wrong audio.
  Play the song again to retry; if the same wrong video keeps being picked,
  correct the song's video link in the app.
- **Downloads time out.** One download has 180 seconds from when it starts
  on the worker. Retry; on slow connections or small instances, expect
  occasional timeouts.

## 13. Development

Requirements are the same Node.js version as section 5 (22.19 or newer).
Useful scripts:

```sh
npm ci                  # install dependencies
npm run build           # compile both services to dist/
npm run start:prod      # run the API (built)
npm run start:worker:prod  # run the worker (built)
npm run start:dev       # run the API in watch mode
npm run db:generate     # generate a Drizzle migration
npm run db:push         # apply the Drizzle schema to DATABASE_URL
npm test                # unit tests (Jest, specs next to the sources)
npm run test:e2e        # end-to-end tests (test/)
npm run test:cov        # unit tests with coverage
npm run lint            # ESLint with autofix
```

Code layout:

- `src/apps/api/` — API entry point, health, setup, and admin controllers.
- `src/apps/worker/` — worker entry point, health, and the HTTP job surface
  (`POST /process`, `GET /status/:id`) plus the download processor.
- `src/modules/` — features: auth, songs/jobs (API-side dispatch, callback
  handling, playback), playlists, search, recommendations, home, listening.
- `src/infrastructure/` — runtime config, database (Drizzle schema in
  `database/schema.ts`), and storage helpers.
- `src/scripts/` — the database setup helper used by the Termux installer.
  `drizzle/` holds the SQL migrations. `scripts/` holds the Termux
  installer and the `run.sh` supervisor.

## 14. Security notes

- **Never log or paste secrets:** `WORKER_SECRET`, the JWT secrets,
  `DATABASE_URL`, `cookies.txt`, proxy credentials, or the setup token.
  Logs deliberately avoid printing them; keep it that way in anything you
  share while debugging. The setup token is an administrator credential —
  anyone holding it can create admin accounts.
- Config files the API writes (`data/config.json`, the setup-token hash)
  are mode `0600`; keep backups of `data/` private for the same reason.
- The worker's `/process` and `/status` endpoints require the
  `x-worker-secret` header, and the API's callback endpoint checks the same
  secret — but both `/health` endpoints are public, and a tunnel or port
  forward exposes the whole worker HTTP surface. Use a long random
  `WORKER_SECRET` (for example `openssl rand -hex 48`), and prefer tunnels
  or trusted networks over raw public ports.
- Keep `cookies.txt` and proxy credentials on the worker host only, with
  restrictive file permissions.

This backend is for personal use, run by you, for your own app instance.
Only download content you have the rights to download. Respect the rights
of the creators and rights holders of anything you store or play through
this service.

License: MIT — see [LICENSE](LICENSE).
