#!/usr/bin/env bash
# Operator commands for the optional, loopback-only SearXNG backend of web_search.
# Usage: bash scripts/search.sh <setup|up|down|status|logs|engines|update <tag>|rollback>
# Compatible with the bash 3.2 that ships with macOS. Never reads the repository-root .env
# and never prints SEARXNG_SECRET. See docs/web-search/03-searxng-deployment.md.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEPLOY_DIR="$REPO_ROOT/deploy/searxng"
IMAGE_ENV="$DEPLOY_DIR/image.env"
IMAGE_ENV_PREVIOUS="$DEPLOY_DIR/image.env.previous"
SECRET_ENV="$DEPLOY_DIR/.env"
SETTINGS="$DEPLOY_DIR/settings.yml"
CONTAINER="web-fetch-mcp-searxng"
CANARY="web-fetch-mcp-searxng-canary"
BASE_URL="http://127.0.0.1:3003"
CANARY_URL="http://127.0.0.1:3004"
TAG_PATTERN='^[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}-[0-9a-f]{7,40}$'

say() { printf '%s\n' "$*"; }
fail() { printf 'search: %s\n' "$*" >&2; exit 1; }

require_docker() {
  command -v docker >/dev/null 2>&1 || fail "docker is not installed or not on PATH."
  docker compose version >/dev/null 2>&1 || fail "docker compose (v2) is not available."
  docker info >/dev/null 2>&1 || fail "the Docker daemon is not answering. Start Docker Desktop and retry."
}

dc() {
  docker compose --project-directory "$DEPLOY_DIR" --env-file "$IMAGE_ENV" "$@"
}

http_code() {
  # $1 = URL, remaining args passed to curl
  local url="$1"
  shift
  curl -s -m 5 -o /dev/null -w '%{http_code}' "$@" "$url" 2>/dev/null || printf '000'
}

health_status() {
  local out
  if out="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null)"; then
    printf '%s' "$out"
  else
    printf 'absent'
  fi
}

wait_healthy() {
  # $1 = container, $2 = seconds
  local i=0
  while [ "$i" -lt "$2" ]; do
    if [ "$(health_status "$1")" = "healthy" ]; then
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

# Readiness probe as the MCP server sees it: POST format=json without q must give 400 with a JSON body.
json_probe() {
  local base="$1" body code
  body="$(curl -s -m 5 -w '\n%{http_code}' -X POST -d 'format=json' "$base/search" 2>/dev/null || true)"
  code="$(printf '%s' "$body" | tail -n 1)"
  body="$(printf '%s' "$body" | sed '$d')"
  if [ "$code" != "400" ]; then
    printf 'json probe returned HTTP %s (expected 400)' "$code"
    return 1
  fi
  if ! printf '%s' "$body" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s);process.exit(v&&typeof v==="object"?0:1)}catch{process.exit(1)}})'; then
    printf 'json probe returned 400 without a JSON body'
    return 1
  fi
  return 0
}

config_summary() {
  curl -s -m 5 "$1/config" 2>/dev/null | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  try{const c=JSON.parse(s);const on=(c.engines||[]).filter(e=>e.enabled).length;
      console.log("version "+(c.version||"unknown")+", "+on+" engines enabled");}
  catch{console.log("config unavailable");}})' || true
}

cmd_setup() {
  require_docker
  if [ -f "$SECRET_ENV" ]; then
    say "deploy/searxng/.env already exists; leaving it unchanged."
  else
    git -C "$REPO_ROOT" check-ignore -q "$SECRET_ENV" || fail "deploy/searxng/.env is not git-ignored; refusing to create a secret there."
    (umask 077; printf 'SEARXNG_SECRET=%s\n' "$(openssl rand -hex 32)" > "$SECRET_ENV")
    say "Created deploy/searxng/.env (mode 600) with a new SEARXNG_SECRET."
  fi
  # shellcheck disable=SC1090
  local image
  image="$(sed -n 's/^SEARXNG_IMAGE=//p' "$IMAGE_ENV")"
  [ -n "$image" ] || fail "deploy/searxng/image.env has no SEARXNG_IMAGE."
  say "Pulling the pinned image..."
  docker pull -q "$image" >/dev/null
  say "Done. To let the MCP server use it, add to the repository-root .env:"
  say "  WEB_SEARCH_ENABLED=true"
  say "  SEARXNG_BASE_URL=$BASE_URL"
  if ! grep -q '^SEARXNG_CONTACT_URL=' "$SECRET_ENV"; then
    say "Optional: Wikipedia and Wikidata load only with a contact in their User-Agent (Wikimedia policy)."
    say "  Add a reachable contact to deploy/searxng/.env (see deploy/searxng/.env.example), e.g."
    say "  SEARXNG_CONTACT_URL=YourApp/1.0 (you@example.org)"
  fi
  say "Then: npm run search:up"
}

