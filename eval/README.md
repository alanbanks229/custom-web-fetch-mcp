# Evaluation harness (M4-T5)

Measures whether each pipeline stage earns its place, on frozen inputs. Not part of `npm test`.

## Run

```sh
npm run search:up                                   # local SearXNG on 127.0.0.1:3003
npm run eval:snapshot -- --check                    # all refusal checks, contacts nothing
npm run eval:snapshot                               # all 48 tasks; or --split dev | --only SD-1,AU-2
npm run eval:score -- --snapshot 2026-12-20         # default: latest snapshot, budgets 800,2500,6000, split all, set all
npm run eval:score -- --set supplementary --split heldout
npm run eval:score -- --no-neural                   # leave out variant D (no model needed)
npm run eval:perf                                   # M5-T3 latency/memory/event-loop benchmark (pages fetched live)
npm run eval:tune -- --snapshot 2026-12-19          # M6-T5 offline ablations of the ranking constants (core set; tuning, in-sample)
npm run eval:hybrid -- --check                      # G4-H capped hybrid run: refusal checks and plan only
npm run eval:typecheck                              # type-checks eval/ (it is outside the build)
```

`eval:snapshot` runs the tasks one at a time, 10 s apart, through the normal guarded pipeline (same fetcher, SSRF guard, User-Agent and per-host limits) with `maxPages: 8`. It writes `eval/snapshots/<date>/<id>.json` (provider responses, every page read with 2xx as Markdown plus metadata, failures as codes, timings, engine diagnostics) and `manifest.json` (task ids and splits, SearXNG version and enabled engines, start/end time, code commit). A task with no candidates and unresponsive engines (or a failed search) is retried once at the end of the run, at least 10 minutes later, then marked `engine_failure`. SearXNG requests use the same persistent per-engine quotas and spacing as the MCP server (`searxng-engine-usage.sqlite` next to the usage ledger; see `npm run search:engine-usage`); engines left out by them are recorded as `enginesSkipped`. It refuses to start when the engine usage store is not usable, when today's snapshot exists, when `SEARXNG_BASE_URL` (default `http://127.0.0.1:3003`) is not loopback, or when any metered-provider setting is in the environment.

`eval:score` is offline: it replays the snapshot through the real stage functions and writes `eval/reports/<snapshot>[-<set>][-<split>].md`. `--set core|supplementary|all` (default all) chooses the task files; each set gets its own sections and no number is pooled across sets. It refuses while any selected label is not `frozen` (`--allow-draft` exists for harness checks only).

## SearXNG only, Brave excluded

- The snapshot builds the search service from the SearXNG provider alone: no metered provider, router, meter or usage ledger exists in that process. It never loads `.env`, and it exits before any network activity if a Brave, Exa or Tavily key, flag or allowance variable is set.
- SearXNG results whose engines are all Brave-derived (name starting with `brave`) are dropped before the pipeline sees them, so those pages are never fetched. Only the dropped count is recorded. Results that another engine also returned are kept.
- From SearXNG's `/config` only `version` and the enabled engines' names and categories are stored, never the rest (for example `brand.CONTACT_URL`).

## Variants and columns

| Variant | Meaning |
| --- | --- |
| A | Search snippets only (discovery packing); a "passage" is a listed source's title + snippet |
| B | Pages read; each page cut from the top at an equal share of 60% of the budget; one passage per page, in page order |
| C | Lexical ranking + redundancy-aware evidence selection (the default pipeline) |
| C0 | C with `NAV_PENALTY` off (navigation-penalty decision) |
| E | C with plain top-N selection (no redundancy-aware selection) |
| D | C plus the real neural reranker (M5-T3): every shortlist pair scored (60 s stage deadline instead of the production 1.5 s, so the result does not depend on machine load) |

