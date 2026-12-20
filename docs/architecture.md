# Architecture

How `web-fetch-mcp` works inside: request flow, content handling, and the security model. Tool inputs and outputs are in the [README](../README.md); setup is in [remote-access.md](remote-access.md) and [web_download.md](web_download.md).

## Server Shape

- Express HTTP server using the MCP SDK's stateless Streamable HTTP transport, with JSON responses enabled
- `GET /health`: health check
- `POST /mcp`: MCP endpoint. Each request gets a fresh MCP transport and server instance.
- `GET /downloads/:resourceId`: plain HTTP file download for `web_download` results (not MCP)
- `GET /health/search`: search state, budgets, caches and counters (only when `web_search` is enabled; needs `X-API-Key` when one is set)

Downloaded files live on disk in a content-addressed resource store (`RESOURCE_STORE_DIR`) shared across requests. Downloads still in progress are tracked in memory, so they survive between tool calls but not a server restart.

## Request Flow

### `web_fetch`

1. The client sends a JSON-RPC `tools/call` request to `POST /mcp`.
2. The server applies optional API-key auth and in-memory rate limiting.
3. The URL is validated, and unsupported or unsafe targets are blocked.
4. The fetcher makes the upstream request with timeout, redirect, and size limits.
5. The converter turns supported content into markdown.
6. The markdown is paginated if needed, and metadata is computed over the full result.
7. The tool returns the markdown chunk as MCP text content, plus structured metadata.

### `web_download`

1. The client calls `web_download` through `POST /mcp` (same auth and rate limiting as above).
2. The URL and any caller headers are validated. Calls with the same URL and headers share one download job.
3. A new job checks the URL against SSRF rules and follows redirects manually, revalidating every hop. Caller headers, and the server's `HF_TOKEN` for Hugging Face hosts, go only to the requested origin and are dropped on cross-origin hops.
4. The body streams straight into the resource store and is hashed with sha256 as it's written, so it's never buffered in memory. Nothing is converted. `MAX_DOWNLOAD_BYTES` is enforced both from `Content-Length` and while streaming. A transfer that receives no data for `REQUEST_TIMEOUT_MS` is aborted.
5. The call waits up to `waitSeconds`, then returns either the finished metadata or `state: "downloading"`. In the second case the job keeps running and a repeat call collects it.
6. On completion the tool builds `downloadUrl` from `PUBLIC_BASE_URL`, or from the address the client connected to if that's unset. When `API_KEY` is set, the URL is presigned.
7. The client fetches `GET /downloads/:resourceId`. The server checks the signature or `X-API-Key`, applies a separate rate-limit bucket, validates `resourceId` as a sha256 digest before touching the filesystem, and streams the file with `Range`/`206` support.

## `web_fetch` Content Handling

| Content type | Output |
| --- | --- |
| `text/html`, `application/xhtml+xml` | Cleaned and converted to markdown |
| `text/markdown` | Returned as-is after trimming |
| `text/plain` | Returned under a heading based on the final URL |
| `application/json` | Pretty-printed when parseable, in a fenced code block |
| `application/xml`, `text/xml` | In a fenced code block |

Binary formats (PDFs, images, office documents) are rejected; use `web_download` for those. `web_download` accepts every content type and stores the bytes unchanged. It requests `Accept-Encoding: identity`, so the cached file is exactly what the upstream serves.

HTML conversion uses Cheerio for parsing and Turndown with GFM support. The converter:

- removes scripts, styles, noscript blocks, iframes, forms, media tags, hidden nodes, and optionally images
- with `extractMain`, also removes nav, sidebars, footers, breadcrumbs, share blocks, and cookie banners
- picks the content root from `selector` if given, otherwise `main`, `article`, `[role="main"]`, or `body`
- takes the title from metadata, `<title>`, or the first `<h1>`
- rewrites relative links against the final URL when `includeLinks` is on
- keeps headings, lists, links, fenced code blocks, and GFM tables

Pagination splits on markdown block boundaries (headings, code fences, blank lines), so a chunk never ends mid-structure. The default chunk size is `DEFAULT_OUTPUT_CHARS`, and callers can request up to `MAX_OUTPUT_CHARS`.

## Security Model

