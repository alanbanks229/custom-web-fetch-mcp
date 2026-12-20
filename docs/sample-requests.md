# Sample Requests

This file contains copy-paste requests you can run directly against `web-fetch-mcp` to inspect both the markdown output and the structured metadata.

These examples assume:

- local MCP endpoint: `http://localhost:3000/mcp`
- local health endpoint: `http://localhost:3000/health`
- tool name: `web_fetch`

Important:

- `web_fetch` returns cleaned markdown in `result.content[0].text`
- machine-readable metadata lives in `result.structuredContent`
- large pages are chunked automatically when the converted markdown exceeds the default chunk size
- the server returns fetched content, not summaries

## Quick Variables

Set these in your shell first:

```bash
export MCP_URL="http://localhost:3000/mcp"
export HEALTH_URL="http://localhost:3000/health"
export TARGET_URL="https://example.com"
```

If you enable API-key auth:

```bash
export MCP_API_KEY="replace-with-your-real-api-key"
```

Then add this header to the examples:

```bash
-H "X-API-Key: $MCP_API_KEY"
```

## 1. Health Check

```bash
curl -sS "$HEALTH_URL"
```

## 2. List Registered Tools

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/list",
    "params": {},
    "id": 1
  }'
```

## 3. Fetch a Page

Return the full JSON-RPC response:

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d "{
    \"jsonrpc\": \"2.0\",
    \"method\": \"tools/call\",
    \"params\": {
      \"name\": \"web_fetch\",
      \"arguments\": {
        \"url\": \"$TARGET_URL\"
      }
    },
    \"id\": 2
  }"
```

## 4. Print Only The Generated Markdown

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d "{
    \"jsonrpc\": \"2.0\",
    \"method\": \"tools/call\",
    \"params\": {
      \"name\": \"web_fetch\",
      \"arguments\": {
        \"url\": \"$TARGET_URL\"
      }
    },
    \"id\": 3
  }" | jq -r '.result.content[0].text'
```

## 5. Inspect Structured Metadata

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d "{
    \"jsonrpc\": \"2.0\",
    \"method\": \"tools/call\",
    \"params\": {
      \"name\": \"web_fetch\",
      \"arguments\": {
        \"url\": \"$TARGET_URL\"
      }
    },
    \"id\": 4
  }" | jq '.result.structuredContent.metadata'
```

## 6. Request A Smaller Chunk Size

This is useful for pages that would otherwise be split into large chunks by default:

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d "{
    \"jsonrpc\": \"2.0\",
    \"method\": \"tools/call\",
    \"params\": {
      \"name\": \"web_fetch\",
      \"arguments\": {
        \"url\": \"$TARGET_URL\",
        \"chunkSize\": 4000
      }
    },
    \"id\": 5
  }" | jq '.result.structuredContent.pagination'
```

## 7. Request A Later Chunk

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d "{
    \"jsonrpc\": \"2.0\",
    \"method\": \"tools/call\",
    \"params\": {
      \"name\": \"web_fetch\",
      \"arguments\": {
        \"url\": \"$TARGET_URL\",
        \"chunk\": 1
      }
    },
    \"id\": 6
  }" | jq -r '.result.content[0].text'
```

## 8. Extract A Specific HTML Section

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": {
      "name": "web_fetch",
      "arguments": {
        "url": "https://developers.openai.com/resources/",
        "selector": "main"
      }
    },
    "id": 7
  }' | jq -r '.result.content[0].text'
```

## 9. Strip Link URLs From Markdown

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d "{
    \"jsonrpc\": \"2.0\",
    \"method\": \"tools/call\",
    \"params\": {
      \"name\": \"web_fetch\",
      \"arguments\": {
        \"url\": \"$TARGET_URL\",
        \"includeLinks\": false
      }
    },
    \"id\": 8
  }" | jq -r '.result.content[0].text'
```

## 10. Inspect Typed Errors

Unsupported scheme:

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": {
      "name": "web_fetch",
      "arguments": {
        "url": "ftp://example.com/file.txt"
      }
    },
    "id": 9
  }' | jq '.result'
```

Blocked localhost:

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": {
      "name": "web_fetch",
      "arguments": {
        "url": "http://127.0.0.1:3000"
      }
    },
    "id": 10
  }' | jq '.result.structuredContent.error'
```

## 11. Current Tool Shape

The effective tool input is:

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

The success payload shape is:

```json
{
  "ok": true,
  "content": "...markdown chunk...",
  "metadata": {
    "url": "https://example.com",
    "finalUrl": "https://example.com/final",
    "statusCode": 200,
    "contentType": "text/html; charset=utf-8",
    "contentKind": "html",
    "title": "Example",
    "fetchedAt": "2026-03-17T00:00:00.000Z",
    "contentBytes": 12345,
    "markdownChars": 6789,
    "estimatedTokens": 1698
  },
  "pagination": {
    "chunk": 0,
    "chunkSize": 15000,
    "totalChunks": 3,
    "hasNext": true,
    "hasPrevious": false
  }
}
```

## 12. web_search (when enabled)

Discovery (links and snippets, no pages read):

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": { "name": "web_search", "arguments": { "query": "node fs.readFile default encoding", "mode": "discovery" } },
    "id": 20
  }' | jq '.result.structuredContent | {status, applied, sources: [.sources[] | {id, url}]}'
```

Balanced search with cited evidence, restricted to official documentation:

```bash
curl -sS -X POST "$MCP_URL" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": { "name": "web_search", "arguments": { "query": "fs.readFile encoding option", "category": "it", "includeDomains": ["nodejs.org"] } },
    "id": 21
  }' | jq '.result.structuredContent | {status, evidence: [.evidence[] | {source, text}], notes: .diagnostics.notes}'
```

Search health and counters:

```bash
curl -sS -H "X-API-Key: $API_KEY" "${HEALTH_URL}/search" | jq '{state, counters, caches}'
```
