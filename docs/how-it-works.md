# How It Works

This document describes the current runtime behavior of `web-fetch-mcp`.

## Server Shape

- HTTP server built with Express and the MCP SDK
- health endpoint at `GET /health`
- MCP endpoint at `POST /mcp`
- stateless Streamable HTTP transport with JSON responses enabled

The server creates a fresh MCP transport and server instance for each incoming `POST /mcp` request.

## Tool Surface

The server currently exposes one tool:

- `web_fetch`

Input:

```json
{
  "url": "https://example.com",
  "chunk": 0,
  "chunkSize": 15000,
  "selector": "#main-content",
  "extractMain": true,
  "includeLinks": true,
  "includeImages": false,
  "timeoutMs": 5000
}
```

Output:

- `content[0].text`: cleaned markdown for the requested chunk
- `structuredContent.metadata`: original URL, final URL, content type, content kind, HTTP status, byte count, markdown size, and estimated token count
- `structuredContent.pagination`: present when the converted markdown spans multiple chunks

Current behavior:

- fetches and converts content
- auto-chunks oversized markdown responses
- supports selector-based extraction and link/image controls
- does not summarize
- does not support `detail`, `format`, or multi-URL input

## Request Flow

1. The client sends a JSON-RPC `tools/call` request to `POST /mcp`
2. The server applies optional API-key auth and in-memory rate limiting
3. `web_fetch` validates the URL and blocks unsupported or unsafe targets
4. The fetcher performs the upstream request with timeout, redirect, and size controls
5. The converter transforms supported content into markdown
6. The service paginates markdown when needed and computes response metadata
7. The tool returns markdown as MCP text content plus structured metadata

## Supported Content Types

Accepted content:

- `text/html`
- `application/xhtml+xml`
- `text/markdown`
- `text/plain`
- `application/json`
- `application/xml`
- `text/xml`

Current output behavior:

- HTML/XHTML: cleaned and converted to markdown
- Markdown: returned as-is after trimming
- Plain text: returned under a heading based on the final URL
- JSON: pretty-printed when parseable, then returned in fenced code blocks
- XML: returned in fenced code blocks

Rejected content:

- binary formats such as PDFs, images, and office documents

## HTML Conversion Rules

HTML conversion uses Cheerio for parsing and Turndown with GFM support for markdown generation.

The converter currently:

- removes scripts, styles, noscript blocks, iframes, forms, media tags, hidden nodes, and optionally images
- removes common clutter such as nav, sidebar, footer, breadcrumbs, share blocks, and cookie banners when `extractMain` is enabled
- chooses a main content root from `main`, `article`, `[role="main"]`, or `body` unless a CSS `selector` is provided
- extracts a title from metadata, `<title>`, or the first `<h1>`
- rewrites relative links against the final resolved URL when `includeLinks` is enabled
- can preserve images as markdown image text when `includeImages` is enabled
- preserves headings, lists, links, fenced code blocks, and GFM table support where applicable

## Pagination And Metadata

- default chunk size is controlled by `DEFAULT_OUTPUT_CHARS`
- callers can request later chunks with `chunk`
- callers can lower the chunk size per request, up to `MAX_OUTPUT_CHARS`
- pagination metadata includes `chunk`, `chunkSize`, `totalChunks`, `hasNext`, and `hasPrevious`
- metadata is computed over the full converted markdown, not just the returned chunk

## Security Model

The fetch path is designed to reduce obvious misuse:

- only `http://` and `https://` URLs are allowed
- URLs with embedded credentials are rejected
- localhost and private/reserved IPv4 and IPv6 ranges are blocked
- each redirect target is revalidated before following it
- request timeout is enforced
- response size is capped
- per-request timeout can only shorten the configured server timeout

Server-side protections:

- optional `X-API-Key` authentication
- per-instance in-memory rate limiting by client IP
- optional host-header allowlist through the MCP Express helper configuration

## Operational Notes

- the server is HTTP-only; use a reverse proxy if you need HTTPS
- rate limiting is local to each server instance and is not shared across replicas
- because the server is stateless, horizontal scaling is straightforward as long as upstream auth and rate limiting are handled appropriately

## Testing

Current automated coverage includes:

- tool registration and MCP endpoint behavior
- successful HTML fetch, markdown conversion, and structured metadata
- automatic chunking and later chunk retrieval
- selector extraction and typed tool errors
- unsupported content rejection
- max-size enforcement
- API-key auth
- rate limiting
- URL validation and SSRF checks
