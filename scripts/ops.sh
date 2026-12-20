#!/usr/bin/env bash
# Everyday operations for this checkout: SearXNG, the MCP server and the Context7 proxy.
# Run through the Makefile (`make help`). Compatible with the bash 3.2 that ships with macOS.
#
# Safety rules:
# - .env is never sourced. Settings come from `ops-helper.mjs config`, which applies the server's
#   own rules and prints only PORT, the probe host and two yes/no flags. Secrets stay inside the
#   helper and the services; nothing here reads, passes or traces them.
# - Our processes are found by exact command AND working directory = this checkout. Only those
#   are ever signalled; anything else on our ports is reported (by program name) and left alone.
#   Stopping is graceful (a second signal only after re-checking ownership); never SIGKILL.
# - Services run detached in their own session, so Ctrl-C in this terminal never reaches them.
# - Starting never installs or builds; status and usage never contact a search provider or engine.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
HELPER="$REPO_ROOT/scripts/ops-helper.mjs"
LOG_DIR="$HOME/Library/Logs/web-fetch-mcp"
MCP_LOG="$LOG_DIR/mcp.log"
C7_LOG="$LOG_DIR/context7.log"
MCP_CMD="node dist/index.js"                                      # what `npm start` runs
C7_CMD="caddy run --config ./Caddyfile --adapter caddyfile"       # what `npm run context7` runs
C7_PORT=3002                                                      # see Caddyfile
SEARXNG_CONTAINER="web-fetch-mcp-searxng"                         # see deploy/searxng/docker-compose.yml
SEARXNG_DIR="$REPO_ROOT/deploy/searxng"

say() { printf '%s\n' "$*"; }
item() { printf '  %-10s %s\n' "$1" "$2"; }
redact() { node "$HELPER" redact; }

# --- settings (OPS_PORT, OPS_PROBE_HOST, OPS_SEARCH, OPS_CONTEXT7), read as data -----------------

OPS_PORT="" OPS_PROBE_HOST="" OPS_SEARCH="" OPS_CONTEXT7=""
load_settings() {
  local key value
  while IFS='=' read -r key value; do
    case "$key" in
      PORT) OPS_PORT="$value" ;;
      PROBE_HOST) OPS_PROBE_HOST="$value" ;;
      SEARCH) OPS_SEARCH="$value" ;;
      CONTEXT7) OPS_CONTEXT7="$value" ;;
    esac
  done < <(cd "$REPO_ROOT" && node "$HELPER" config)
  [ -n "$OPS_PORT" ] || { say "error: could not read the settings (node scripts/ops-helper.mjs config)"; exit 1; }
}

# --- process identification ---------------------------------------------------------------------

proc_cmd() { ps -o command= -p "$1" 2>/dev/null | sed 's/[[:space:]]*$//' || true; }
proc_name() { basename "$(ps -o comm= -p "$1" 2>/dev/null || echo unknown)"; }
proc_cwd() { lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true; }
proc_stdout() { lsof -a -p "$1" -d 1 -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true; }
proc_ports() { lsof -nP -a -p "$1" -iTCP -sTCP:LISTEN -Fn 2>/dev/null | sed -n 's/^n.*://p' | sort -u | tr '\n' ' ' | sed 's/ $//' || true; }
is_ours() { [ "$(proc_cmd "$1")" = "$2" ] && [ "$(proc_cwd "$1")" = "$REPO_ROOT" ]; }

own_pids() { # $1 = exact command: this checkout's processes running it, on any port
  local pid
  for pid in $(pgrep -f "^$1\$" 2>/dev/null || true); do
    if is_ours "$pid" "$1"; then printf '%s ' "$pid"; fi
  done
}

foreign_on_port() { # $1 = port, $2 = our command: describes other programs listening there
  local pid out=""
  for pid in $(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | sort -u || true); do
    is_ours "$pid" "$2" || out="${out:+$out, }$(proc_name "$pid") (pid $pid)"
  done
  printf '%s' "$out"
}

describe_pids() { # "pid 123 on port 3001"
  local pid out=""
  for pid in $1; do out="${out:+$out; }pid $pid on port $(proc_ports "$pid" | sed 's/^$/-/')"; done
  printf '%s' "$out"
}

wait_gone() { # $1 = pid, $2 = seconds
  local deadline=$((SECONDS + $2))
  while kill -0 "$1" 2>/dev/null; do
    [ "$SECONDS" -ge "$deadline" ] && return 1
    sleep 0.25
  done
}

