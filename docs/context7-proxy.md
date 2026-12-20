# Context7 Proxy

This project includes a local Caddy reverse proxy that makes the hosted Context7 MCP server available on port `3002`, injecting your Context7 API key so clients don't need it.

## Port Map

| Port | What | How to start |
|------|------|--------------|
| `3001` | `web-fetch-mcp` server (this project) | `npm run dev` or `npm start` |
| `3002` | Caddy proxy → `mcp.context7.com` | `npm run context7` |
| `3003` | SearXNG for `web_search` (loopback only; optional) | `npm run search:up` |
| `3004` | Temporary SearXNG canary during `npm run search:update` (loopback only) | started and removed by the update command |

## Request flow

```
MCP client (sends X-API-Key: <API_KEY>)
    │
    │  HTTP  <laptop>:3002
    ▼
  Caddy (Caddyfile)
    │  rejects the request (401) unless X-API-Key matches API_KEY
    │  removes X-API-Key
    │  adds header: CONTEXT7_API_KEY: <value from .env>
    │  sets Host: mcp.context7.com
    │
    │  HTTPS  mcp.context7.com
    ▼
  Context7 MCP service
```

## Setup

1. In `.env`, set both keys. `API_KEY` is the same key `web-fetch-mcp` uses:

   ```dotenv
   API_KEY=<openssl rand -hex 32>
   CONTEXT7_API_KEY=your-context7-api-key
   ```

2. Start the proxy:

   ```bash
   make start-context7     # in the background, logging to ~/Library/Logs/web-fetch-mcp/context7.log
   npm run context7        # or in the foreground
   ```

   `make start` also starts it together with the other services. `scripts/context7.sh` reads `API_KEY` and `CONTEXT7_API_KEY` from `.env` (as data; the file is never executed) and refuses to start if `API_KEY` is missing, shorter than 16 characters (letters, digits, `-`, `_`), the `.env.example` placeholder, or if `CONTEXT7_API_KEY` is missing. Caddy logs `server running` when ready. The `HTTP/2 skipped` and `HTTP/3 skipped` warnings are expected for a plain-HTTP listener.

3. Point an MCP client at the proxy, sending the API key:

   ```bash
   claude mcp add --transport http --scope user \
     --header "X-API-Key: <api-key>" \
     context7 http://localhost:3002/mcp
   ```

   From another machine, use the laptop's LAN address instead of `localhost` (see [context7.md](../context7.md)).

## Notes

- The proxy listens on all interfaces, so other machines on the same network can reach it; the `X-API-Key` check is what keeps them out. The key is never forwarded to Context7 and is removed from Caddy's access log.
- Caddy's admin API is turned off (`admin off`): it would otherwise serve the running config, including the injected Context7 key, to any local process. To change the config, stop and restart the proxy.
- `3002` was chosen to avoid colliding with the `web-fetch-mcp` server on `3001`.
- To stop the proxy, run `make stop-context7` (or `make stop` for everything), or press `Ctrl+C` in the terminal running `npm run context7`. `make` stops only the Caddy started from this checkout.
