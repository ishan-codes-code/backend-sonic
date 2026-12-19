#!/data/data/com.termux/files/usr/bin/bash

BACKEND_BRANCH="${BACKEND_BRANCH:-split-worker}"

fail_step() {
  printf 'Failed: %s\n' "$1" >&2
  exit 1
}

run_step() {
  local description="$1"
  shift
  printf '\n==> %s\n' "$description"
  "$@" </dev/null || fail_step "$description"
}

# Effective worker port, mirroring the app's config precedence for this key:
# real environment, then $REPO/.env, then data/config.json, else 3001.
# Prints only the port number; missing files or keys fall back silently.
resolve_worker_port() {
  local port=''
  if [[ -n "${WORKER_PORT:-}" ]]; then
    port="$WORKER_PORT"
  elif [[ -f "$REPO/.env" ]]; then
    port="$(sed -n 's/^[[:space:]]*WORKER_PORT[[:space:]]*=[[:space:]]*\([^[:space:]#]*\).*/\1/p' "$REPO/.env" | tail -n 1)"
  fi
  if [[ -z "$port" && -f "$REPO/data/config.json" ]]; then
    port="$(node -e 'try { const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (c.WORKER_PORT != null) process.stdout.write(String(c.WORKER_PORT)); } catch {}' "$REPO/data/config.json" 2>/dev/null || true)"
  fi
  port="$(printf '%s' "$port" | tr -d "\"'[:space:]")"
  if [[ "$port" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$port"
  else
    printf '3001\n'
  fi
}

main() {
set -euo pipefail

if [[ -z "${PREFIX:-}" || "$PREFIX" != *"/com.termux/"* ]]; then
  fail_step 'This installer must run inside Termux on Android.'
fi

RECONFIGURE=0
SERVICES_CHOICE="${SERVICES:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --reconfigure)
      RECONFIGURE=1
      shift
      ;;
    --services=*)
      SERVICES_CHOICE="${1#--services=}"
      shift
      ;;
    --services)
      if [[ $# -lt 2 ]]; then
        fail_step '--services needs a value: api, worker, or both.'
      fi
      SERVICES_CHOICE="$2"
      shift 2
      ;;
    *)
      printf 'Note: ignoring unknown installer argument: %s\n' "$1"
      shift
      ;;
  esac
done

case "$SERVICES_CHOICE" in
  api | worker | both | '') ;;
  *)
    fail_step "Invalid services value \"$SERVICES_CHOICE\": set SERVICES=api, SERVICES=worker, or SERVICES=both, or pass --services=api, --services=worker, or --services=both."
    ;;
esac

REPO="$HOME/backend-sonic"
SERVICES_FILE="$REPO/data/services"

# Choice precedence: --services flag, then SERVICES, then the saved choice
# from an earlier run, then an interactive prompt.
if [[ -z "$SERVICES_CHOICE" && -f "$SERVICES_FILE" ]]; then
  SERVICES_CHOICE="$(tr -d '[:space:]' <"$SERVICES_FILE")"
  case "$SERVICES_CHOICE" in
    api | worker | both)
      printf 'Using saved services choice: %s (change it with --services=... or SERVICES=...)\n' "$SERVICES_CHOICE"
      ;;
    *)
      fail_step "Saved services choice in $SERVICES_FILE is invalid (\"$SERVICES_CHOICE\"): fix the file or rerun with --services=api, --services=worker, or --services=both."
      ;;
  esac
fi

if [[ -z "$SERVICES_CHOICE" ]]; then
  if ! { exec 3</dev/tty; } 2>/dev/null; then
    fail_step 'No terminal is available to ask which services to run. Rerun this installer interactively, or set SERVICES=api, SERVICES=worker, or SERVICES=both and rerun.'
  fi
  exec 3<&-
  while true; do
    printf '\nWhich services should this device run?\n'
    printf '  1) API only\n  2) Worker only\n  3) Both API and worker\n'
    printf 'Enter 1, 2, or 3 (api, worker, both also work): '
    if ! read -r choice_input </dev/tty; then
      printf '\n'
      fail_step 'Could not read your services choice. Rerun this installer interactively, or set SERVICES=api, SERVICES=worker, or SERVICES=both and rerun.'
    fi
    case "$choice_input" in
      1 | api)
        SERVICES_CHOICE='api'
        break
        ;;
      2 | worker)
        SERVICES_CHOICE='worker'
        break
        ;;
      3 | both)
        SERVICES_CHOICE='both'
        break
        ;;
      *)
        printf 'Please enter 1, 2, or 3.\n' >&2
        ;;
    esac
  done
  unset choice_input