# Graceful stop of a verified process; the second signal only if it is still ours. Never SIGKILL.
stop_process() { # $1 = label, $2 = pid, $3 = command, $4 = grace seconds, $5 = first signal, $6 = second signal
  kill -"$5" "$2" 2>/dev/null || true
  wait_gone "$2" "$4" && { item "$1" "stopped (pid $2)"; return 0; }
  if is_ours "$2" "$3"; then
    kill -"$6" "$2" 2>/dev/null || true
    wait_gone "$2" 5 && { item "$1" "stopped (pid $2, after a second signal)"; return 0; }
  fi
  item "$1" "pid $2 did not exit and was left running; see: make logs"
  return 1
}

stop_all() { # $1 = label, $2 = command, $3 = grace, $4/$5 = signals
  local pids pid rc=0
  pids="$(own_pids "$2")"
  if [ -z "$pids" ]; then item "$1" "already stopped"; return 0; fi
  for pid in $pids; do stop_process "$1" "$pid" "$2" "$3" "$4" "$5" || rc=1; done
  return "$rc"
}

show_log_tail() { # $1 = log file: the latest run's output, without stack frames
  say "  From $1:"
  awk '/^--- started by make/ { buf = "" } { buf = buf $0 "\n" } END { printf "%s", buf }' "$1" 2>/dev/null \
    | grep -v -E '^[[:space:]]*(at |$)' | tail -n 15 | redact | sed 's/^/    /' || true
}

prepare_log() { # $1 = log file: create it, rotate above 10 MB, mark the start
  mkdir -p "$LOG_DIR"
  if [ -f "$1" ] && [ "$(wc -c < "$1")" -gt 10485760 ]; then mv -f "$1" "$1.1"; fi
  printf '\n--- started by make at %s ---\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$1"
}

# Starts `npm <args>` detached and waits until `ready` succeeds. $1 = label, $2 = log, $3 = seconds,
# $4 = ready-check function, rest = npm args.
launch_and_wait() {
  local label="$1" log="$2" seconds="$3" ready="$4" npm_pid deadline
  shift 4
  prepare_log "$log"
  npm_pid="$(node "$HELPER" launch "$log" "$@")" || { item "$label" "failed: could not run npm"; return 1; }
  deadline=$((SECONDS + seconds))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if "$ready"; then return 0; fi
    kill -0 "$npm_pid" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$npm_pid" 2>/dev/null; then
    item "$label" "still starting after ${seconds} s (npm pid $npm_pid). Check again with: make status"
  else
    item "$label" "failed to start"
  fi
  show_log_tail "$log"
  return 1
}

# --- SearXNG (delegates to scripts/search.sh through the existing npm scripts) -----------------

