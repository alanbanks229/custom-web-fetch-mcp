# Roadmap

This document lists possible future improvements for `web-fetch-mcp`. None of the items below are part of the current runtime behavior unless explicitly implemented in code.

## 1. Add `detail` Modes to `web_fetch`

Why:

- users naturally expect short, medium, or full output options
- the current tool always returns the full cleaned markdown

Possible future input:

```json
{
  "url": "https://example.com",
  "detail": "full"
}
```

Possible modes:

- `full`: current behavior
- `medium`: same structure, but more aggressive clipping of boilerplate
- `brief`: title, major headings, and a smaller excerpt budget

## 2. Return Fetch Metadata

Potential additions:

- original URL
- final URL after redirects
- page title
- content type
- upstream HTTP status
- fetch timestamp

This could be returned as an extra content item or embedded in a small metadata block.

## 3. Add Output Format Options

Possible future input:

```json
{
  "url": "https://example.com",
  "format": "markdown"
}
```

Potential values:

- `markdown`
- `text`
- `html`
- `json`

## 4. Improve Main-Content Extraction

Possible improvements:

- content-density scoring
- stronger article detection
- better preservation of code example wrappers
- better handling for tables, captions, and definition lists

## 5. Add Summarization as a Separate Tool

Current state:

- `web_fetch` does not summarize
- it only returns fetched content as markdown

If summarization is added later, a better design would be a separate tool, for example `web_fetch_summarize`, so `web_fetch` remains predictable as raw retrieval.

Possible future inputs for a separate summarization tool:

- `url`
- `summary_style`
- `max_points`

## 6. Add Multi-URL Fetch Support

Possible future tool:

- `web_fetch_many`

Possible future input:

```json
{
  "urls": [
    "https://example.com/a",
    "https://example.com/b"
  ]
}
```

> **Status (web_search release):** items 7 and 9 are partly done for `web_search` (in-memory search caches, per-search request ids and stage timings, counters on `/health/search`); `web_fetch` itself is unchanged.

## 7. Add Response Caching

Possible direction:

- in-memory LRU cache with TTL
- cache successful text-like responses
- optional shared cache such as Redis for multi-instance deployments

## 8. Improve Abuse Controls

Possible additions:

- distributed rate limiting
- per-API-key quotas
- concurrency limits
- destination allowlists and denylists
- optional robots.txt policy controls

## 9. Add Structured Logging and Metrics

Possible additions:

- structured JSON logs
- request IDs
- per-stage timing
- counters for success, timeout, size-limit, SSRF-block, and upstream-error cases
- Prometheus metrics endpoint

## 10. Add More Extraction Controls

Possible future inputs:

- `selector`
- `max_chars`
- `include_links`
- `include_code_blocks`
- `include_tables`

## 11. Improve Deployment Story

Possible additions:

- Dockerfile
- docker-compose example
- Nginx or Caddy reverse-proxy examples
- HTTPS deployment guidance
- container readiness guidance

## 12. Expand Test Coverage

Good future tests:

- malformed HTML
- uncommon character encodings
- redirect loops
- link-normalization edge cases
- JSON/XML output edge cases
- large tables and large code blocks
- concurrent auth and rate-limit scenarios

## Recommended Next Step

If one feature is added next, the highest-value option is:

1. add a `detail` parameter to `web_fetch`
