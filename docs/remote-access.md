# Remote Access

How to run `web-fetch-mcp` on one machine (A) and use it from another machine or VM (B) with Claude Code or Codex. This covers networking and client registration only. For using the tools, see the [README](../README.md) and [web_download.md](web_download.md).

## 1. Server (Machine A)

In `.env`, set these three. Everything else in [`.env.example`](../.env.example) can stay at its default.

```dotenv
HOST=0.0.0.0        # listen on the network, not just localhost
PORT=3000
API_KEY=            # required with HOST=0.0.0.0: openssl rand -hex 32
```

The server refuses to start if `HOST` is not loopback and `API_KEY` is empty, shorter than 16 characters, or the `.env.example` placeholder.

Start the server with `npm run dev`, or `npm run build && npm start`. Neither reloads `.env`, so restart after editing it.

Then:

- **Firewall:** allow inbound TCP on `PORT`. On macOS, allow the `node` binary you actually run (`command -v node`). Each Node version is a separate binary, so a rule for an older version doesn't cover a newer one.
- **Find A's address:** `ipconfig getifaddr en0` (macOS) or `hostname -I` (Linux).
- **Host allowlist (recommended):** set `ALLOWED_HOSTS` to every name clients use for A (for example `localhost,127.0.0.1,[::1],my-mac.local,192.168.1.50`); see [`.env.example`](../.env.example).
- **`web_search` (optional):** search stays refused on a non-loopback `HOST` unless `API_KEY` is set. SearXNG itself listens on loopback only; never open port 3003. See [web_search-operations.md](web_search-operations.md).

## 2. Client (Machine B)

Check that B can reach A:

```bash
curl http://<server-ip>:3000/health     # {"status":"ok",...}
```

### Claude Code

```bash
claude mcp add --transport http --scope user \
  --header "X-API-Key: <api-key>" \
  web-fetch http://<server-ip>:3000/mcp
```

Check the entry with `claude mcp get web-fetch`.

### Codex

In `~/.codex/config.toml` or `.codex/config.toml`:

```toml
[mcp_servers.web_fetch]
url = "http://<server-ip>:3000/mcp"
env_http_headers = { "X-API-Key" = "WEB_FETCH_MCP_API_KEY" }
startup_timeout_sec = 10
tool_timeout_sec = 60
enabled = true
```

Then `export WEB_FETCH_MCP_API_KEY=<api-key>` on that machine.

### VMs

Bridged networking is simplest. With NAT you may need port forwarding. Either way, if the VM can't `curl` the health endpoint, it can't use the server.

## When the Key or Address Changes

Every client stores both the API key and A's address. If either changes, re-register each client, including A itself if it uses the server:

```bash
claude mcp remove web-fetch --scope user
# then run the `claude mcp add` command above again
```

To keep A's LAN address from changing, give it a DHCP reservation in your router.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| B can't connect | `HOST=0.0.0.0` (not `127.0.0.1`), the firewall, both machines on the same network, and no guest Wi-Fi / AP isolation |
| `401` | The client's `X-API-Key` is missing or doesn't match the server's `API_KEY` |
| `406` on a manual `curl` to `/mcp` | Add `-H "Accept: application/json, text/event-stream"` |

Don't expose this plain-HTTP server directly to the internet. Put HTTPS termination (a reverse proxy) and firewall rules in front of it.

Client config formats follow the [Claude Code](https://code.claude.com/docs/en/mcp) and [Codex](https://developers.openai.com/codex/mcp/) MCP docs.
