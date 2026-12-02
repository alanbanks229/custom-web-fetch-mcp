# Context7 Proxy

This project includes a local Caddy reverse proxy that makes the Context7 MCP server available on `localhost:3002`.

## Port Map

| Port | What | How to start |
|------|------|--------------|
| `3001` | `web-fetch-mcp` server (this project) | `npm run dev` or `npm start` |
| `3002` | Caddy proxy → `mcp.context7.com` | `npm run context7` |

## Why a local proxy?

Context7 is a remote MCP service that requires an API key. Clients that cannot inject custom headers (or where you do not want to embed the key in every client config) can instead talk to `localhost:3002` — Caddy injects the key transparently on every request.

## Request flow

```
MCP client
    │
    │  HTTP  localhost:3002
    ▼
  Caddy (Caddyfile)
    │  adds header: CONTEXT7_API_KEY: <value from .env>
    │  sets Host: mcp.context7.com
    │
    │  HTTPS  mcp.context7.com
    ▼
  Context7 MCP service
```

## Setup

1. Add your Context7 API key to `.env`:

   ```dotenv
   CONTEXT7_API_KEY=your-context7-api-key
   ```

2. Start the proxy:

   ```bash
   npm run context7
   ```

   Caddy will log `server running` when ready. The two `HTTP/2 skipped` and `HTTP/3 skipped` warnings are expected — the local listener is plain HTTP, which is fine for loopback traffic.

3. Point an MCP client at the local proxy:

   ```bash
   claude mcp add --transport http context7 http://localhost:3002/mcp
   ```

   No `X-API-Key` header is needed from the client — Caddy adds it.

## Notes

- The proxy only listens on `localhost`, so it is not reachable from other machines.
- `3002` was chosen to avoid colliding with the `web-fetch-mcp` server on `3001`.
- To stop the proxy, press `Ctrl+C` in the terminal running `npm run context7`.
