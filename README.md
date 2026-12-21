# Sonic backend (self-hosted)

Self-hosted backend for the Sonic Jam app. One service runs the API and song downloads.

## Contents

- [1. What this is](#1-what-this-is)
- [2. Requirements](#2-requirements)
- [3. Quick start: Termux (Android)](#3-quick-start-termux-android)
- [4. Quick start: PC or server](#4-quick-start-pc-or-server)
- [5. First-time setup in the app](#5-first-time-setup-in-the-app)
- [6. Configuration](#6-configuration)
- [7. Storage](#7-storage)
- [8. Using it outside your network](#8-using-it-outside-your-network)
- [9. YouTube blocking downloads](#9-youtube-blocking-downloads)
- [10. Hosting on a cloud service](#10-hosting-on-a-cloud-service)
- [11. Updating, backups, and troubleshooting](#11-updating-backups-and-troubleshooting)
- [12. Separate API and worker (split-worker branch)](#12-separate-api-and-worker-split-worker-branch)
- [13. Development](#13-development)
- [14. Notes](#14-notes)

## 1. What this is

This is the backend for the [Sonic Jam app](https://github.com/ishan-codes-code/sonic-jam).
You run it yourself, on a phone, PC, or small server, and point the app at it.

It is one service. The HTTP API and the download queue run in the same
process. When you play a song that is not stored yet, the service downloads
the audio with yt-dlp, converts it with FFmpeg, and stores the file. Accounts,
playlists, and listening history are stored in a Neon Postgres database.

There is no separate worker process to install or keep running.

**Note:** This setup runs the API and downloads as one service. To run
them separately, see
[section 12](#12-separate-api-and-worker-split-worker-branch).

## 2. Requirements

You need three things before you start:

- **A Neon Postgres URL.** Sign up at [console.neon.tech](https://console.neon.tech),
  create a project (the free tier is fine), and copy the connection string
  from the project's Connect dialog. It starts with `postgresql://`.
- **A YouTube Data API key.** In the
  [Google Cloud Console](https://console.cloud.google.com/apis/credentials),
  create or select a project, enable **YouTube Data API v3** in the API
  Library, then create a key under **Credentials > Create credentials >
  API key**. You can enter the key in the app's setup wizard (section 5),
  or set `YOUTUBE_API_KEY` in `.env` instead.
- **The Sonic Jam app**, from [github.com/ishan-codes-code/sonic-jam](https://github.com/ishan-codes-code/sonic-jam).

The Termux and Docker paths below install everything else (Node.js, FFmpeg,
Python, yt-dlp). The plain npm path needs them installed beforehand.

## 3. Quick start: Termux (Android)

In Termux, run:

```sh
curl -fsSL https://raw.githubusercontent.com/ishan-codes-code/backend-sonic/main/scripts/install-termux.sh | bash
```

The installer clones the `main` branch into `~/backend-sonic`
(its default; set `BACKEND_BRANCH` only to use a different branch).

What it asks and does:

- It asks you to paste your Neon database URL. It checks the connection,
  creates the tables, and saves the URL. You get up to 5 attempts. If
  `DATABASE_URL` is already set in the environment or saved in
  `data/config.json`, it skips the prompt. Note that an environment-only
  value is not saved to disk, so pasting it is the reliable option.
- It installs Termux packages (Git, Node.js, Python, FFmpeg, build tools,
  curl, iproute2, termux-api), installs yt-dlp with pip, installs Node
  dependencies, rebuilds the native `bcrypt` module, and builds the service.
- It requests a wake lock with `termux-wake-lock` when available. The wake
  lock needs the Termux:API app; the installer tells you if it is missing.
- It starts the service under its supervisor (`scripts/run.sh`), checks
  `http://127.0.0.1:3000/health`, and prints the phone's LAN URL and the
  setup token line from the log. Enter that URL in the app (see section 5).
- If the Termux:Boot app is installed, it creates
  `~/.termux/boot/start-sonic.sh` so the service starts after a reboot.
  Otherwise it prints a reminder: install Termux:Boot and rerun the
  installer. Android battery optimization for Termux may also need to be
  disabled for reliable background running.

Start, stop, and logs:

```sh
# stop the service
~/backend-sonic/scripts/run.sh stop

# start it again in the background
nohup ~/backend-sonic/scripts/run.sh >> ~/backend-sonic/logs/supervisor.log 2>&1 &

# follow the API log (the setup token, if printed, is in here)
tail -f ~/backend-sonic/logs/api.log
```

The supervisor restarts the API automatically if it exits, including after
a setup save. Logs are in `~/backend-sonic/logs/` (`api.log`,
`supervisor.log`, and `supervisor.pid`).

Rerunning the installer updates an existing install (see section 11). To
issue a new setup token when setup is incomplete and no token is in the
log, rerun it with `--reconfigure`:

```sh
curl -fsSL https://raw.githubusercontent.com/ishan-codes-code/backend-sonic/main/scripts/install-termux.sh | bash -s -- --reconfigure
```

## 4. Quick start: PC or server

### Docker

```sh
git clone https://github.com/ishan-codes-code/backend-sonic.git
cd backend-sonic
cp .env.example .env
```

Edit `.env` and set `DATABASE_URL` and `STORAGE_MODE=local` (see sections
6 and 7). The copied `.env.example` ships with only those two keys active;
every other key is commented out. `YOUTUBE_API_KEY` can be entered in the
app's setup wizard, or set in `.env` instead (uncomment its line).
Remove or comment out any key you do not use: a blank active value still
counts as set for some keys and can block setup. Leave the JWT secrets
unset so the service generates them on first boot, or set each one to a
long random value, for example with `openssl rand -hex 48`. Then build
and run:

```sh
docker build -t sonic-backend .

# create the database tables
docker run --rm --env-file .env sonic-backend npm run db:push

docker run -d --name sonic-backend --restart unless-stopped \
  -p 3000:3000 --env-file .env \
  -v sonic-data:/app/data \
  -v sonic-songs:/root/songs \
  sonic-backend

curl http://localhost:3000/health
docker logs -f sonic-backend
```

Notes:

- The container listens on `PORT` (default `3000`). The `-p 3000:3000`
  mapping above assumes that default; change both sides together if you
  set a different `PORT`.
- `/app/data` holds `config.json` and the setup token hash. Keep it on a
  volume, as shown, or your configuration is lost with the container.
- `/root/songs` is the local-mode songs folder inside the container (the
  home directory's `songs` folder). Mount it as shown when
  `STORAGE_MODE=local`, or downloaded songs are lost with the container.
- `--restart unless-stopped` matters: the service exits on purpose after a
  setup save to apply the new configuration, and Docker must bring it back.
- `GET /health` always answers HTTP 200. Until setup is complete it reports
  `"setupRequired": true`. The setup token from the first boot is printed
  once in `docker logs`.

The image is based on Node 22 and installs FFmpeg, Python, and yt-dlp, so
nothing else is needed on the host besides Docker.

### Plain npm

You need Node.js 22.19 or newer (the bundled `undici` 8 requires it), plus
FFmpeg, Python 3, and yt-dlp available on `PATH`.

```sh
git clone https://github.com/ishan-codes-code/backend-sonic.git
cd backend-sonic
cp .env.example .env
npm ci
npm run db:push
npm run build
npm run start:prod
```

The service listens on `PORT` (default `3000`). Check it with
`curl http://localhost:3000/health`. Set values in `.env` (see section 6)
before `db:push` and `start:prod`, since both read it. To stop a plain npm
run, stop the process in its terminal (Ctrl-C).

The service exits on purpose after a setup or storage save so the new
configuration takes effect. A plain npm run has no supervisor to bring it
back, so start it again with `npm run start:prod` after a save. Automatic
restart needs a supervisor: the Termux supervisor (`scripts/run.sh`) and
Docker `--restart` provide it.

## 5. First-time setup in the app

1. Start the service (section 3 or 4) and open the Sonic Jam app.
2. Enter the server URL. On Termux the installer prints it
   (`http://<phone LAN IP>:3000`). On the same PC it is
   `http://localhost:3000`. For access from outside your network, use the
   tunnel URL from section 8.
3. The app checks the server. While setup is required, its wizard asks for
   the **setup token**. Find it in the service logs: the Termux installer
   prints the last `SETUP TOKEN:` line, and it is also in
   `~/backend-sonic/logs/api.log`. With Docker it is in `docker logs`; with
   npm it is printed at startup. The token is printed once, at first boot.
   Treat it as an administrator credential and keep it private.
4. In the wizard, choose a storage mode and enter the required keys
   (section 7): for local mode that is your YouTube Data API key; the
   advanced `r2` mode also needs the R2 keys, the stream worker URL, and
   the playback secret. `DATABASE_URL` is not asked again when the Termux
   installer or your `.env` already provided it. The service saves the
   values and restarts to apply them.
5. Create your account in the app, entering the setup token when asked.
   That creates an approved admin account.
6. Later signups without the token create pending accounts. Nobody can log
   in until an admin approves them in the app; a pending login gets
   "Waiting for admin approval. Ask your server admin."

If you lose the setup token, see the troubleshooting steps in section 11.

## 6. Configuration

Configuration is read from `data/config.json` (or the file named by
`CONFIG_PATH`, relative to the working directory) and from the environment,
in this precedence order:

1. Environment variables set on the process
2. Values in a `.env` file in the working directory
3. `data/config.json`
4. Built-in defaults

For `data/config.json`, keys use the same names as the environment
variables. A key that is set in the environment (including via `.env`) is
locked: it wins over the file, `GET /setup/status` lists it under
`envLocked`, and the app's setup wizard cannot change it. The JWT access,
refresh, and history secrets are generated automatically when they are not
set anywhere.

| Key | Purpose | Notes |
| --- | --- | --- |
| `PORT` | Listen port | Default `3000` |
| `DATABASE_URL` | Neon Postgres connection URL | Required |
| `STORAGE_MODE` | `local` or `r2` | Unset means `r2`; set `local` explicitly for local files |
| `YOUTUBE_API_KEY` | YouTube Data API v3 key | Required; enter in the setup wizard or set in `.env` |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Login token signing | Auto-generated if unset |
| `JWT_PLAYBACK_SECRET` | Playback token signing | Required for `r2`; auto-generated for `local` if omitted |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY`, `R2_SECRET_KEY`, `R2_BUCKET` | Cloudflare R2 storage | Required for `r2` only |
| `WORKER_STREAM_URL` | Stream worker base URL | Required for `r2` only |
| `YTDLP_COOKIES_PATH` | Cookies file for yt-dlp | Optional, see section 9 |
| `YTDLP_PROXY` | Proxy passed to yt-dlp | Optional, see section 9 |
| `API_CORS_ORIGIN` | Allowed browser origins, comma-separated | Optional |
| `NODE_ENV` | `production` reduces log verbosity | Optional |

See [docs/CONFIG.md](docs/CONFIG.md) for every key and the full behavior,
including setup requirements per storage mode. The service restarts after
each configuration save. Changing a JWT secret invalidates existing
tokens and sessions.

## 7. Storage

### Local (the simple choice)

In local mode the service stores downloaded audio in `~/songs` on the
same host (each file is `~/songs/<youtubeId>.m4a`) and serves it itself.
This is the simple default for self-hosting. It needs only
`DATABASE_URL`, `YOUTUBE_API_KEY`, and `STORAGE_MODE=local` set
explicitly, because an unset `STORAGE_MODE` is treated as `r2`.

If a song's file is missing, the next play downloads it again. The
`~/songs` folder must be a real directory; a symlink in its place is
rejected.

### R2 (advanced)

In `r2` mode files are stored in a Cloudflare R2 bucket and playback goes
through a Cloudflare stream worker. This mode needs the R2 keys
(`R2_ACCOUNT_ID`, `R2_ACCESS_KEY`, `R2_SECRET_KEY`, `R2_BUCKET`) plus
`WORKER_STREAM_URL` and `JWT_PLAYBACK_SECRET`. The worker is set up
separately; this repository does not install or configure it.

Switching `STORAGE_MODE` does not move any files. Content that is missing
under local mode is downloaded again on demand.

If `STORAGE_MODE` is set in the environment or in `.env`, it is locked, so
the admin storage switch in the app cannot change it (the copied
`.env.example` sets `STORAGE_MODE=local`, which locks it). To switch from
the app, leave `STORAGE_MODE` unset and choose it in the setup wizard
(and, after setup, with the admin storage switch).

## 8. Using it outside your network

Without help, the app can only reach the service from your own network.
[Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) exposes the
service at a public HTTPS URL without opening router ports. Install
`cloudflared` (see Cloudflare's
[downloads page](https://developers.cloudflare.com/tunnel/downloads/)),
then pick one of these options.

Quick tunnel, for a test (no Cloudflare account needed):

```sh
cloudflared tunnel --url http://localhost:3000
```

This prints a temporary `https://<random>.trycloudflare.com` URL. Enter
that URL in the app. It stops working when you stop the command, and the
address changes on every run. Anyone who has the URL can reach the
service, so treat quick tunnels as temporary. Cloudflare documents the
limits (including 200 in-flight requests) in
[Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).

Named tunnel, for regular use (needs a domain on Cloudflare):

1. In the Cloudflare dashboard go to **Networking > Tunnels** and create
   a tunnel. Run the install command it shows on the host where the
   service runs.
2. Add a published application route: your hostname, with the service URL
   set to `http://localhost:3000`.
3. Enter the resulting HTTPS URL in the app.

Step by step, this is Cloudflare's
[Create a tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)
guide. In local storage mode, play URLs are built from the address the
phone used to reach the service, so playback through the tunnel uses the
tunnel's HTTPS address automatically.

## 9. YouTube blocking downloads

YouTube sometimes refuses downloads from automated tools. In the app the
download fails with "YouTube blocked this download. Please try again
later." The service log shows the underlying yt-dlp error, usually a
"Sign in to confirm you're not a bot" check or an HTTP 429 (too many
requests) response. Requests from cloud and datacenter IP addresses are
blocked more often than requests from a home network.

Two optional settings help:

- **Cookies.** Export a Netscape-format `cookies.txt` for youtube.com
  from your browser (for example with a "Get cookies.txt LOCALLY" style
  export extension) and save it on the host running the service. Then
  point the service at it:

  ```sh
  YTDLP_COOKIES_PATH=/path/to/cookies.txt
  ```

  Set it in the environment, `.env`, or `data/config.json`. When the
  variable is unset, a `cookies.txt` file in the service's working
  directory is used if present. Keep the file private. If a configured
  file is missing or unreadable, the service logs a warning and downloads
  continue without cookies. At startup the log reports whether cookies
  and proxy are configured (`yt-dlp auth: cookies ..., proxy ...`),
  without values.
- **Proxy.** Set `YTDLP_PROXY` to a proxy URL (for example
  `http://user:pass@host:port`) to route yt-dlp through it. Percent-encode
  special characters in the proxy password (for example `@`, `:`, `/`,
  `?`, `#` as `%40`, `%3A`, `%2F`, `%3F`, `%23`); unencoded ones may not be
  redacted from logs. Credentials in the proxy URL are redacted from all
  logs and errors.

## 10. Hosting on a cloud service

Many cloud hosts wipe the local disk on restart or redeploy. On such a
host, `data/config.json`, the setup token hash, and local-mode song files
do not survive. Set the keys your deployment needs as environment
variables in the host's settings (or pass an env file) so the service
comes back configured. The keys are:

```sh
PORT=3000
DATABASE_URL=postgresql://...
STORAGE_MODE=local
# Required on hosts that wipe their disk. Generate each with: openssl rand -hex 48
JWT_ACCESS_SECRET=REPLACE_WITH_openssl_rand_hex_48
JWT_REFRESH_SECRET=REPLACE_WITH_openssl_rand_hex_48
JWT_HISTORY_SECRET=REPLACE_WITH_openssl_rand_hex_48
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=30d
# JWT_PLAYBACK_SECRET=
#YOUTUBE_API_KEY=
WORKER_STREAM_SECRET=
WORKER_STREAM_URL=
SONIC_WEB_URL=
SONIC_WEB_SYNC_DEBOUNCE_MS=
API_CORS_ORIGIN=
CLOUDFLARE_ACCOUNT_ID=
R2_ACCOUNT_ID=
R2_ACCESS_KEY=
R2_SECRET_KEY=
R2_BUCKET=
YOUTUBE_API_KEY_DEV=
YOUTUBE_API_KEY_BACKUP=
YOUTUBE_API_KEY_PROD=
YTDLP_COOKIES_PATH=
YTDLP_PROXY=
USE_WS_DB=
NODE_ENV=production
```

Fill in the values your storage mode needs (section 6). Remove or
comment out every key you do not use: a blank active value still counts
as set for some keys (for example a blank `JWT_PLAYBACK_SECRET` in local
mode) and can block setup or override saved values. On a host that wipes
its disk, set `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, and
`JWT_HISTORY_SECRET` to fixed random values (generate each one with
`openssl rand -hex 48`); unset secrets are regenerated on every restart
and log everyone out. `YOUTUBE_API_KEY` can be entered in the app's
setup wizard, or set here instead (uncomment its line and fill it in);
leave it commented out if you use the wizard, since a blank active value
counts as set and blocks the wizard. Two consequences of a wiped disk to
plan for:

- The setup token lives in `data/`, so after a wipe the service prints a
  new one in the logs at boot. Grab the new token from the fresh log.
- Local-mode song files are gone after a wipe and will be downloaded
  again on demand. On hosts without a persistent disk, prefer `r2` mode,
  or attach persistent storage for `data/` and `~/songs`.

If the host uses a plain npm build (not Docker) and sets
`NODE_ENV=production` (as in the example above), the build command must be
`npm ci --include=dev && npm run build`. TypeScript is a dev dependency, so a
plain `npm ci` under `NODE_ENV=production` omits it and `npm run build` fails.

Downloads run inside the API process (yt-dlp and FFmpeg run as its child
processes). Instances with only 512 MB of memory have run out of memory
during downloads; give the service more memory than that.

## 11. Updating, backups, and troubleshooting

### Updating

- **Termux:** rerun the installer command from section 3. It stops the
  service, fetches and fast-forwards the checkout, reinstalls
  dependencies, rebuilds, and restarts the service.
- **Docker:** pull the new code, rebuild, and recreate the container with
  the same volumes and env file:

  ```sh
  git pull
  docker build -t sonic-backend .
  docker rm -f sonic-backend
  # then rerun the docker run command from section 4
  ```

- **Plain npm:** `git pull`, `npm ci`, `npm run db:push` (for schema
  changes), `npm run build`, then restart `npm run start:prod`.

### Backups

Back up these paths:

- `data/` next to the service (in Docker, the `/app/data` volume). It
  holds `config.json` with your secrets and `setup-token.sha256`.
- Your songs: `~/songs` on the host (in Docker, the `/root/songs`
  volume), or your R2 bucket's contents in `r2` mode.
- Your `cookies.txt`, if you use one (section 9).

Accounts, playlists, and history live in the Neon database itself; keep
the `DATABASE_URL` somewhere safe so you can reconnect a restored
service.

### Troubleshooting

Check `GET /health` and the service logs first. Common problems:

- **Setup token missing or rejected.** The token is printed once, on the
  first boot, as a `SETUP TOKEN:` line in the logs. On Termux, rerun the
  installer with `--reconfigure` to print a new one. On other hosts, stop
  the service, remove `data/setup-token.sha256`, and start it again; a
  new token is printed at boot.
- **Database errors.** `/health` reports `db` as `ok`, `down`, or
  `unconfigured`. `unconfigured` means no `DATABASE_URL` is set, so the
  service is only running setup endpoints. `down` means it cannot connect:
  check the URL (including password and host), and make sure the tables
  exist (`npm run db:push`, section 4). Saving a `DATABASE_URL` through
  setup validates it with `select 1` and runs migrations before saving.
- **"This video doesn't match the song."** The downloaded audio's length
  did not match the song, so the download was rejected as the wrong
  audio. Play the song again to retry the download. If the same wrong
  video keeps being picked, correct the song's video link in the app.
- **"YouTube blocked this download..."** See section 9: refresh the
  cookies file, try a proxy, or wait and retry.
- **"This song is too long." / "This song is too short."** Those videos
  fall outside the supported track length range; pick another source for
  the song in the app.
- **Downloads time out.** One download has 180 seconds from when it
  starts. Retry; on slow connections or small instances, expect
  occasional timeouts.

## 12. Separate API and worker (split-worker branch)

The single service in this document is the supported setup. On the
separate `split-worker` branch the API and the download worker run as
two processes, and they can run on different machines — for example,
the API on a cloud host and the worker on Termux or a home PC, where
downloads come from a home network.

Both processes need the same `DATABASE_URL` and the same
`WORKER_SECRET`. On separate machines, set `WORKER_URL` (on the API, so
it can reach the worker) and `API_CALLBACK_URL` (on the API, so the
worker can reach back) accordingly; on one machine the defaults already
work.

Separate machines need `r2` storage. Local mode stores files on the
host that runs the service, so it works only with both processes on one
machine.

For install steps, see the
[README on the `split-worker` branch](https://github.com/ishan-codes-code/backend-sonic/blob/split-worker/README.md).
That branch is best effort: it is not kept in step with `main`, and it
may miss features and fixes, so expect to port changes yourself.

## 13. Development

Requirements are the same Node.js version as section 4 (22.19 or newer).
Useful scripts:

```sh
npm ci                  # install dependencies
npm run build           # compile to dist/
npm run start:dev       # run in watch mode
npm run start:prod      # run the built service
npm run db:generate     # generate a Drizzle migration
npm run db:push         # apply the Drizzle schema to DATABASE_URL
npm test                # unit tests (Jest, specs next to the sources)
npm run test:e2e        # end-to-end tests (test/)
npm run test:cov        # unit tests with coverage
npm run lint            # ESLint with autofix
```

Code layout:

- `src/apps/api/` — entry point, health, setup, and admin controllers.
- `src/modules/` — features: auth, song downloads and playback,
  playlists, search, recommendations, home, listening, YouTube helpers.
- `src/infrastructure/` — runtime config, database (Drizzle schema in
  `database/schema.ts`), R2 client, and local storage helpers.
- `src/shared/` — shared constants and utilities.
- `src/scripts/` — the database setup helper used by the Termux
  installer. `drizzle/` holds the SQL migrations. `scripts/` holds the
  Termux installer and supervisor.

## 14. Notes

This backend is for personal use, run by you, for your own app instance.

Only download content you have the rights to download. Respect the
rights of the creators and rights holders of anything you store or play
through this service.

License: MIT — see [LICENSE](LICENSE).
