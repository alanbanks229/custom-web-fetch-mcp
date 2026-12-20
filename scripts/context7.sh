#!/bin/sh
# Starts the Context7 proxy (Caddyfile). Fails closed: without a valid
# API_KEY the proxy would either reject everyone or, worse, match an empty key.
set -eu
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "context7: .env not found" >&2
  exit 1
fi

# Never trace the lines below: they handle secrets.
case $- in *x*) set +x ;; esac

# Read only the two values Caddy needs. .env is data: it is never sourced or executed.
# Like dotenv: a quoted value ends at its closing quote; an unquoted one loses an inline
# " # comment"; surrounding whitespace is trimmed.
env_value() {
  v="$(sed -n "s/^$1=//p" .env | tail -n 1 | tr -d '\r')"
  v="${v#"${v%%[![:space:]]*}"}"
  case "$v" in
    \"*) v="${v#\"}"; v="${v%%\"*}" ;;
    \'*) v="${v#\'}"; v="${v%%\'*}" ;;
    *) v="${v%%[[:space:]]#*}" ;;
  esac
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  printf '%s' "$v"
}
API_KEY="$(env_value API_KEY)"
CONTEXT7_API_KEY="$(env_value CONTEXT7_API_KEY)"
export API_KEY CONTEXT7_API_KEY

# Whole-string check (grep would accept a multi-line value if any line
# matched); Caddy substitutes the value into the Caddyfile before parsing, so
# anything but these characters could change the matcher, e.g. into a wildcard.
case "${API_KEY:-}" in
  '' | *[!A-Za-z0-9_-]* | your-secure-random-api-key-here) api_key_ok=no ;;
  *) api_key_ok=yes ;;
esac
if [ "$api_key_ok" != yes ] || [ "${#API_KEY}" -lt 16 ]; then
  echo "context7: API_KEY in .env must be a random secret of at least 16 letters, digits, '-' or '_' (openssl rand -hex 32)" >&2
  exit 1
fi

# Also substituted into the Caddyfile, so the same whole-string character check applies.
case "${CONTEXT7_API_KEY:-}" in
  '') echo "context7: CONTEXT7_API_KEY is not set in .env" >&2; exit 1 ;;
  *[!A-Za-z0-9_-]*) echo "context7: CONTEXT7_API_KEY in .env may contain only letters, digits, '-' and '_' (check for stray spaces or quotes)" >&2; exit 1 ;;
esac

exec caddy run --config ./Caddyfile --adapter caddyfile
