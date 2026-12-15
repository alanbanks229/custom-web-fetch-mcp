# Running Context7 via Caddy

Context7 is an MCP service that fetches current documentation for libraries and frameworks.

## Running on Port 3002

Start the proxy with the npm script:

```bash
npm run context7
```

This starts Caddy on port 3002 and proxies requests coming to this local laptop to the hosted Context7 MCP service.

## Running in the Background

To keep it running in the background:

```bash
npm run context7 &
```

## Remote Access on Your Wi-Fi Network

Other laptops on the same network should point at (pseudocode):

```json
    "mcpServers": {
      "context7-local": {
        "url": "http://192.168.1.136:3002/mcp",
        "headers": { "X-API-Key": "<API_KEY from the laptop's .env>" }
      }
    }
```

The remote client does not need the Context7 API key (Caddy injects it upstream), but it must send the server's `API_KEY` as `X-API-Key`; requests without it get `401`.

## Find Your Laptop IP

macOS:
```bash
ipconfig getifaddr en0
```

Linux:
```bash
hostname -I
```

## Test Connectivity from Another Machine

Context7 does not expose a `/health` endpoint. Test the MCP endpoint directly:

```bash
curl -i -N -X POST http://192.168.1.136:3002/mcp \
  -H 'X-API-Key: <api-key>' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H 'MCP-Protocol-Version: 2025-06-18' \
  -d '{
    "jsonrpc":"2.0",
    "id":1,
    "method":"initialize",
    "params":{
      "protocolVersion":"2025-06-18",
      "capabilities":{},
      "clientInfo":{"name":"curl","version":"0.1"}
    }
  }'
```

## Add to Claude Code on Remote Machine

```bash
claude mcp add --transport http --scope user \
  --header "X-API-Key: <api-key>" \
  context7 http://<your-laptop-ip>:3002/mcp
```

Or add to `~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "context7-local": {
      "url": "http://<your-laptop-ip>:3002/mcp",
      "headers": { "X-API-Key": "<api-key>" }
    }
  }
}
```

## Firewall Notes

- Ensure port 3002 is allowed through your firewall
- Caddy listens on `:3002`, which accepts connections on all interfaces; only requests with the right `X-API-Key` are proxied
- Both machines must be on the same network or have a valid route between them

## Stopping the Server

If running in the background, find the process:

```bash
lsof -i :3002
```

Then kill it:

```bash
kill <PID>
```

Or use:

```bash
pkill -f "caddy run --config ./Caddyfile"
```
