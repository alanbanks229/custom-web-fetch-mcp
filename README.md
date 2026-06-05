# web-fetch-mcp

`web-fetch-mcp` is a standalone HTTP Model Context Protocol server that fetches web pages and returns cleaned markdown plus structured metadata to MCP-compatible clients.

## What It Does

- Exposes one MCP tool: `web_fetch`
- Fetches `http://` and `https://` URLs over Streamable HTTP
- Converts HTML/XHTML to cleaned markdown
- Passes through plain text and wraps JSON/XML in fenced code blocks
- Auto-chunks oversized markdown responses and reports pagination metadata
- Supports selector-based extraction plus link/image output controls
- Adds SSRF protection, redirect validation, timeout limits, size limits, optional API-key auth, and per-instance rate limiting

## Requirements

- Node.js `24.x` or later
- npm `11.x` or later

## Quickstart

Install dependencies and copy the sample environment file:

```bash
npm install
cp .env.example .env
```

Start the server locally:

```bash
npm run dev
```

Verify the health endpoint:

```bash
curl http://localhost:3000/health
```

Call `web_fetch` directly:

```bash
curl -X POST http://localhost:3000/mcp \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": {
      "name": "web_fetch",
      "arguments": {
        "url": "https://example.com"
      }
    },
    "id": 1
  }'
```

Print only the markdown chunk:

```bash
curl -sS -X POST http://localhost:3000/mcp \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": {
      "name": "web_fetch",
      "arguments": {
        "url": "https://example.com"
      }
    },
    "id": 2
  }' | jq -r '.result.content[0].text'
```

## Tool Contract

`web_fetch`

- Input:

```json
{
  "url": "https://...",
  "chunk": 0,
  "chunkSize": 15000,
  "selector": "#main-content",
  "extractMain": true,
  "includeLinks": true,
  "includeImages": false,
  "timeoutMs": 5000
}
```

- Output:
  - `content[0].text`: cleaned markdown for the requested chunk
  - `structuredContent.metadata`: final URL, content type, HTTP status, byte count, markdown size, and estimated tokens
  - `structuredContent.pagination`: present when the converted markdown spans multiple chunks
- Current behavior: returns raw fetched content only; it does not summarize

## Configuration

Runtime configuration lives in `.env`. The supported variables are documented in [`.env.example`](.env.example).

## Scripts

```bash
npm run dev
npm run build
npm start
npm test
```

## Docs

- [docs/how-it-works.md](docs/how-it-works.md): request flow, supported content types, and security model
- [docs/remote-access.md](docs/remote-access.md): connect other machines, VMs, Claude Code, or Codex
- [docs/sample-requests.md](docs/sample-requests.md): copy-paste MCP requests and markdown inspection examples
- [docs/roadmap.md](docs/roadmap.md): possible future improvements

## Notes

- The server is HTTP-only. Use a reverse proxy if you need HTTPS.
- The MCP POST endpoint expects `Accept: application/json, text/event-stream`.
- Integration tests open local HTTP listeners. In restricted sandboxes, they may require elevated permissions.