All variants use the same pages and the same budgets. D is scored when the model and the optional packages load (`eval:score` probes it first); otherwise the report says why D is missing. `--no-neural` leaves it out. With D the core report adds "Variant D vs C (M5-T3 quality)": wins, losses and ties in first answer-bearing rank, MRR, answers lost (per task: C's result is answer-bearing and D's is not; per passage: D does not present one of C's answer-bearing passages) and gained per budget and split, the M5-T3 quality criterion, a per-task table and a per-category-group table (Technical = code-heavy); the supplementary report adds facet coverage of D against C. `--snapshots-dir DIR` reads snapshots from another directory (read only).

D needs the reranker model, provisioned explicitly with `npm run search:provision-model` (`-- --check` verifies without network). It downloads only the files pinned in `config/reranker-model.json` (repository, revision, size and SHA-256 per file) into `models/reranker/` (git-ignored). The manifest names the Apple Silicon file `onnx/model_qint8_arm64.onnx`. Another CPU architecture needs a different model file from the same repository and revision, and its own manifest entry with its measured size and hash; do not reuse the arm64 entry. (At this revision the `qint8_avx512` and `qint8_avx512_vnni` files happen to be byte-identical to the arm64 one, while `quint8_avx2` differs.)

The runtime packages are `optionalDependencies` (`onnxruntime-node`, `@huggingface/tokenizers`), so a plain `npm ci` or `npm install` installs them. `onnxruntime-node` 1.30.0 has a `postinstall` script (`node ./script/install`). On Linux x86-64 that script, by default, downloads the CUDA and TensorRT provider libraries (`libonnxruntime_providers_{cuda,shared,tensorrt}.so`) from the NuGet feed into `node_modules/`. Neither the lockfile nor this manifest pins those files, and the script checks no hash. The script also honours `GLOBAL_AGENT_*` proxy variables. On macOS, Windows and Linux arm64 it downloads nothing. The server needs none of these libraries, because it uses the CPU provider that the npm package already bundles. On Linux x86-64 hosts and CI, install with one of these:

- `npm ci --omit=optional`: lexical only. The packages are not installed and the script never runs.
- `ONNXRUNTIME_NODE_INSTALL=skip npm ci`: keeps neural reranking and skips the GPU download. `npm ci --ignore-scripts` also works, but it skips every package's install script.

- **Search stage** (engine failures counted as misses): source recall (an `expectSources` substring appears in the fused candidate pool), source MRR, unresponsive engines.
- **Retrieval stage**: pages read ÷ attempted (from the live run), expected source read.
- **Evidence stage** (engine failures excluded): *answer-bearing* = tasks whose packed result holds a passage matching an answer pattern (`answerMode: "all"`: every pattern matched somewhere); MRR, nDCG@5 and P@5 over the presented passages sorted by rank, binary labels, nDCG's ideal computed from the relevant passages in that list; duplicate rate (pairs with token Jaccard ≥ 0.8); hosts (distinct evidence hosts); estimated tokens (`budget.estimated`); freshness (time-sensitive tasks: share of evidence sources dated inside the `freshness` window, `year` when unset).
- **Gate G4** at 2,500: C answer-bearing ≥ A + 3 and ≥ B + 3. **Navigation penalty**: keep on only if no task loses its answer and at least as many tasks improve in first answer rank as get worse.
- Per-category and per-task tables are at 2,500. Per task: first answer-bearing rank per variant (`–` none, `n/a` no pattern).
- **Unsupported**: a task whose `unsupportedOn` lists the scored arm (stored snapshots are arm `searxng`) is listed in its own table. The pre-registered core sections and Gate G4 are computed exactly as registered (unsupported tasks stay in, marked "(unsupported)"; G4 excludes engine failures only); a separate, non-gating table under G4 gives the counts without them. The new sections (rubric, navigational, citation, budget) and the supplementary set leave them out of success and failure counts.
- **Navigational** tasks succeed when the expected source is among the listed sources.
- **Rubric** (tasks with `facets`, both sets; `eval/rubric.ts`): facet coverage (facets whose pattern matches a presented passage ÷ facets; A: titles and snippets), sides present (0–2), distinct registrable domains (eTLD+1 by a small documented suffix table) and source types among evidence sources (a host under the task's `primaryDomains` is primary; news.ycombinator.com, reddit.com, stackoverflow.com, *.stackexchange.com and lobste.rs are community; dev.to and medium.com are blog; anything else is other), freshness (dated evidence sources inside `windowDays`), primary-source share, tokens per covered facet (none covered: not averaged, counted).
- **Citation accuracy** (every variant but A): each evidence passage must occur verbatim, whitespace normalised, in the converted page it cites (provider excerpts: the excerpt text; snippets: the snippet). Violations are listed by task, budget, variant and evidence id; `blocks_in_order` means every block is on the page in order but not contiguously (e.g. two passages merged across a heading).
- **Token budget**: every packed result's stated estimate and its re-measure must be within the budget.

## Tuning (`eval:tune`, M6-T5)

`npm run eval:tune -- [--snapshot NAME] [--out FILE]` replays the core set of one frozen snapshot (no network) with each ranking constant of risk R14 switched off or set to its listed alternatives (`src/search/tuning.ts`; the server never changes them), scores variant C per task at budgets 800 and 2,500, and applies the M6-T5 decision rule in whole tasks. It writes `eval/reports/<UTC date>-tuning.md`. Every task is in-sample for these decisions: the report is tuning, not validation. Alternatives whose page choices the snapshot did not record (more than 5 extra replay misses) are reported as inconclusive.

## Performance (`eval:perf`, M5-T3)

`npm run eval:perf -- [--snapshot NAME] [--snapshots-dir DIR] [--pause-ms 1000]` measures web_search with `WEB_SEARCH_RERANKER=lexical` and `neural` (07 — Performance targets). It never contacts SearXNG or any engine: the production service bundle (`createSearchServices`) is built with a provider that replays each task's recorded responses after their recorded latency. Pages are fetched live through the production guarded document service (SSRF guard, robots.txt, User-Agent, per-host limits), so run it only when that traffic is acceptable (about 140 searches of up to 5–8 pages, 1 s apart).

- Queries: the 30 core held-out tasks without NA-2 and NA-3 (the G4-H set), production defaults (no `maxPages` override).
- Runs per reranker: **cold** (one new process per query: empty caches, model not loaded), **warm** (one process; model loaded first; a fresh service bundle per query, so robots.txt cache and limits are cleared, the model session is shared), **concurrency** (one bundle, the first 7 queries started together).
- Per search: the server's own stage timings ("Search completed": provider, fetch, convert, retrieval, chunk, lexical, rerank, pack, total) plus queue (call → first provider request); `monitorEventLoopDelay` (10 ms resolution, reported as stall = sample − 10 ms) over the search and over every rerank window (a fresh histogram per window; windows pooled by sample count); RSS sampled every 100 ms (peak) and before/after; CPU time.
- Writes `eval/reports/<UTC date>-perf.md` (numbers and task ids) and the raw records to `eval/private/<UTC date>-perf.json` (git-ignored). The summary table checks the M5-T3 thresholds: warm rerank p95 ≤ 700 ms, added peak RSS (neural − lexical, the largest of warm, concurrency and cold) ≤ 250 MB, p99 stall attributable to reranking ≤ 50 ms, over every neural rerank window of the cold, warm and concurrency runs pooled (the criterion names no run, so the cold windows, where the first rerank loads the model, count; per-run figures are shown beside it). `npm run eval:perf -- --from-json eval/private/<date>-perf.json [--commit SHA]` re-renders the report from the raw records of a full run without measuring again.

## Dev and held-out

Each category has one `dev` task (the `-1` task, fixed rule; SD-1 was already used during M4-T4) and two `heldout` tasks. Tune only on dev (`--split dev`). Held-out numbers are looked at only at gates (G4, M5-T3, M6-T5) and never used to choose parameters. Every report shows the splits separately.

## Labels

1. `labelStatus: "draft"` — the planner's labels from doc 07, unverified.
2. After the first snapshot, check every `expectSources` and `answerPatterns` against the snapshot pages (not pipeline output); fill `answerAtSnapshot` tasks with patterns and `validOn`; record every change in `PROGRESS.md`; the owner reviews.
3. Set `labelStatus: "frozen"` and commit `M4-T5: freeze evaluation labels`.
4. Only then run `eval:score`. Any later label change is listed with its reason and every variant is re-scored.

Optional fields: `answerMode`, `answerAtSnapshot`, `validOn`, `timeSensitive`, `sourceTask` (source only), `navigational` (success is reaching the source; no answer patterns), `minHosts`, `senses`/`minSenses` (ambiguous queries), `expectNoAnswer` and `criteria` (judged by hand or in M7-T2), `unsupportedOn` (arms `searxng`, `exa`, `combined` with no engine for the category: reported as "unsupported", not as a failure or a success), and the rubric fields `facets`, `sides`, `sourceMix`, `windowDays` (see Supplementary set).

### Core labels frozen (2026-12-19)

All 48 core tasks are `frozen`. Owner-approved changes to the draft labels:

- PE-1, PE-2, SR-2, CS-2: kept as drafted (PE-1 accepts old and new Node behaviour; CS-2 needs both halves).
- GH-3: `navigational: true`; success is reaching `github.com/modelcontextprotocol/typescript-sdk`, no answer pattern.
- RN-1: answer recorded, `validOn` 2026-12-19: the latest flight is Flight 15 (2026-11-13; Ship 42 caught by the tower, Booster 22 offshore splashdown). Both the flight and its outcome must appear (`answerMode: "all"`). Flight 16 is scheduled no earlier than 2026-12-20 21:00 UTC; a snapshot taken after it launches makes this answer stale.
- RN-3: rubric scoring (no answer pattern): facets for at least two dated releases with their labs, `sourceMix` of lab announcement domains, `windowDays` 7.
- RN-1, RN-2, RN-3: `unsupportedOn: ["searxng"]` (SearXNG has no news engine).
- SR-3: `expectSources` accepts any host of the paper: the DOI (dl.acm.org, doi.org), the author copy (cormack.uwaterloo.ca, plg.uwaterloo.ca/~gvcormac) and its Semantic Scholar id. The broad `dl.acm.org` and `semanticscholar.org` entries were replaced by these paper-specific ones.
- NF-2: `github.com/valkey-io/valkey` added (`valkey.conf`: "default is 6379", `port 6379`).
- `reviewFlag` removed (review done); `labelCheck` kept as the audit trail.

No task was removed. Any later change is listed here with its reason, and every variant is re-scored.

Post-freeze label fixes (2026-12-19, review, before any run scored these tasks):

- RN-1: the outcome pattern matched earlier booster catches and splashdowns and forward-looking text, so with `answerMode: "all"` a Flight 15 preview plus any old catch passed. It now needs Ship 42 / Booster 22, or a ship (not booster) caught in past tense. The flight pattern also accepts "fifteenth".
- SR-3: `expectSources` adds the Google Research page (`research.google/pubs/pub36196` and the slug URL it redirects to) and legacy ACM `citation.cfm?id=1572114` URLs.
- X-CO-2 `hn-thread`: `N points by user` (HN item format) instead of any "N comments". X-CM-2 `separated`: `team Blind` and first-person interview reports at Anthropic instead of bare "Blind" and "my experience".

## Supplementary set

`eval/tasks-supplementary.jsonl`: 24 rubric-scored tasks (`set: "supplementary"`, ids `X-`), six categories of four: exploratory (`X-EX`), community opinion (`X-CO`), adoption (`X-AD`), comparison (`X-CP`), current information (`X-CU`), company (`X-CM`). `X-*-1` is `dev`, the other three `heldout`. Labels written from primary sources before any run and frozen 2026-12-19. Reported separately from core, never pooled. `loadTasks()` still loads core only; `loadTasks({ set: "supplementary" | "all" })` loads the rest (ids must be unique across both files).

Per task: `facets` (2-4 points good evidence should cover; `patterns` are case-insensitive hints, any match, and a human confirms), `sides` (exactly two opposing positions, for consensus/disagreement tasks), `sourceMix` (`types` that should appear; `primaryDomains` are the authoritative hosts, optionally with a path prefix, and everything else counts as secondary or anecdotal, which keeps official and anecdotal evidence separable for `X-CM`), `windowDays` (time-sensitive tasks), `validOn` (recorded values). `expectSources` and `answerPatterns` are empty.

Measures (`eval:score`, `eval:hybrid`): facet coverage, perspectives (sides present), source diversity and types, freshness against `windowDays`, authority (primary-source share), citation accuracy, context efficiency (tokens per covered facet). Relevance and authority need human judgement (the review sheet below); no LLM-only judgement is reported as a result.

Current information (`X-CU`, run planned 2026-12-20):

- X-CU-1, X-CU-2, X-CU-3: recorded values, `validOn` 2026-12-19, chosen because none changes before 2026-12-20: Kubernetes 1.38 (2026-12-16; 1.39 not due before 2027), November 2026 CPI 3.7% year over year, -0.1% month (released 2026-12-10; next release 2027-01-13), Ethereum Fusaka (2025-12-03; Glamsterdam expected 2027-01-26). X-CU-3's window is 425 days, not one year, because Fusaka is about 12.5 months old at the run.
- X-CU-4 (and core RN-3): value-agnostic facets: a release tied to its lab, a second model, a release date near a release verb, a lab announcement page among the sources.

X-AD-1 and X-AD-3 also record the latest survey edition (Stack Overflow 2026, State of JS 2025) with `validOn` 2026-12-19.

## Hybrid run (G4-H)

`eval:hybrid` is the owner-approved capped run of the G4 amendment of 2026-12-19 (`docs/web-search/08-implementation-plan.md`, "G4 amendment 2026-12-19"; the five pass criteria are defined there and computed automatically at the end of the report). The criteria's scope is the plan's: core tasks with answer patterns, excluding each arm's engine (or Exa) failures; unsupported tasks stay in. Criterion 2 compares the two arms' C counts as written; the count over tasks both arms scored, and the tasks H lost, are shown beside it for information. Criterion 3 is not a pass when an arm has no checked passage. Operator only:

```sh
WEB_SEARCH_EXA_ENABLED=true EXA_API_KEY=… npm run eval:hybrid -- --check   # refusal checks and the plan; contacts nothing, writes nothing (stores are only read)
WEB_SEARCH_EXA_ENABLED=true EXA_API_KEY=… npm run eval:hybrid -- --run     # the live run; there is no retry mode
```

- Tasks are fixed: the 30 core held-out tasks without NA-2 and NA-3, and the 18 supplementary held-out tasks (48); every label must be frozen.
- Arm S: the production SearXNG provider with the shared engine usage store and pacer, no response cache, loopback only, same task arguments as `eval:snapshot`. Arm X: exactly one Exa `lite` request per task (10 results, highlights ≤ 2,000 characters, $0.004 reserved and asserted before each request) through the production meter and ledger, built with the Exa key only (Brave and Tavily are never constructed). Arm H: S and X candidates through the production `rankCandidates`. Each URL is fetched once per task (robots.txt and the SSRF guard apply), in two passes: a fetch pass through the production retrieval path with no stage deadline, so every page settles to one outcome under one fixed page timeout, then a scoring pass under the production deadline over the settled pages (as `eval:score` replays a snapshot). Every arm and variant sees the same outcome and converted page for each URL, whichever arm asked first. Variants A, B, C, C0, E at 800, 2,500 and 6,000 tokens.
- One run in all: `--check` and `--run` refuse if any earlier run's outputs exist (`eval/private/*-hybrid.{json,md}`, `*-review-sheet.md`, `eval/snapshots/*-hybrid-s/`) or the ledger holds any row from an earlier run (tool call id `eval-hybrid:…`). Another run needs an owner decision.
- Spending: meter daily fraction 0.043, an in-process cap of 48 dispatches, tasks at least 10 s apart; it refuses to start if the ledger has any Exa row today (UTC), Exa is not usable, less than 90 minutes remain in the UTC day, or the ledger caps cannot hold 48 requests. It stops on the first billing or ledger refusal (402, 429, budget or daily cap, unexpected cost, unhealthy ledger); a 5xx or timeout leaves that task's X arm as `exa_failure`. Make sure nothing else uses a metered provider during the run (criterion 5 counts every ledger row in the run window).
- Caps: the ledger caps one client at half the daily cap, so at 0.043 and the 9,000,000 µUSD Exa allowance the binding limit is floor(floor(9,000,000 × 0.043) / 2) = 193,499 µUSD: exactly 48 requests of 4,000 µUSD and not 49 (the owner-approved limit: at most 48 requests, $0.192). The daily cap itself (386,999 µUSD) would hold 96. The earlier fraction 0.0215 gave a per-client cap of 24 requests, which `--check` refused.
- Stored (all under `eval/private/`, git-ignored): `<date>-hybrid.json` and `<date>-hybrid.md` (numbers, booleans, counts, latency, cost, failure codes and task ids only; nothing derived from Exa content: no URL, host, title, highlight or page text of arms X or H), and `<date>-review-sheet.md` (the owner's relevance and authority sheet: arm S, supplementary held-out tasks, variant C at 2,500, top 5 passages). Arm S is also written as an ordinary snapshot, `eval/snapshots/<date>-hybrid-s/`, which `eval:score -- --snapshot <date>-hybrid-s` replays.

## Retention

Snapshots and hybrid-run outputs are local and git-ignored (`eval/snapshots/`, `eval/answers/`, `eval/private/`). They contain third-party page text for evaluation only: never commit or share them. Keep at most the two most recent snapshot directories and delete older ones. Reports in `eval/reports/` hold metrics and task ids only and are tracked.
