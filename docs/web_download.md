# `web_download`

How to use `web_download` to get files of any size (for example Hugging Face model weights) onto a machine that has no internet access, through a server that does. Connecting the machine to the server is covered in [remote-access.md](remote-access.md); the security design is in [architecture.md](architecture.md).

## How It Works

```text
Machine B (offline, runs Claude Code)          Machine A (internet, runs web-fetch-mcp)
-------------------------------------          ----------------------------------------
1. agent calls web_download(url)  ---- MCP --->  streams url -> cache on A's disk
                                  <-- result --  { state, sha256, downloadUrl, saveCommand }
2. agent runs saveCommand (curl)  ---- HTTP -->  GET /downloads/<resourceId>
   file lands in ~/Downloads on B <-- bytes ---
```

An MCP tool runs inside the server process, so `web_download` can only write to **A's** disk. The agent on B then pulls the file with its own `curl`. The tool description tells the agent to do both steps, so one prompt on B is enough:

> using the web-fetch MCP server, download https://huggingface.co/openai-community/gpt2/resolve/main/model.safetensors

## Setup

Once B is connected to A ([remote-access.md](remote-access.md)), downloads work with no extra setup:

- **Server settings:** the download variables in [`.env.example`](../.env.example) have sensible defaults (50 GiB per file, cached 24 h in the system temp dir). You might set `HF_TOKEN` for gated Hugging Face repos, `RESOURCE_STORE_DIR` if the temp volume is short on space, or `PUBLIC_BASE_URL` if a proxy or tunnel sits between B and A.
- **No key on B:** each `downloadUrl` is presigned (it carries a signature that expires with the cached file), so the agent's `curl` needs no API key.
- **Claude Code sandbox (only if it's on; it's off by default):** allow A's address, either by answering "Yes, and don't ask again" when the first `curl` is blocked, or in `settings.json`:

  ```json
  { "sandbox": { "network": { "allowedDomains": ["<server-ip>:3000"] } } }
  ```

## What the Agent Does

1. **Calls `web_download`** with a single-file URL. MCP clients drop a silent tool call after a few minutes (Claude Code: 5), so each call waits at most `waitSeconds` (default 240):
   - `state: "downloading"`: still running on A. The agent calls again with the same arguments, which joins the running transfer instead of starting another one.
   - `state: "complete"`: the file is cached on A.
2. **Runs `saveCommand`**, for example:

   ```bash
   curl -fL -C - --retry 5 -o "$HOME/Downloads/model.safetensors" 'http://<server-ip>:3000/downloads/<sha256>?expires=...&signature=...'
   ```

   `-C -` resumes a partial file, so if the Wi-Fi drops mid-transfer, rerunning the command continues where it stopped. `-f` stops curl from saving an HTTP error page as the file.
3. **Verifies** the checksum with `shasum -a 256` against the `sha256` field, then reports the saved path.

The agent only asks you which file you meant (when a repo has several candidates), for an access token (gated repo), or whether to overwrite an existing file.

### Repo URLs vs. File URLs

`web_download` needs a URL for **one file**. On Hugging Face that's the `resolve` form:

```text
https://huggingface.co/<org>/<repo>/resolve/<revision>/<path/to/file>
```

Given only a repo URL, the agent lists its files with `web_fetch https://huggingface.co/api/models/<org>/<repo>` (see `siblings[].rfilename`) and asks you if several are plausible, such as multiple `.gguf` quantizations.

## Gated and Private Hugging Face Repos

Gated repos (Llama, Gemma, and others) return `401`/`403` until you've accepted the repo's terms on huggingface.co and supply a token. There are two ways to provide it:

1. **`HF_TOKEN` in A's `.env` (recommended).** The token never leaves A and is sent only to `huggingface.co`/`hf.co`.
2. **Per call from B:** `headers: {"Authorization": "Bearer hf_..."}`. This works without `HF_TOKEN`, but the token crosses the LAN in plain HTTP unless the server sits behind TLS.

Either way, the token is never forwarded to the CDN host that Hugging Face redirects large files to.

## Calling It by Hand

```bash
curl -sS -X POST http://<server-ip>:3000/mcp \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": {
      "name": "web_download",
      "arguments": {
        "url": "https://huggingface.co/openai-community/gpt2/resolve/main/model.safetensors",
        "waitSeconds": 240
      }
    },
    "id": 1
  }' | jq '.result.structuredContent'
```

A completed result (values abbreviated):

```text
{
  "ok": true,
  "state": "complete",
  "resourceId": "<sha256 hex>",
  "filename": "model.safetensors",
  "sha256": "<sha256 hex>",
  "size": <bytes>,
  "contentType": "<upstream Content-Type>",
  "finalUrl": "<CDN URL the last redirect landed on>",
  "status": 200,
  "expiresAt": "<ISO timestamp>",
  "downloadUrl": "http://<server-ip>:3000/downloads/<sha256 hex>?expires=<unix>&signature=<hmac>",
  "saveCommand": "curl -fL -C - --retry 5 -o \"$HOME/Downloads/model.safetensors\" 'http://<server-ip>:3000/downloads/...'"
}
```

While the transfer is still running, the result is `{ "ok": true, "state": "downloading", "progress": { "bytesReceived": ..., "totalBytes": ..., "startedAt": ... } }`; repeat the same call.

`GET /downloads/<resourceId>` also accepts the `X-API-Key` header in place of the signature, and supports `HEAD` and `Range` requests:

```bash
curl -fL -C - -H "X-API-Key: <api-key>" -o model.safetensors http://<server-ip>:3000/downloads/<resourceId>
```

## Reading a Cached File Inline

`web_resource_read` returns part of a cached file through MCP, which suits small text like a repo's `config.json`. Large or binary files belong on disk via `saveCommand`.

```json
{ "name": "web_resource_read", "arguments": { "resourceId": "<id>", "jsonPointer": "/architectures/0" } }
```

## Troubleshooting

For connection and `401` problems on MCP calls, see [remote-access.md](remote-access.md#troubleshooting).

| Symptom | Cause / fix |
| --- | --- |
| `curl: (22) ... 401` | The link expired or was altered. Call `web_download` again for a fresh link. |
| `curl: (22) ... 404` | The cached file expired (`RESOURCE_TTL_MS`). Call `web_download` again. |
| `curl: (7) Failed to connect` | B can't reach A on plain HTTP: check the sandbox allowance above, or set `PUBLIC_BASE_URL` if a proxy or tunnel is involved. |
| `SIZE_LIMIT` | The file is larger than `MAX_DOWNLOAD_BYTES`. Raise it if A has the disk space. |
| `TIMEOUT` ... "stalled" | The upstream sent no data for `REQUEST_TIMEOUT_MS`. Call `web_download` again. |
| `HTTP_ERROR` 401/403 from huggingface.co | Gated or private repo: accept its terms and provide a token (see above). |
| The upstream returned an HTML page | You passed a repo or page URL; use a `.../resolve/<revision>/<file>` URL. |
| The tool call times out anyway | Lower `waitSeconds` below your client's tool timeout (for example Codex's `tool_timeout_sec`). The transfer keeps running on A; call again to collect it. |
