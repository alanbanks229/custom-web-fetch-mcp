# Remote Access Guide

This guide shows how to run `web-fetch-mcp` on one machine and connect to it from another machine, VM, or remote MCP client.

## Basic Model

- Machine A runs `web-fetch-mcp`
- Machine B runs an MCP client
- Machine B reaches Machine A at:

```text
http://<server-ip>:3000/mcp
```

Important:

- `localhost` only works on the same machine
- for another machine or VM, use the server machine's reachable IP address or hostname

## 1. Configure the Server

Copy the sample environment file:

```bash
cp .env.example .env
```

Typical LAN-friendly settings:

```dotenv
HOST=0.0.0.0
PORT=3000
LOG_LEVEL=info
REQUEST_TIMEOUT_MS=30000
MAX_FETCH_BYTES=10485760
MAX_REDIRECTS=5
DEFAULT_OUTPUT_CHARS=15000
MAX_OUTPUT_CHARS=50000
USER_AGENT=web-fetch-mcp/1.0
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=60
API_KEY=replace-with-a-long-random-shared-secret
CORS_ORIGIN=
ALLOWED_HOSTS=
```

Notes:

- `HOST=0.0.0.0` exposes the service on the machine's network interfaces
- `API_KEY` is recommended if the server is reachable by other machines
- `ALLOWED_HOSTS` is optional and can be used to tighten host-header validation

## 2. Start the Server

Development:

```bash
npm install
npm run dev
```

Production-style:

```bash
npm install
npm run build
npm start
```

## 3. Find the Server Address

Examples for the server machine:

macOS:

```bash
ipconfig getifaddr en0
```

Linux:

```bash
hostname -I
```

Once you know the server address, the MCP endpoint becomes:

```text
http://<server-ip>:3001/mcp
```

## 4. Verify Connectivity

From the client machine:

```bash
curl http://<server-ip>:3001/health
```

Then test the MCP endpoint:

```bash
curl -X POST http://<server-ip>:3001/mcp \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/list",
    "params": {},
    "id": 1
  }'
```

If API-key auth is disabled, omit the `X-API-Key` header.

## 5. Connect a Client

### Claude Code

Add the remote server:

```bash
claude mcp add --transport http web-fetch http://<server-ip>:3001/mcp
```

With API key:

```bash
claude mcp add --transport http \
  --header "X-API-Key: <api-key>" \
  web-fetch http://<server-ip>:3001/mcp
```

Useful commands:

```bash
claude mcp list
claude mcp get web-fetch
```

### Codex

Add this to `~/.codex/config.toml` or `.codex/config.toml`:

```toml
[mcp_servers.web_fetch]
url = "http://<server-ip>:3001/mcp"
startup_timeout_sec = 10
tool_timeout_sec = 60
enabled = true
```

With API key:

```toml
[mcp_servers.web_fetch]
url = "http://<server-ip>:3001/mcp"
env_http_headers = { "X-API-Key" = "WEB_FETCH_MCP_API_KEY" }
startup_timeout_sec = 10
tool_timeout_sec = 60
enabled = true
```

Then set the environment variable on the Codex machine:

```bash
export WEB_FETCH_MCP_API_KEY=<api-key>
```

## 6. VM Notes

If the client runs inside a VM:

- bridged networking is the simplest setup
- with NAT, you may need port forwarding or an additional host-accessible adapter
- if the server runs on the host machine, the VM still needs a valid route to the host IP and port

Practical rule:

- if the VM cannot `curl http://<server-ip>:3001/health`, it will not be able to use the MCP server

## Troubleshooting

### Another machine cannot connect

Check:

- `HOST` is `0.0.0.0`, not `127.0.0.1`
- local firewall rules allow inbound TCP `3001`
- both machines are on the same network or have a valid route between them
- guest Wi-Fi or AP isolation is not blocking device-to-device traffic

### Requests return `401`

Check:

- the client is sending `X-API-Key`
- the value matches the server `API_KEY`

### Manual MCP requests return `406`

Include this header:

```text
Accept: application/json, text/event-stream
```

### Public internet exposure

Do not expose plain HTTP directly to the internet.

Use:

- HTTPS termination at a reverse proxy
- authentication
- firewall rules or network restrictions

## Reference

The client examples above are patterned after the public MCP documentation for Claude Code and Codex:

- https://code.claude.com/docs/en/mcp
- https://developers.openai.com/codex/mcp/
