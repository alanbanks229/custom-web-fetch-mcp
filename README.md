# web-fetch-mcp

`web-fetch-mcp` is a standalone HTTP Model Context Protocol server that fetches web pages and returns cleaned markdown plus structured metadata to MCP-compatible clients. It can also download large or binary files (e.g. Hugging Face model weights) for a client machine that has no internet access of its own.

## What It Does

- Exposes three MCP tools, plus an optional fourth:
  - `web_search` (optional, off by default): search the public web through a local SearXNG and, optionally, credit-metered providers kept within their free allowances; returns cited evidence passages from the pages it read. See [docs/web_search.md](docs/web_search.md)
  - `web_fetch`: fetch a page and return cleaned markdown inline
  - `web_download`: stream a file of any size or type into this server's cache, and return a `downloadUrl` plus a ready-to-run `curl` command the calling agent uses to save the file on its own machine
  - `web_resource_read`: read a cached file back inline (JSON Pointer, text chunks, or base64 byte ranges)
- Serves cached files over plain HTTP at `GET /downloads/:resourceId`, with resumable `Range` support and expiring presigned links
- Fetches `http://` and `https://` URLs over Streamable HTTP
- Converts HTML/XHTML to cleaned markdown
- Passes through plain text and wraps JSON/XML in fenced code blocks
- Auto-chunks oversized markdown responses and reports pagination metadata
- Supports selector-based extraction plus link/image output controls
- Adds SSRF protection, redirect validation (on every hop, for downloads too), timeout limits, size limits, optional API-key auth, and per-instance rate limiting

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

`web_search` (when enabled)

- Input: `query`, plus optional `mode`, `category`, `freshness`, `includeDomains`, `excludeDomains`, `alternateQueries`, `tokenBudget`, …
- Output: `sources` (S1, S2, …), verbatim `evidence` passages to cite as [S1], `status`, `diagnostics` and `budget`; all text is marked untrusted web content
- Full contract, provider routing and operations: [docs/web_search.md](docs/web_search.md)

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

`web_download`

- Input: `url`, plus optional `headers` (sent only to that URL's origin), `filename`, and `waitSeconds` (default 240)
- Output: `state: "downloading"` with `progress` (call again with the same arguments), or `state: "complete"` with `downloadUrl`, `saveCommand`, `sha256`, and the file's metadata
- The file is cached on the server; the calling agent pulls it with `saveCommand`. Full workflow and output shape: [docs/web_download.md](docs/web_download.md)

`web_resource_read`

- Input: `resourceId` from `web_download`, plus one of `jsonPointer`, `chunk`/`chunkSize`, or `offset`/`length` (with `encoding: "base64"` for binary)
- Output: `content` plus the cached file's metadata and `pagination` or `range` details
- For moderately sized text or JSON; large or binary files belong on disk via `saveCommand`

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

- [docs/web_search.md](docs/web_search.md): the optional `web_search` tool: setup, providers, monitoring, upgrades and rollback
- [docs/remote-access.md](docs/remote-access.md): run the server on one machine and connect Claude Code, Codex, or a VM from another
- [docs/web_download.md](docs/web_download.md): get large files (e.g. model weights) onto an offline machine with `web_download`
- [docs/architecture.md](docs/architecture.md): request flow, content handling, and security model
- [docs/sample-requests.md](docs/sample-requests.md): copy-paste MCP requests for inspecting `web_fetch` output
- [docs/context7-proxy.md](docs/context7-proxy.md): local Caddy proxy for the Context7 MCP service
- [docs/roadmap.md](docs/roadmap.md): possible future improvements

## Notes

- The MCP POST endpoint expects `Accept: application/json, text/event-stream`.
- `web_fetch` (and `web_search` page reading) respect robots.txt: a disallowed page returns `ACCESS_DENIED` (`details: robots_txt`); an unreachable robots.txt or one that redirects somewhere this server does not follow counts as disallowed for 5 minutes. `RESPECT_ROBOTS_TXT=false` turns this off.
- Integration tests open local HTTP listeners. In restricted sandboxes, they may require elevated permissions.
