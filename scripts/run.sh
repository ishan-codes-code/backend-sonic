#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"
LOG_DIR="$ROOT/logs"
PID_FILE="$LOG_DIR/supervisor.pid"
mkdir -p "$LOG_DIR"

# Split /proc/<pid>/cmdline into argv words. Sets _a0 (program) and _a1
# (first argument); both empty when the process is unreadable. Reads /proc
# directly, so no extra tooling is needed on Termux.
_argv0_argv1() {
  local words
  words="$(tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null || true)"
  local IFS=' '
  set -f
  set -- $words
  set +f
  _a0="${1:-}"
  _a1="${2:-}"
}

# True when $1 runs scripts/run.sh of this checkout (absolute or relative
# invocation, direct or via bash): argv[0] is a shell, argv[1] is the script,
# and the working directory is this $ROOT. Matching argv instead of the whole
# command line keeps shells that merely mention run.sh from matching; this
# shell itself is excluded by pid.
is_our_supervisor() {
  local pid="$1" _a0 _a1
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  [ "$pid" -eq "$$" ] 2>/dev/null && return 1
  _argv0_argv1 "$pid"
  case "$_a0" in *sh) ;; *) return 1;; esac
  case "$_a1" in *scripts/run.sh) ;; *) return 1;; esac
  [ "$(readlink "/proc/$pid/cwd" 2>/dev/null || true)" = "$ROOT" ]
}

# True when $1 is a node process running this checkout's dist entries
# (absolute or relative argv[1]: the previous version launched node with
# relative entries). Other checkouts are untouched because their working
# directory differs.
is_our_node() {
  local pid="$1" _a0 _a1
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  [ "$pid" -eq "$$" ] 2>/dev/null && return 1
  _argv0_argv1 "$pid"
  case "$_a0" in node|*/node) ;; *) return 1;; esac
  case "$_a1" in "$ROOT"/dist/apps/*|dist/apps/*) ;; *) return 1;; esac
  [ "$(readlink "/proc/$pid/cwd" 2>/dev/null || true)" = "$ROOT" ]
}

# Stop orphaned loops and services of this checkout.
stop_orphans() {
  local pids pid alive cmdline_file
  pids=''
  for cmdline_file in /proc/[0-9]*/cmdline; do
    pid="${cmdline_file#/proc/}"
    pid="${pid%/cmdline}"
    if is_our_supervisor "$pid" || is_our_node "$pid"; then
      pids="$pids $pid"
    fi
  done
  for pid in $pids; do
    kill "$pid" 2>/dev/null || true
  done
  for _ in 1 2 3 4 5; do
    alive=''
    for pid in $pids; do
      if kill -0 "$pid" 2>/dev/null; then
        alive="$alive $pid"
      fi
    done
    if [ -z "$alive" ]; then
      return 0
    fi
    pids="$alive"
    sleep 1
  done
  for pid in $pids; do
    kill -9 "$pid" 2>/dev/null || true
  done
}

if [[ "${1:-}" == "stop" ]]; then
  if [[ -f "$PID_FILE" ]]; then
    pid="$(cat "$PID_FILE")"
    if is_our_supervisor "$pid"; then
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
  stop_orphans
  exit 0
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

run_service api "$ROOT/dist/apps/api/main.js" &
api_pid=$!
printf '%s\n' "$$" >"$PID_FILE"

stop_children() {
  trap - EXIT INT TERM
  kill "$api_pid" 2>/dev/null || true
  wait "$api_pid" 2>/dev/null || true
  rm -f "$PID_FILE"
}
trap stop_children EXIT INT TERM

wait "$api_pid"