cmd_up() {
  require_docker
  [ -f "$SECRET_ENV" ] || fail "deploy/searxng/.env is missing. Run: npm run search:setup"
  dc config -q
  dc up -d
  if ! wait_healthy "$CONTAINER" 45; then
    say "SearXNG did not become healthy within 45 s."
    cmd_status
    return 1
  fi
  cmd_status
}

cmd_down() {
  require_docker
  dc down
}

cmd_status() {
  require_docker
  local state problem=""
  state="$(health_status "$CONTAINER")"
  if [ "$state" != "healthy" ]; then
    problem="container state is '$state' (expected healthy)"
  elif [ "$(http_code "$BASE_URL/healthz")" != "200" ]; then
    problem="GET /healthz did not return 200"
  else
    local probe_msg
    if ! probe_msg="$(json_probe "$BASE_URL")"; then
      problem="$probe_msg"
    fi
  fi

  if [ -n "$problem" ]; then
    say "SearXNG: NOT READY - $problem"
    if [ "$state" != "absent" ]; then
      say "Last 15 log lines:"
      docker logs --tail 15 "$CONTAINER" 2>&1 | sed 's/^/  /' || true
    fi
    usage_summary || true
    return 1
  fi

  say "SearXNG: ready on $BASE_URL ($(config_summary "$BASE_URL"))"
  usage_summary || true
  return 0
}

# Local-only usage summary for metered providers (never contacts a provider). Added in M2b-T6.
usage_summary() {
  if [ -f "$REPO_ROOT/src/cli/search-usage.ts" ]; then
    (cd "$REPO_ROOT" && node --no-warnings --import tsx src/cli/search-usage.ts summary) || true
  fi
}

cmd_logs() {
  require_docker
  docker logs --tail 100 -f "$CONTAINER"
}