fi
printf 'Services to run on this device: %s\n' "$SERVICES_CHOICE"
export PATH="$HOME/.local/bin:$PREFIX/bin:$PATH"

run_step 'Updating Termux packages' pkg update -y
run_step 'Installing Git, Node.js, Python, FFmpeg, and build tools' \
  pkg install -y git nodejs-lts python ffmpeg make clang pkg-config curl iproute2 termux-api
if [[ "$SERVICES_CHOICE" != 'api' ]]; then
  run_step 'Installing yt-dlp' \
    python -m pip install --upgrade --break-system-packages yt-dlp
  run_step 'Verifying yt-dlp installation' yt-dlp --version
fi

if [[ ! -d "$REPO/.git" ]]; then
  if [[ -e "$REPO" ]]; then
    fail_step "$REPO exists but is not a Git checkout; move it and retry."
  fi
  run_step 'Cloning backend-sonic' \
    git clone --branch "$BACKEND_BRANCH" https://github.com/ishan-codes-code/backend-sonic.git "$REPO"
else
  if [[ -f "$REPO/logs/supervisor.pid" ]]; then
    "$REPO/scripts/run.sh" stop
  fi
  run_step 'Updating backend-sonic' bash -c 'cd "$1" && git fetch origin "$2" && git checkout "$2" && git pull --ff-only' _ "$REPO" "$BACKEND_BRANCH"
fi

if [[ "$RECONFIGURE" -eq 1 ]]; then
  # Services are stopped here, so removing the stored hash is safe. The API
  # generates and prints a new setup token on its next start.
  rm -f "$REPO/data/setup-token.sha256"
fi

cd "$REPO"
mkdir -p "$HOME/.gyp" &&
  printf "{'variables': {'android_ndk_path': ''}}\n" >"$HOME/.gyp/include.gypi"
run_step 'Installing Node.js dependencies' npm ci --ignore-scripts
run_step 'Rebuilding bcrypt for Termux' npm rebuild bcrypt
run_step 'Building API and worker' npm run build

mkdir -p "$REPO/logs" "$REPO/data"

# Both the API and the worker need DATABASE_URL (the worker stays in
# waiting-for-config without it), so this prompt runs for every choice.
# No other secrets are prompted here: API-side keys are entered in the
# app setup wizard, and WORKER_SECRET matching between the two machines
# is covered by the next-step message at the end of this script.
SETUP_SCRIPT="$REPO/dist/scripts/setup-database.js"
if [[ "$RECONFIGURE" -eq 0 ]] && node "$SETUP_SCRIPT" --check; then
  printf 'Database is already configured; skipping database setup.\n'
else
  if ! { exec 3</dev/tty; } 2>/dev/null; then
    fail_step 'No terminal is available for the database prompt. Rerun this installer interactively or set DATABASE_URL before installing.'
  fi
  exec 3<&-
  DB_CONFIGURED=0
  for attempt in 1 2 3 4 5; do
    printf 'Paste your Neon database URL: '
    if ! read -r DB_URL </dev/tty; then
      printf '\n'
      fail_step 'Could not read the database URL. Rerun this installer interactively or set DATABASE_URL before installing.'
    fi
    if SETUP_DATABASE_URL="$DB_URL" node "$SETUP_SCRIPT"; then
      DB_CONFIGURED=1
      break
    fi
    printf 'Database setup failed (attempt %s of 5). Check the error above and try again.\n' "$attempt" >&2
  done
  unset DB_URL
  if [[ "$DB_CONFIGURED" -ne 1 ]]; then
    fail_step 'Database setup failed 5 times. Check your Neon database URL and rerun the installer.'
  fi
fi

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || printf 'Note: termux-wake-lock was unavailable.\n'
else
  printf 'Note: install the Termux:API Android app to enable termux-wake-lock.\n'
fi

nohup "$REPO/scripts/run.sh" "$SERVICES_CHOICE" \
  >>"$REPO/logs/supervisor.log" 2>&1 </dev/null &
