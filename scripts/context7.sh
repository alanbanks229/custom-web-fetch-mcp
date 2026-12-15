#!/bin/sh
# Starts the Context7 proxy (Caddyfile). Fails closed: without a valid
# API_KEY the proxy would either reject everyone or, worse, match an empty key.
set -eu
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "context7: .env not found" >&2
  exit 1
fi

# Export everything in .env so Caddy actually receives the values.
set -a
. ./.env
set +a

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

if [ -z "${CONTEXT7_API_KEY:-}" ]; then
  echo "context7: CONTEXT7_API_KEY is not set in .env" >&2
  exit 1
fi

exec caddy run --config ./Caddyfile --adapter caddyfile
