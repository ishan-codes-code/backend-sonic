#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"
LOG_DIR="$ROOT/logs"
PID_FILE="$LOG_DIR/supervisor.pid"
SERVICES_FILE="$ROOT/data/services"
mkdir -p "$LOG_DIR"

usage() {
  printf 'Usage: %s [api|worker|both|--services=api|--services api] [stop]\n' "$0" >&2
  printf 'Services can also be selected with SERVICES=api|worker|both, or saved\n' >&2
  printf 'by the Termux installer in data/services.\n' >&2
}

if [[ "${1:-}" == "stop" ]]; then
  if [[ -f "$PID_FILE" ]]; then
    pid="$(cat "$PID_FILE")"
    process_args=''
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      process_args="$(ps -p "$pid" -o args= 2>/dev/null || true)"
    fi
    if [[ "$process_args" == *"$ROOT/scripts/run.sh"* ]]; then
      kill "$pid"
      for _ in {1..10}; do
        if ! kill -0 "$pid" 2>/dev/null; then
          break
        fi
        sleep 1
      done
      if kill -0 "$pid" 2>/dev/null; then
        printf 'Supervisor %s did not stop in time.\n' "$pid" >&2
        exit 1
      fi
    fi
    rm -f "$PID_FILE"
  fi
  exit 0
fi

# Which services to run: --services flag or positional argument wins, then
# SERVICES, then the installer's saved choice in data/services, then both
# (the historical default when nothing else says otherwise).
SELECTED_SERVICES="${SERVICES:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    api | worker | both)
      SELECTED_SERVICES="$1"
      shift
      ;;
    --services=*)
      SELECTED_SERVICES="${1#--services=}"
      shift
      ;;
    --services)
      if [[ $# -lt 2 ]]; then
        printf '%s\n' '--services needs a value: api, worker, or both.' >&2
        usage
        exit 1
      fi
      SELECTED_SERVICES="$2"
      shift 2
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      usage
      exit 1
      ;;
  esac
done

case "$SELECTED_SERVICES" in
  api | worker | both | '') ;;
  *)
    printf 'Invalid services value "%s": expected api, worker, or both.\n' "$SELECTED_SERVICES" >&2
    usage
    exit 1
    ;;
esac

if [[ -z "$SELECTED_SERVICES" && -f "$SERVICES_FILE" ]]; then
  SELECTED_SERVICES="$(tr -d '[:space:]' <"$SERVICES_FILE")"
  case "$SELECTED_SERVICES" in
    api | worker | both) ;;
    *)
      printf 'Saved services choice in %s is invalid ("%s"): expected api, worker, or both.\n' "$SERVICES_FILE" "$SELECTED_SERVICES" >&2
      printf 'Fix the file or rerun with --services=api, --services=worker, or --services=both.\n' >&2
      exit 1
      ;;
  esac
fi

if [[ -z "$SELECTED_SERVICES" ]]; then
  SELECTED_SERVICES="both"
fi

cd "$ROOT"

run_service() {
  local name="$1"
  local entry="$2"
  local status
  local service_pid=''
  stop_service() {
    trap - EXIT INT TERM
    if [[ -n "$service_pid" ]] && kill -0 "$service_pid" 2>/dev/null; then
      kill "$service_pid" 2>/dev/null || true
      wait "$service_pid" 2>/dev/null || true
    fi
    exit 0
  }
  trap stop_service EXIT INT TERM

  while true; do
    node "$entry" >>"$LOG_DIR/$name.log" 2>&1 &
    service_pid=$!
    if wait "$service_pid"; then
      status=0
    else
      status=$?
    fi
    service_pid=''
    printf '%s exited with status %s; restarting in 2 seconds.\n' \
      "$name" "$status" >>"$LOG_DIR/$name.log"
    sleep 2
  done
}

service_pids=()
start_service() {
  run_service "$1" "$2" &
  service_pids+=("$!")
}

case "$SELECTED_SERVICES" in
  api)
    start_service api dist/apps/api/main.js
    ;;
  worker)
    start_service worker dist/apps/worker/main.js
    ;;
  both)
    start_service api dist/apps/api/main.js
    start_service worker dist/apps/worker/main.js
    ;;
esac
printf '%s\n' "$$" >"$PID_FILE"
printf 'Starting services: %s\n' "$SELECTED_SERVICES"

stop_children() {
  trap - EXIT INT TERM
  if [[ ${#service_pids[@]} -gt 0 ]]; then
    kill "${service_pids[@]}" 2>/dev/null || true
    wait "${service_pids[@]}" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
}
trap stop_children EXIT INT TERM

wait "${service_pids[@]}"