docker_up() { docker info >/dev/null 2>&1; }
ensure_docker() {
  command -v docker >/dev/null 2>&1 || { item SearXNG "failed: docker is not installed"; return 1; }
  docker_up && return 0
  if [ -d /Applications/Docker.app ]; then
    item SearXNG "Docker is not running; opening Docker Desktop (up to 90 s)..."
    open -a Docker
    local deadline=$((SECONDS + 90))
    while [ "$SECONDS" -lt "$deadline" ]; do docker_up && return 0; sleep 1; done
  fi
  item SearXNG "failed: the Docker daemon is not answering. Start Docker Desktop, then: make start"
  return 1
}
searxng_state() {
  local s
  if s="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$SEARXNG_CONTAINER" 2>/dev/null)" && [ -n "$s" ]; then
    printf '%s' "$s"
  else
    printf 'absent'
  fi
}
searxng_owner() { docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$SEARXNG_CONTAINER" 2>/dev/null || true; }
searxng_ours() { # true if absent or started from this checkout
  local owner; owner="$(searxng_owner)"
  [ -z "$owner" ] && return 0
  [ -d "$owner" ] && [ "$(cd "$owner" && pwd -P)" = "$SEARXNG_DIR" ]
}

start_searxng() {
  if [ "$OPS_SEARCH" != yes ]; then item SearXNG "skipped (WEB_SEARCH_ENABLED is not true)"; return 0; fi
  ensure_docker || return 1
  if ! searxng_ours; then
    item SearXNG "failed: container $SEARXNG_CONTAINER belongs to $(searxng_owner); not touching it"
    return 1
  fi
  if [ "$(searxng_state)" = "healthy" ]; then item SearXNG "already running (127.0.0.1:3003)"; return 0; fi
  local out
  if out="$(cd "$REPO_ROOT" && npm run -s search:up 2>&1)"; then
    item SearXNG "started (127.0.0.1:3003)"
  else
    item SearXNG "failed to start:"
    printf '%s\n' "$out" | redact | sed 's/^/    /'
    return 1
  fi
}

stop_searxng() {
  command -v docker >/dev/null 2>&1 && docker_up || { item SearXNG "not running (Docker is not running)"; return 0; }
  if [ "$(searxng_state)" = "absent" ]; then item SearXNG "already stopped"; return 0; fi
  if ! searxng_ours; then item SearXNG "left alone: container belongs to $(searxng_owner)"; return 0; fi
  local out
  if out="$(cd "$REPO_ROOT" && npm run -s search:down 2>&1)"; then
    item SearXNG "stopped"
  else
    item SearXNG "failed to stop:"
    printf '%s\n' "$out" | redact | sed 's/^/    /'
    return 1
  fi
}

# --- MCP server ---------------------------------------------------------------------------------

check_build() {
  [ -f "$REPO_ROOT/.env" ] || { item MCP "failed: .env is missing (copy .env.example to .env and edit it)"; return 1; }
  if [ ! -d "$REPO_ROOT/node_modules" ] || [ ! -f "$REPO_ROOT/dist/index.js" ]; then
    item MCP "failed: not installed or not built. Run: npm ci --omit=optional && npm run build"
    return 1
  fi
  if [ -n "$(find "$REPO_ROOT/src" -name '*.ts' -newer "$REPO_ROOT/dist/index.js" 2>/dev/null | head -n 1)" ]; then
    item MCP "note: src/ changed since the last build; run 'npm run build' to use the changes"
  fi
}

mcp_ready() {
  local pids pid
  pids="$(own_pids "$MCP_CMD")"
  for pid in $pids; do
    case " $(proc_ports "$pid") " in *" $OPS_PORT "*)
      if [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' "http://$OPS_PROBE_HOST:$OPS_PORT/health" 2>/dev/null)" = "200" ]; then
        item MCP "started (port $OPS_PORT, pid $pid)"
        return 0
      fi ;;
    esac
  done
  return 1
}

start_mcp() {
  local pids foreign
  pids="$(own_pids "$MCP_CMD")"
  if [ -n "$pids" ]; then
    item MCP "already running ($(describe_pids "$pids"))"
    case " $(for p in $pids; do proc_ports "$p"; printf ' '; done) " in
      *" $OPS_PORT "*) ;;
      *) item "" "note: the configured PORT is $OPS_PORT; run 'make restart' to apply it" ;;
    esac
    return 0
  fi
  foreign="$(foreign_on_port "$OPS_PORT" "$MCP_CMD")"
  if [ -n "$foreign" ]; then item MCP "failed: port $OPS_PORT is in use by $foreign; not touching it"; return 1; fi
  check_build || return 1
  launch_and_wait MCP "$MCP_LOG" 20 mcp_ready start || {
    say "    Common causes: an invalid .env value (named above), a stale build (npm run build)."
    return 1
  }
}

stop_mcp() { stop_all MCP "$MCP_CMD" 15 TERM TERM; }   # the server exits at once on a second signal

# --- Context7 proxy -----------------------------------------------------------------------------

c7_ready() {
  local pid
  for pid in $(own_pids "$C7_CMD"); do
    case " $(proc_ports "$pid") " in *" $C7_PORT "*) item Context7 "started (port $C7_PORT, pid $pid)"; return 0 ;; esac
  done
  return 1
}

start_context7() {
  local pids foreign
  pids="$(own_pids "$C7_CMD")"
  if [ -n "$pids" ]; then item Context7 "already running ($(describe_pids "$pids"))"; return 0; fi
  if [ "$OPS_CONTEXT7" != yes ]; then item Context7 "skipped (CONTEXT7_API_KEY is not set in .env)"; return 0; fi
  if ! command -v caddy >/dev/null 2>&1; then item Context7 "skipped (caddy is not installed: brew install caddy)"; return 0; fi
  foreign="$(foreign_on_port "$C7_PORT" "$C7_CMD")"
  if [ -n "$foreign" ]; then item Context7 "failed: port $C7_PORT is in use by $foreign; not touching it"; return 1; fi
  launch_and_wait Context7 "$C7_LOG" 10 c7_ready run -s context7
}

# Caddy: SIGINT is a graceful stop and a second SIGINT forces it (Caddyfile grace_period is 5 s).
stop_context7() { stop_all Context7 "$C7_CMD" 10 INT INT; }

# --- commands -----------------------------------------------------------------------------------

cmd_start() {
  local rc=0
  say "Starting web-fetch-mcp services"
  start_searxng || rc=1
  start_mcp || rc=1
  start_context7 || rc=1
  if [ "$rc" -eq 0 ]; then say "Ready. Details: make status"; else say "Some services did not start (see above). Details: make status"; fi
  return "$rc"
}

cmd_stop() {
  local rc=0
  say "Stopping web-fetch-mcp services"
  stop_context7 || rc=1
  stop_mcp || rc=1
  stop_searxng || rc=1
  return "$rc"
}