cmd_engines() {
  require_docker
  local include_disabled="false"
  if [ "${1:-}" = "--all" ]; then
    include_disabled="true"
  fi
  if ! json_probe "$BASE_URL" >/dev/null; then
    fail "SearXNG is not ready. Run: npm run search:status"
  fi

  curl -s -m 10 "$BASE_URL/config" | INCLUDE_DISABLED="$include_disabled" BASE_URL="$BASE_URL" REPO_ROOT="$REPO_ROOT" node -e '
const base = process.env.BASE_URL;
const includeDisabled = process.env.INCLUDE_DISABLED === "true";
const queries = { general: "open source software", news: "open source software", it: "http client", science: "information retrieval" };
let s = ""; process.stdin.on("data", d => s += d).on("end", async () => {
  const config = JSON.parse(s);
  const engines = (config.engines || []).filter(e => includeDisabled || e.enabled);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  console.log("Note: each run sends one search request to every engine listed below; they count against each engine quota (e.g. mwmbl 1,000/month).");
  // Record the requests in the engine usage store first, so the server and eval see them.
  const cli = require("path").join(process.env.REPO_ROOT || ".", "src/cli/searxng-engine-usage.ts");
  if (engines.length > 0 && require("fs").existsSync(cli)) {
    try {
      require("child_process").execFileSync(process.execPath, ["--no-warnings", "--import", "tsx", cli, ...engines.flatMap(e => ["--record", e.name + "=1"])],
        { cwd: process.env.REPO_ROOT, stdio: ["ignore", "inherit", "inherit"] });
    } catch { console.log("Warning: these requests could not be recorded in the engine usage store (npm run search:engine-usage)."); }
  }
  const rows = [];
  for (const engine of engines) {
    const category = (engine.categories || []).find(c => queries[c]) || "general";
    const started = Date.now();
    let count = "-", reason = "";
    try {
      const body = new URLSearchParams({ q: queries[category], format: "json", engines: engine.name, locale: "en" });
      const res = await fetch(base + "/search", { method: "POST", body, headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
      const data = await res.json();
      const boxes = (data.infoboxes || []).filter(b => (b.engines || [b.engine]).includes(engine)).length;
      count = String((data.results || []).length) + (boxes ? " +" + boxes + " infobox" : "");
      const un = (data.unresponsive_engines || []).find(u => u[0] === engine.name);
      if (un) reason = String(un[1]);
    } catch (error) { reason = "request failed: " + (error && error.name || "error"); }
    rows.push([engine.name, category, engine.enabled ? "on" : "off", count, String(Date.now() - started) + " ms", reason]);
    await sleep(1000);
  }
  const header = ["engine", "category", "default", "results", "elapsed", "failure"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const line = r => r.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  console.log("Engine check " + new Date().toISOString());
  console.log(line(header));
  for (const r of rows) console.log(line(r));
  try {
    const errs = await (await fetch(base + "/stats/errors", { signal: AbortSignal.timeout(5000) })).json();
    const names = Object.keys(errs || {});
    if (names.length) {
      console.log("\n/stats/errors:");
      for (const name of names) {
        const list = (errs[name] || []).map(e => (e.exception_classname || e.log_message || "error") + " x" + (e.percentage ?? "?") + "%");
        console.log("  " + name + ": " + list.join(", "));
      }
    }
  } catch { console.log("\n/stats/errors unavailable"); }
});'
}

run_canary() {
  # $1 = full image reference
  docker rm -f "$CANARY" >/dev/null 2>&1 || true
  docker run -d --name "$CANARY" \
    --user 977:977 --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --tmpfs /var/cache/searxng:rw,noexec,nosuid,size=64m,uid=977,gid=977 \
    -v "$SETTINGS:/etc/searxng/settings.yml:ro" \
    --cap-drop ALL --security-opt no-new-privileges \
    --memory 512m --cpus 2 --pids-limit 256 \
    -e FORCE_OWNERSHIP=false --env-file "$SECRET_ENV" \
    -p 127.0.0.1:3004:8080 \
    "$1" >/dev/null
}

remove_canary() {
  docker rm -f "$CANARY" >/dev/null 2>&1 || true
}

cmd_update() {
  local tag="${1:-}"
  [ -n "$tag" ] || fail "usage: npm run search:update -- <tag>   (for example 2026.12.12-24d2ed53d)"
  if ! printf '%s' "$tag" | grep -Eq "$TAG_PATTERN"; then
    fail "invalid tag (expected YYYY.M.D-<commit>)."
  fi
  require_docker
  [ -f "$SECRET_ENV" ] || fail "deploy/searxng/.env is missing. Run: npm run search:setup"

  local ref="docker.io/searxng/searxng:$tag"
  say "Pulling $ref ..."
  docker pull -q "$ref" >/dev/null || fail "could not pull $ref"
  local digest
  # Docker lists repo digests with or without the docker.io/ prefix depending on version.
  digest="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$ref" \
    | grep -E '^(docker\.io/)?searxng/searxng@sha256:[0-9a-f]{64}$' | head -n 1 | sed 's/^.*@//' || true)"
  [ -n "$digest" ] || fail "could not read the repo digest of $ref"
  local pinned="docker.io/searxng/searxng:$tag@$digest"

  say "Starting canary on 127.0.0.1:3004 ..."
  run_canary "$pinned" || { remove_canary; fail "canary did not start; nothing changed."; }
  local i=0 ok="false"
  while [ "$i" -lt 45 ]; do
    if [ "$(http_code "$CANARY_URL/healthz")" = "200" ]; then ok="true"; break; fi
    sleep 1; i=$((i + 1))
  done
  if [ "$ok" != "true" ]; then remove_canary; fail "canary /healthz never returned 200; nothing changed."; fi
  local probe_msg
  if ! probe_msg="$(json_probe "$CANARY_URL")"; then remove_canary; fail "canary $probe_msg; nothing changed."; fi
  if ! curl -s -m 20 -X POST -d 'q=http+client&format=json' "$CANARY_URL/search" \
      | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s);process.exit(Array.isArray(v.results)?0:1)}catch{process.exit(1)}})'; then
    remove_canary; fail "canary query did not return JSON with results; nothing changed."
  fi
  remove_canary
  say "Canary passed."

  cp "$IMAGE_ENV" "$IMAGE_ENV_PREVIOUS"
  printf 'SEARXNG_IMAGE=%s\n' "$pinned" > "$IMAGE_ENV"
  dc up -d --force-recreate
  wait_healthy "$CONTAINER" 45 || true
  cmd_status
}

cmd_rollback() {
  require_docker
  [ -f "$IMAGE_ENV_PREVIOUS" ] || fail "no previous image recorded (deploy/searxng/image.env.previous is missing)."
  local swap="$IMAGE_ENV.swap"
  cp "$IMAGE_ENV" "$swap"
  cp "$IMAGE_ENV_PREVIOUS" "$IMAGE_ENV"
  mv "$swap" "$IMAGE_ENV_PREVIOUS"
  dc up -d --force-recreate
  wait_healthy "$CONTAINER" 45 || true
  cmd_status
}

main() {
  local sub="${1:-}"
  [ $# -gt 0 ] && shift
  case "$sub" in
    setup) cmd_setup ;;
    up) cmd_up ;;
    down) cmd_down ;;
    status) cmd_status ;;
    logs) cmd_logs ;;
    engines) cmd_engines "$@" ;;
    update) cmd_update "$@" ;;
    rollback) cmd_rollback ;;
    *) fail "usage: scripts/search.sh <setup|up|down|status|logs|engines [--all]|update <tag>|rollback>" ;;
  esac
}

main "$@"
