# Sample Requests

This file contains copy-paste requests you can run directly against `web-fetch-mcp` to inspect the raw markdown output.

These examples assume:

- local MCP endpoint: `http://localhost:3000/mcp`
- local health endpoint: `http://localhost:3000/health`
- tool name: `web_fetch`

Important:

- the current tool only accepts `url`
- there is currently no `detail`, `summary`, or `verbosity` flag
- the server returns cleaned markdown, not summaries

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

## 4. Print Only the Generated Markdown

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

## 5. Save Markdown to a File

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
  }" | jq -r '.result.content[0].text' > fetched-page.md
```

Inspect the first section:

```bash
sed -n '1,120p' fetched-page.md
```

## 6. Show Only the Headings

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
    \"id\": 5
  }" | jq -r '.result.content[0].text' | rg '^#'
```

## 7. Compare Two Pages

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
        "url": "https://example.com"
      }
    },
    "id": 6
  }' | jq -r '.result.content[0].text' > page-a.md
```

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
        "url": "https://developers.openai.com/resources/"
      }
    },
    "id": 7
  }' | jq -r '.result.content[0].text' > page-b.md
```

```bash
diff -u page-a.md page-b.md
```

## 8. Inspect Error Handling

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
    "id": 8
  }'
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
    "id": 9
  }'
```

## 9. Compare Raw Markdown to Your Own Summary

The MCP server does not summarize. A practical comparison flow today is:

1. fetch the markdown with `web_fetch`
2. save it to a file
3. ask another tool or client for a short, medium, or detailed summary

Example:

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
    \"id\": 10
  }" | jq -r '.result.content[0].text' > source.md
```

Then compare prompts such as:

- `Summarize source.md in 3 bullets`
- `Give me a medium-detail summary of source.md`
- `Walk through source.md section by section`

## 10. Current Limitation

The current tool schema is effectively:

```json
{
  "type": "object",
  "properties": {
    "url": {
      "type": "string"
    }
  },
  "required": ["url"]
}
```

Inputs like this are not supported yet:

```json
{
  "url": "https://example.com",
  "detail": "high"
}
```

For possible future additions, see [roadmap.md](roadmap.md).