service_line() { # $1 = label, $2 = port, $3 = command
  local pids foreign
  pids="$(own_pids "$3")"
  foreign="$(foreign_on_port "$2" "$3")"
  if [ -n "$pids" ]; then item "$1" "running   $(describe_pids "$pids")"
  else item "$1" "stopped   port $2"; fi
  [ -z "$foreign" ] || item "" "          port $2 is also used by another program: $foreign"
}

cmd_status() {
  say "Services"
  if ! command -v docker >/dev/null 2>&1 || ! docker_up; then
    item SearXNG "unknown   Docker is not running"
  else
    local state; state="$(searxng_state)"
    if [ "$state" = "absent" ]; then item SearXNG "stopped   127.0.0.1:3003"
    elif ! searxng_ours; then item SearXNG "$state   (container from $(searxng_owner))"
    else item SearXNG "running   127.0.0.1:3003, $state"; fi
  fi
  [ "$OPS_SEARCH" = yes ] || item "" "(web search is off: WEB_SEARCH_ENABLED is not true)"
  service_line MCP "$OPS_PORT" "$MCP_CMD"
  service_line Context7 "$C7_PORT" "$C7_CMD"
  say ""
  say "MCP server"
  (cd "$REPO_ROOT" && node "$HELPER" status) || true
}

cmd_usage() {
  cd "$REPO_ROOT"
  npm run -s search:usage
  say ""
  npm run -s search:engine-usage
}

log_source() { # $1 = command, $2 = default log: the file the running process writes to
  local pid out=""
  pid="$(own_pids "$1" | awk '{ print $1 }')"
  [ -n "$pid" ] && out="$(proc_stdout "$pid")"
  case "$out" in /*.log) printf '%s' "$out" ;; *) printf '%s' "$2" ;; esac
}

cmd_logs() {
  mkdir -p "$LOG_DIR"
  local mcp c7
  mcp="$(log_source "$MCP_CMD" "$MCP_LOG")"
  c7="$(log_source "$C7_CMD" "$C7_LOG")"
  touch "$mcp" "$c7"
  say "Following $mcp and $c7 (Ctrl-C to stop; SearXNG: make logs-searxng)"
  tail -n 40 -F "$mcp" "$c7" | redact
}

cmd_logs_searxng() { cd "$REPO_ROOT" && npm run -s search:logs; }

cmd_check_engines() {
  say "check-engines sends one real test search to every enabled SearXNG engine."
  say "It uses each engine's free quota (for example mwmbl allows 1,000 a month). It never uses paid credits."
  if [ "${1:-}" != "--yes" ]; then
    if [ ! -t 0 ]; then say "Not a terminal: run 'make check-engines CONFIRM=yes' to confirm."; return 1; fi
    local answer=""
    printf 'Continue? [y/N] '
    read -r answer || true
    case "$answer" in y | Y | yes | YES) ;; *) say "Cancelled."; return 0 ;; esac
  fi
  cd "$REPO_ROOT" && npm run -s search:engines
}

cmd_help() {
  cat <<'EOF'
web-fetch-mcp: everyday commands

  make start      Start SearXNG, the MCP server and the Context7 proxy
  make stop       Stop all three gracefully
  make restart    Stop, then start
  make status     Health, MCP tools, search providers and remaining allowances
  make usage      Paid-provider spend and free-engine quotas
  make logs       Follow the MCP and Context7 logs (Ctrl-C to quit)

One service at a time
  make start-searxng   make start-mcp   make start-context7
  make stop-searxng    make stop-mcp    make stop-context7
  make logs-searxng

Troubleshooting
  make check-engines   Sends one test search to every SearXNG engine. Uses free-engine
                       quota, never paid credits; asks before running.

status and usage are free: they never search or use credits.
Logs: ~/Library/Logs/web-fetch-mcp/
EOF
}

main() {
  local cmd="${1:-help}"
  [ $# -gt 0 ] && shift
  case "$cmd" in help | usage | logs-searxng | check-engines) ;; *) load_settings ;; esac
  case "$cmd" in
    help) cmd_help ;;
    start) cmd_start ;;
    stop) cmd_stop ;;
    restart) cmd_stop && cmd_start ;;
    status) cmd_status ;;
    usage) cmd_usage ;;
    logs) cmd_logs ;;
    logs-searxng) cmd_logs_searxng ;;
    check-engines) cmd_check_engines "$@" ;;
    start-searxng) start_searxng ;;
    start-mcp) start_mcp ;;
    start-context7) start_context7 ;;
    stop-searxng) stop_searxng ;;
    stop-mcp) stop_mcp ;;
    stop-context7) stop_context7 ;;
    *) printf 'unknown command: %s (see: make help)\n' "$cmd" >&2; return 2 ;;
  esac
}

# Run only when executed, so tests can source the functions.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
