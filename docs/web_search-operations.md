# web_search: setup and operations

How to turn on, run and monitor the optional `web_search` tool. For what it does and how to call it, see [web_search.md](web_search.md).

## Everyday commands

```bash
make start      # SearXNG (when WEB_SEARCH_ENABLED=true), then the server, then Context7
make stop       # reverse order, gracefully
make restart
make status     # services, tools, provider readiness, remaining allowances (no searches, no credits)
make usage      # paid-provider ledger and free-engine quotas (no searches, no credits)
make logs       # follow the server and Context7 logs
```

`make` runs the npm scripts underneath (`npm run search:up`, `npm start`, `npm run context7`), which still work on their own. It never installs or builds: after updating the code, run `npm ci --omit=optional && npm run build`, then `make restart`.

`make check-engines` (`npm run search:engines`) sends one real search to each SearXNG engine and counts against their quotas. Use it only to troubleshoot engines.

## First-time setup

```bash
npm run search:setup     # creates deploy/searxng/.env (mode 600) with a new secret; prints next steps
npm run search:up        # starts SearXNG on 127.0.0.1:3003 and waits until healthy
npm run search:status    # health, pinned image, engines, metered usage summary
npm run test:live        # optional: checks the running container's contract
```

Then in the repository-root `.env`:

```bash
WEB_SEARCH_ENABLED=true
SEARXNG_BASE_URL=http://127.0.0.1:3003
```

Search refuses to enable when `HOST` is not a loopback address and `API_KEY` is empty. A configuration mistake disables search with a logged reason; the server and the other tools keep working. When search is off, or SearXNG is unavailable, the server lists only the other three tools.

## Paid providers (optional)

A key alone enables nothing. Each provider needs its key, its flag, a healthy usage ledger and an owner attestation:

```bash
npm run search:usage -- init                                       # once; ~/.local/state/web-fetch-mcp/
npm run search:usage -- attest exa --safeguards --terms --usage 0  # after checking the provider dashboard
```

```bash
EXA_API_KEY=...                 # in the repository-root .env only (mode 600); never in deploy/searxng/.env
WEB_SEARCH_EXA_ENABLED=true
```

Allowances per rolling 31 days default to 90 % of each free tier: `WEB_SEARCH_BRAVE_MONTHLY_USD=4.50`, `WEB_SEARCH_EXA_MONTHLY_USD=9.00` and `WEB_SEARCH_TAVILY_MONTHLY_CREDITS=900`. They may be lowered, never raised. `WEB_SEARCH_METERED_DAILY_FRACTION` (default 0.1) caps a single UTC day. The ledger reserves budget before every paid request.

**Tavily** is usable only while a fresh (≤ 24 h) usage report confirms pay-as-you-go is off. With Tavily enabled and attested, the server re-checks Tavily's read-only `/usage` endpoint:
- at startup, when the last report is older than 11 h;
- then about every 12 hours.

The check never blocks a search. It runs at most once per 10 minutes across processes sharing the ledger, uses a 10 s timeout, and backs off from 30 min to 6 h after a failure. Any answer that does not confirm pay-as-you-go is off makes Tavily unusable at once. An answer showing it on blocks Tavily until the owner re-checks the account. The check never enables paid usage or clears a block. `npm run search:usage -- --reconcile` runs the same check by hand.

## Monitoring

- **`GET /health/search`** (needs `X-API-Key` when one is configured) makes no external request and shows:
  - overall state, and SearXNG's state and version;
  - paid providers' usability and budgets;
  - Tavily reconciliation status;
  - cache sizes and hit counts;
  - counters with latency summaries. The counters reset on restart.
- **Logs:** one `Search completed` line per search, with request id, mode, status, intent, provider, cache hit, page and passage counts, and stage timings. Query text is logged only with `WEB_SEARCH_LOG_QUERIES=true`. Keys are never logged.
- **Shutdown:** `SIGINT`/`SIGTERM` stop new connections, stop the Tavily timer and exit. Open connections are closed after 10 s, and a second signal exits at once.

## Configuration reference

| Variable | Default | Meaning |
| --- | --- | --- |
| `WEB_SEARCH_ENABLED` | `false` | Turns search on. |
| `SEARXNG_BASE_URL` | – | Loopback URL of SearXNG (no path, credentials or query). |
| `WEB_SEARCH_MAX_TOKEN_BUDGET` | `12000` | Upper bound for one result. |
| `WEB_SEARCH_DEADLINE_MS` | `20000` | Caps every mode's deadline. |
| `WEB_SEARCH_RATE_LIMIT_MAX` | `20` | Searches per client per `RATE_LIMIT_WINDOW_MS`; the process also caps 30 per minute. |
| `WEB_SEARCH_LOG_QUERIES` | `false` | Log query text. |
| `WEB_SEARCH_RERANKER` | `lexical` | `neural` is experimental: it needs optional packages and `npm run search:provision-model`, and it stalls the server briefly on first use. |
| `WEB_SEARCH_GENERAL_PROVIDERS` | `auto` | `auto` (order chosen by question type, see [How a search runs](web_search.md#how-a-search-runs)), or an explicit order such as `exa,searxng`, used as given. |
| `WEB_SEARCH_SPECIALISED_ESCALATION` | `true` | One paid request when `it`/`science` results look weak. |
| `WEB_SEARCH_{BRAVE,EXA,TAVILY}_ENABLED` | `false` | Per-provider switch. |
| `BRAVE_SEARCH_API_KEY`, `EXA_API_KEY`, `TAVILY_API_KEY` | – | Provider keys (repository-root `.env` only). |
| `BRAVE_ADMIN_API_KEY` | – | Optional, used only by `--reconcile`. |

## Network exposure

- To serve other machines, use `HOST=0.0.0.0` with a strong `API_KEY` (`openssl rand -hex 32`). Set `ALLOWED_HOSTS` to every name clients use (hostnames or IPs, no port or scheme), for example `localhost,127.0.0.1,[::1],my-mac.local,192.168.1.50`. `HOST=127.0.0.1` is safest when only this machine needs access. See [remote-access.md](remote-access.md).
- SearXNG always stays on loopback; never publish port 3003. Its startup log warns about a missing `limiter.toml` and a missing `X-Forwarded-For` header. Both are expected: the limiter is off because only this server calls SearXNG.
- Do not expose the server to the internet without a reverse proxy and TLS.

## Credentials

- **Where secrets live:** provider keys only in the repository-root `.env` (mode 600, git-ignored); the SearXNG secret only in `deploy/searxng/.env` (mode 600). Never put either in shell history, a client config or a committed file; edit the file with an editor rather than `echo`.
- **Rotating a key:** replace the value, then restart. A ledger block tied to the old key (for example after an authentication failure) does not carry over to the new one.
- **Ledger files:** the usage ledger (`~/.local/state/web-fetch-mcp/search-usage.sqlite`) and the engine-quota store next to it are state, not secrets. Back them up with the machine, and never delete them to "reset" a budget.

## Upgrades and rollback

- **SearXNG:** `npm run search:update -- <tag>` tests the new image on a canary port before switching the pin. `npm run search:rollback` returns to the previous pin.
- **Server, quick rollback:** set `WEB_SEARCH_ENABLED=false` and restart. The server then lists only the other three tools.
- **Server, code rollback:** a normal git revert or checkout of the previous release, followed by `npm ci && npm run build`.
- **Never touched by a rollback:** the ledger, the engine quotas and the `.env` files.