Fetching (both tools):

- only `http://` and `https://` URLs; URLs with embedded credentials are rejected
- localhost and private/reserved IPv4 and IPv6 ranges are blocked, in every spelling (numeric and hex IPv4 forms, IPv4-mapped/translated and NAT64 IPv6, trailing-dot names). IPv6 is allowed only in global unicast `2000::/3` minus reserved blocks; anything unparseable is refused. This machine's own interface addresses and the subnets they sit on (for example its public IPv6 /64, which reaches the laptop and other LAN devices) are refused too.
- addresses are checked twice: before the request (name and DNS records) and again at connect time, for every address the connection resolves to and for the connected peer, before any HTTP bytes are sent. A name that resolves differently between the check and the connection (DNS rebinding) is refused.
- every redirect target goes through both checks before it's followed; `web_fetch` and `web_download` share the same checks
- unread response bodies are cancelled so a slow upstream can't hold a connection open
- timeouts and size caps are enforced; a per-request timeout can only shorten the server's
- `web_fetch` and `web_search` page reads honour robots.txt (RFC 9309, `RESPECT_ROBOTS_TXT`, default on) for the first URL and every redirect hop. robots.txt is fetched through the same guarded path and cached per origin (24 h; 5 min when unreachable, which disallows everything). A file with more than 10,000 rules (or 1,000 wildcard rules) for this server also disallows everything. A refusal is `ACCESS_DENIED` with `details: "robots_txt"`; in `web_search` the source keeps its search-engine snippet with `failure: "robots_disallowed"`. `web_download` does not check robots.txt.

Downloads, additionally:

- a rejected or failed download leaves no partial file behind
- `HF_TOKEN` is sent only when the requested host is `huggingface.co`/`hf.co` or a subdomain
- caller-supplied headers, including `Authorization`, are dropped on any cross-origin redirect (for example to Hugging Face's presigned CDN). `Host` and hop-by-hop headers can't be set.
- header values are never logged (only names), and URLs are logged without their query string
- suggested filenames are reduced to `[A-Za-z0-9._-]` with no leading `.` or `-`, so a hostile `Content-Disposition` can't traverse paths or inject into the `curl` command the agent runs
- `GET /downloads/:resourceId` accepts only a 64-character lowercase sha256 id, checked before any path is built
- presigned links are an HMAC-SHA256 (keyed by `API_KEY`) over the resource id and an expiry equal to the cached file's. A link works for that one file, and only until it expires.

Server:

- `X-API-Key` auth, also accepted by `GET /downloads/:resourceId`, compared in constant time. The server refuses to start when `HOST` is not loopback and `API_KEY` is unset, or when `API_KEY` is shorter than 16 characters or the `.env.example` placeholder. There is no override.
- in-memory rate limiting per client IP (the TCP peer address; `X-Forwarded-For` is ignored), with separate buckets for `POST /mcp` and `GET /downloads`
- optional host-header allowlist (`ALLOWED_HOSTS`)

## `web_search` (optional)

Enabled with `WEB_SEARCH_ENABLED=true`; listed only while a search backend is usable. One search runs: query normalisation and the outbound privacy guard → intent classification → provider routing (local SearXNG, optional Brave/Exa/Tavily through a usage ledger that reserves budget before every metered request) → candidate fusion and the candidate URL policy → page reading through the shared, SSRF-guarded document service (robots.txt, the candidate URL policy on every redirect hop, per-host limits, a 10-minute page cache) → document dedupe → chunking, BM25 and evidence selection → packing to a token budget. Usage and routing: [web_search.md](web_search.md); operations: [web_search-operations.md](web_search-operations.md).

## Operational Notes

- Rate limiting is local to each server instance and isn't shared across replicas.
- `web_search` caches and counters are per process; the metered-provider usage ledger and the SearXNG engine-quota store are SQLite files under `~/.local/state/web-fetch-mcp/`, shared by every process on the machine.
- `web_fetch` is stateless and scales horizontally. `web_download` jobs and the resource store are local to one instance, so replicas would need sticky routing or a shared store.
- The resource store is swept for expired entries at startup and after each download. Orphaned partial files from a crash are removed once they're older than `RESOURCE_TTL_MS`.