printf '%s\n' "$!" >"$REPO/logs/supervisor.pid"

if command -v pm >/dev/null 2>&1 && pm list packages 2>/dev/null | grep -q '^package:com.termux.boot$'; then
  mkdir -p "$HOME/.termux/boot"
  cat >"$HOME/.termux/boot/start-sonic.sh" <<'BOOT'
#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
cd "$HOME/backend-sonic"
mkdir -p logs data
# run.sh reads the saved services choice in data/services.
termux-wake-lock 2>/dev/null || true
if [[ ! -f logs/supervisor.pid ]]; then
  nohup "$HOME/backend-sonic/scripts/run.sh" \
    >>logs/supervisor.log 2>&1 </dev/null &
  printf '%s\n' "$!" >logs/supervisor.pid
else
  pid="$(cat logs/supervisor.pid)"
  process_args=''
  if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
    process_args="$(ps -p "$pid" -o args= 2>/dev/null || true)"
  fi
  if [[ "$process_args" != *"$HOME/backend-sonic/scripts/run.sh"* ]]; then
    nohup "$HOME/backend-sonic/scripts/run.sh" \
      >>logs/supervisor.log 2>&1 </dev/null &
    printf '%s\n' "$!" >logs/supervisor.pid
  fi
fi
BOOT
  chmod 700 "$HOME/.termux/boot/start-sonic.sh"
  printf 'Termux:Boot detected; created ~/.termux/boot/start-sonic.sh\n'
else
  printf 'For auto-start after reboot, install the Termux:Boot Android app and rerun this installer.\n'
fi

health_body=''
if [[ "$SERVICES_CHOICE" == 'api' || "$SERVICES_CHOICE" == 'both' ]]; then
  API_READY=0
  for _ in {1..20}; do
    health_body="$(curl -fsS --max-time 8 http://127.0.0.1:3000/health 2>/dev/null || true)"
    if [[ "$health_body" == *'"app":"sonic-backend"'* ]]; then
      API_READY=1
      break
    fi
    sleep 1
  done
  if [[ "$API_READY" != 1 ]]; then
    fail_step "API did not start; inspect $REPO/logs/api.log and $REPO/logs/supervisor.log."
  fi
fi

WORKER_PORT_EFFECTIVE="$(resolve_worker_port)"
if [[ "$SERVICES_CHOICE" == 'worker' || "$SERVICES_CHOICE" == 'both' ]]; then
  WORKER_READY=0
  worker_health_body=''
  for _ in {1..20}; do
    worker_health_body="$(curl -fsS --max-time 8 "http://127.0.0.1:$WORKER_PORT_EFFECTIVE/health" 2>/dev/null || true)"
    # The worker's /health carries a "state" field the API's does not, so an
    # API (or anything else) answering on this port cannot pass as the
    # worker. "waiting-for-config" still counts as started (warned below).
    if [[ "$worker_health_body" == *'"app":"sonic-backend"'* && "$worker_health_body" == *'"state":"'* ]]; then
      WORKER_READY=1
      break
    fi
    sleep 1
  done
  if [[ "$WORKER_READY" != 1 ]]; then
    fail_step "Worker did not start; inspect $REPO/logs/worker.log and $REPO/logs/supervisor.log."
  fi
  if [[ "$worker_health_body" == *'"state":"waiting-for-config"'* ]]; then
    printf 'Note: the worker is waiting for DATABASE_URL, WORKER_SECRET, and database connectivity (see the next-step message below).\n'
  fi
fi

# Persist the choice only now that the chosen services started and every
# health check above passed, so a failed or interrupted install never
# changes a previously saved choice. (This run already passed the choice
# to run.sh directly; the file serves reruns, --reconfigure, updates, and
# the boot script. Rerun with --services=... or SERVICES=... to change it.)
mkdir -p "$REPO/data"
printf '%s\n' "$SERVICES_CHOICE" >"$SERVICES_FILE"

LAN_IP=''
if [[ "$SERVICES_CHOICE" != 'worker' ]]; then
LAN_IP="$(timeout 5 termux-wifi-connectioninfo 2>/dev/null |
  sed -n 's/.*"ip"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' |
  head -n 1 || true)"
if [[ "$LAN_IP" == 127.* || "$LAN_IP" == 169.254.* ]]; then
  LAN_IP=''
fi

if [[ -z "$LAN_IP" ]]; then
  LAN_IP="$(ip -o -4 addr show wlan0 2>/dev/null |
    awk 'NR == 1 { split($4, a, "/"); print a[1] }' || true)"
  if [[ "$LAN_IP" == 127.* || "$LAN_IP" == 169.254.* ]]; then
    LAN_IP=''
  fi
fi
if [[ -z "$LAN_IP" ]]; then
  LAN_IP="$(ip -o -4 addr show 2>/dev/null |
    awk '$2 !~ /lo/ && !found { split($4, a, "/"); print a[1]; found=1 }' || true)"
  if [[ "$LAN_IP" == 127.* || "$LAN_IP" == 169.254.* ]]; then
    LAN_IP=''
  fi
fi
if [[ -z "$LAN_IP" ]]; then
  LAN_IP='127.0.0.1'
  printf 'Could not detect your Wi-Fi address. Find it in Android Wi-Fi settings and use http://<that-ip>:3000\n'
fi
fi
printf '\nSonic Music backend is running.\n'
case "$SERVICES_CHOICE" in
  api)
    printf 'Started: API only.\n'
    printf 'Logs: %s/logs/api.log and %s/logs/supervisor.log (supervisor restarts the API after exits).\n' "$REPO" "$REPO"
    ;;
  worker)
    printf 'Started: worker only.\n'
    printf 'Logs: %s/logs/worker.log and %s/logs/supervisor.log (supervisor restarts the worker after exits).\n' "$REPO" "$REPO"
    ;;
  both)
    printf 'Started: API and worker.\n'
    printf 'Logs: %s/logs/api.log, %s/logs/worker.log, and %s/logs/supervisor.log (supervisor restarts both after exits).\n' "$REPO" "$REPO" "$REPO"
    ;;
esac
printf 'To change which services run on this device, rerun the installer with --services=api, --services=worker, or --services=both.\n'
if [[ "$SERVICES_CHOICE" != 'worker' ]]; then
  printf 'Enter this URL in the mobile app: http://%s:3000\n' "$LAN_IP"
  SETUP_TOKEN_LINE="$(grep 'SETUP TOKEN:' "$REPO/logs/api.log" 2>/dev/null | tail -n 1 || true)"
  if [[ -n "$SETUP_TOKEN_LINE" ]]; then
    printf 'Enter this setup token in the mobile app: %s\n' "$SETUP_TOKEN_LINE"
  elif [[ "$health_body" == *'"setupRequired":true'* ]]; then
    printf 'Setup is incomplete and no setup token was found in %s/logs/api.log.\n' "$REPO"
    printf 'Rerun the installer with --reconfigure to generate a new token:\n'
    printf '  curl -fsSL https://raw.githubusercontent.com/ishan-codes-code/backend-sonic/%s/scripts/install-termux.sh | bash -s -- --reconfigure\n' "$BACKEND_BRANCH"
  fi
fi
if [[ "$SERVICES_CHOICE" == 'api' ]]; then
  printf '\nNext step: run the worker on another machine (Termux, a PC, or a cloud host) and point this API at it.\n'
  printf 'On this API side, set WORKER_URL to the worker address the API can reach\n'
  printf '(for example http://<worker-host>:3001) and WORKER_SECRET to the same\n'
  printf 'value as on the worker. Set API_CALLBACK_URL to the callback address the\n'
  printf 'worker can reach, for example http://<api-host>:3000/song/worker-callback.\n'
  printf 'The default http://localhost:3000/song/worker-callback only works when\n'
  printf 'both services run on the same machine.\n'
fi
if [[ "$SERVICES_CHOICE" == 'worker' ]]; then
  printf '\nNext step: run the API on another machine (cloud host, PC, or Termux) with\n'
  printf 'the same DATABASE_URL and the same WORKER_SECRET as this worker. On the\n'
  printf 'API side, set WORKER_URL to this worker address (for example\n'
  printf 'http://<this-device-address>:%s) and API_CALLBACK_URL to the API callback\n' "$WORKER_PORT_EFFECTIVE"
  printf 'address this worker can reach, for example\n'
  printf 'http://<api-host>:3000/song/worker-callback. Worker health on this device:\n'
  printf 'http://127.0.0.1:%s/health\n' "$WORKER_PORT_EFFECTIVE"
fi
}

main "$@"
