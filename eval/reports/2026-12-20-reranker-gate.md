# M5-T3 reranker gate (G5) — 2026-12-20

**Decision: neural is not recommended. It stays opt-in and labelled experimental; the code default stays `lexical`.** The event-loop criterion fails: the p99 stall attributable to reranking is 68.2 ms against a 50 ms limit, because the first rerank in every process loads the model on the main thread. Ranking quality improves (7 net wins, MRR +0.131 at 2,500). The answer-loss part of the quality criterion passes if it is read per task and fails if it is read per passage (3 tasks at 2,500). The practical decision is the same under both readings. The outcome-table row is "Quality passes, event loop or latency fails" under the per-task reading; under the per-passage reading quality does not pass either and no row matches exactly. A proposed `worker_threads` follow-up is written up below. It is not started: it needs the owner's approval.

Variant D is C (lexical ranking with redundancy-aware evidence selection) plus the real neural reranker: `cross-encoder/ms-marco-MiniLM-L6-v2` at revision `233902d25c44`, file `onnx/model_qint8_arm64.onnx`, `onnxruntime-node` 1.30.0, 2 intra-op threads. It was scored on the same snapshot, the same pages and the same budgets as C. Nothing was tuned: the labels, thresholds, reranker and ranking code are the ones committed before any D number existed (code `9eb0b34`, plus harness changes only).

This version replaces the first gate report (commit `e22b245`, "all pass"). Review found that the first report applied two readings that the pre-registration does not state: the event-loop criterion was scored on the warm run only, and "lose an answer-bearing passage" was read per task. Both are corrected here. Nothing was re-measured: the perf report was re-rendered from the same raw records, and `eval:score` was re-run (its existing numbers are unchanged; a per-passage column was added).

## Pre-registered scope

The orchestrator set this scope before any D number existed:

- The gate is decided on the frozen `2026-12-19` snapshot, core set, held-out split, using the thresholds exactly as the spec states them.
- Quality is measured at the 2,500 budget over tasks with answer patterns. No budget may lose an answer-bearing passage that C had in more than 1 task.
- Latency: the warm p95 of the rerank stage. Memory: added peak RSS. Event loop: the p99 stall attributable to reranking. Only the latency criterion says "warm".
- Reported but not gating: the dev split of the same snapshot; the `2026-12-20-hybrid-s` snapshot (held-out tasks, core and supplementary, including facet coverage); results per category group.

## Gate table

| Criterion | Threshold | Measured | Result |
| --- | --- | --- | --- |
| Quality: net wins at 2,500 (D ranks the first answer-bearing passage higher than C, minus lower) | ≥ 4 | 7 wins − 0 losses = **7** (24 scorable tasks, 17 ties) | pass |
| Quality: MRR gain at 2,500 | ≥ 0.05 | 0.307 → 0.438 = **+0.131** | pass |
| Quality: tasks where D loses an answer-bearing passage that C had, per passage (the literal reading) | ≤ 1 at each budget | **0 / 3 / 1** at 800 / 2,500 / 6,000 (2,500: SD-3, NF-3, EQ-3; 6,000: EQ-3) | **fail** (owner to confirm the reading) |
| The same, per task (C's result is answer-bearing and D's is not) | ≤ 1 at each budget | 0 / 0 / 0 | pass |
| Latency: rerank stage p95, warm | ≤ 700 ms | **405 ms** (27 searches that reached the reranker; max 499 ms). Cold, not gating: 532 ms | pass |
| Memory: added peak RSS (neural − lexical) | ≤ 250 MB | **145.3 MB** (largest of warm 145.3, concurrency 102.1, cold 112.9) | pass |
| Event loop: p99 stall attributable to reranking | ≤ 50 ms | **68.2 ms** over every neural rerank window (1,020 samples in 56 windows: cold, warm and concurrency pooled). Per run: warm 22.2, cold 116.7, concurrency 16.1 | **fail** |

Sources: `eval/reports/2026-12-19-core.md` (section "Variant D vs C (M5-T3 quality)", held-out) and `eval/reports/2026-12-20-perf.md`.

## Outcome table applied

| Outcome | Condition | Applies |
| --- | --- | --- |
| All pass | quality, latency, memory and event loop all pass | no: the event loop fails |
| Quality passes, event loop or latency fails | quality passes; event loop or latency fails | **yes, under the per-task reading** of the loss criterion |
| Quality better but short of the threshold (net wins 1–3) | – | no (net wins 7) |
| No net wins, or net losses | – | no |

Under the per-passage reading, quality fails on the loss criterion while net wins (7) and MRR (+0.131) pass. The outcome table has no row for that case. The gate text says neural is recommended "only if all hold", so it is not recommended, and keeping it opt-in is the only action consistent with every row.

What follows, under either reading:

- Neural stays opt-in (`WEB_SEARCH_RERANKER=neural` plus explicit provisioning) and is labelled experimental. The documentation and the `.env.example` comment must **not** say "recommended once provisioned".
- The code default stays `lexical`. Nothing is removed.
- The `worker_threads` follow-up below is proposed and not started.

### Questions for the owner

1. **Which reading of "lose an answer-bearing passage that C had" applies?** Per task (no task loses its answer; passes) or per passage (a specific answer-bearing passage C showed is missing from D; fails at 2,500 in 3 tasks). In all 3 tasks D still shows other answer-bearing passages at the same or a better rank (details below). This only changes which outcome row is named; the decision above is the same.
2. **Approve the `worker_threads` follow-up?** It is the remedy the spec names for an event-loop failure.

## Event loop: why it fails

The criterion is "p99 stall attributable to reranking ≤ 50 ms" with no run named, so every neural rerank window counts: cold, warm and concurrency.

| Neural run | Rerank windows | Samples | p50 | p95 | p99 | Max |
| --- | --- | --- | --- | --- | --- | --- |
| Warm (model already loaded) | 27 | 450 | 4.8 ms | 13.7 ms | 22.2 ms | 38.2 ms |
| Cold (one new process per query; the first rerank loads the model) | 27 | 531 | 5.8 ms | 57.5 ms | 116.7 ms | 130.6 ms |
| Concurrency | 2 | 39 | 2.1 ms | 12.0 ms | 16.1 ms | 16.1 ms |
| **All pooled (gate figure)** | 56 | 1,020 | 5.3 ms | 20.9 ms | **68.2 ms** | 130.6 ms |
| Warm and cold pooled (for reference) | 54 | 981 | 5.3 ms | 21.4 ms | 70.2 ms | 130.6 ms |

The cold stalls come from model loading, which happens inside the first `rerank()` call of a process: reading and SHA-256 hashing the 23 MB model, then creating the ONNX session. Every cold window's largest stall is between 52.5 and 130.6 ms. Once the model is loaded, inference stays well under the limit (warm p99 22.2 ms). Any pooling that includes the cold windows fails, and the cold run alone is far over the limit.

Production loads the model the same way: lazily, inside the first neural search of each server process (`createConfiguredReranker` reads nothing at construction). So every server start or restart produces one stall of this size in the middle of a search. It happens once per process, but the criterion does not exclude it.

The first report scored warm only, citing 07's "Model initialisation: once per process … first neural search may be up to 0.5 s slower". That row sets the latency allowance for model loading. It does not exempt the event loop, and the pre-registration says "warm" only for latency.

## Quality: raw task counts (gating: 2026-12-19, core, held-out)

These are tasks with answer patterns, excluding engine failures (there were none). Unsupported tasks stay in, as in the pre-registered core sections. The snapshot has 32 held-out tasks; 24 have answer patterns.

| Budget | Scorable | D wins | D losses | Ties | Net | MRR C | MRR D | Δ MRR | Answer lost, per task | Answer-bearing passage lost, per passage (tasks) | Answer gained |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 800 | 24 | 5 | 0 | 19 | 5 | 0.188 | 0.354 | +0.167 | 0 | 0 | 4 (TC-2, RN-2, SR-2, EQ-3) |
| 2,500 | 24 | 7 | 0 | 17 | 7 | 0.307 | 0.438 | +0.131 | 0 | 3 (SD-3, NF-3, EQ-3) | 1 (TC-2) |
| 6,000 | 24 | 7 | 0 | 17 | 7 | 0.312 | 0.438 | +0.126 | 0 | 1 (EQ-3) | 0 |

Tasks behind each count (first answer-bearing rank C → D; "–" means none):

- **Wins at 2,500 (7):** PE-3 4 → 2, TC-2 – → 1, RN-2 5 → 3 (unsupported on SearXNG), SR-2 3 → 1, NF-3 4 → 3, EQ-3 2 → 1, LF-3 2 → 1.
- **Losses at 2,500 (0):** none.
- **Ties at 2,500 (17):**
  - Same rank: SD-3 1 → 1, TC-3 1 → 1, TS-2 1 → 1, MS-2 1 → 1, CS-2 3 → 3, LF-2 1 → 1.
  - Neither has an answer-bearing passage: SD-2, RV-2, RV-3, PE-2, AU-2, AU-3, TS-3, SR-3, NF-2, EQ-2, MS-3.
- **Wins at 800 (5):** TC-2, RN-2, SR-2, EQ-3, LF-3. Losses: none. Ties: 19.
- **Wins at 6,000 (7):** PE-3, TC-2, RN-2, SR-2, NF-3, EQ-3, LF-3. Losses: none. Ties: 17.

### Answer-bearing passages D dropped (per-passage reading)

A C passage counts as kept when a D passage contains its text (whitespace normalised, any source), or when an answer-bearing D passage is part of it. The second rule exists because evidence selection can join neighbouring chunks differently, so the same answer can arrive as a shorter span of the same text (MS-2 at every budget and SD-3 at 6,000 are kept this way). It is implemented as `answerPassagesLost` in `eval/score.ts` and reported in the core report.

| Task | Budget | C's answer-bearing passage that D does not show | What D shows instead (answer-bearing ranks) |
| --- | --- | --- | --- |
| SD-3 | 2,500 | rank 1: andrewlock.net (liveness and readiness probes, the "silly question" passage) | ranks 1 (blog.colinbreck.com) and 5 (another andrewlock.net passage); first answer rank 1 → 1 |
| NF-3 | 2,500 | rank 4: datatracker.ietf.org RFC 6890 attribute table | ranks 3 (rfc-editor.org RFC 6890 page) and 5 (IANA IPv4 special-purpose registry); 4 → 3 |
| EQ-3 | 2,500 and 6,000 | ranks 2 and 6: two Citrix/Snort signature tables on picussecurity.com | ranks 1, 4 and 6: prose passages from the same picussecurity.com page; 2 → 1 |

In none of these tasks does D lose the answer: its first answer-bearing passage is at the same or a better rank. Under the per-task reading the passage-level drops do not count. Under the literal per-passage reading, 3 tasks at 2,500 exceed the limit of 1. The first report said no passage was lost "under either definition"; that was wrong, because both of its definitions were per task.

Robustness checks (not gating):

- **Without the unsupported task RN-2:** 23 scorable tasks. At 2,500: 6 wins, 0 losses, Δ MRR +0.130 (0.312 → 0.442). At 800: 4 wins, 0 losses, +0.152. At 6,000: 6 wins, 0 losses, +0.125. Net wins and MRR still pass.
- **Without TC-2 and RN-2** (TC-2 counts as a win going from no answer-bearing passage to rank 1): 5 net wins, still ≥ 4.
- **Sign test:** with 7 wins and 0 losses, a two-sided sign test gives p ≈ 0.016. The effect is consistent in direction. The sample is still small: 24 tasks, 17 of them ties.
- **Reproducibility:** re-running `eval:score` gave identical numbers. D's inference is deterministic on this machine.
- **Citation accuracy and token budget:** every D passage is verbatim (for example 197/197 held-out passages at 2,500), and no packed result went over budget (810 checked).

## Not gating

### Same snapshot, dev split (12 scorable tasks)

| Budget | D wins | D losses | Ties | Δ MRR | Lost, per task | Lost, per passage |
| --- | --- | --- | --- | --- | --- | --- |
| 800 | 2 (TS-1, CS-1) | 0 | 10 | +0.167 | 0 | 1 (AU-1) |
| 2,500 | 2 (TS-1 2 → 1, CS-1 3 → 1) | 0 | 10 | +0.097 | 0 | 0 |
| 6,000 | 2 | 0 | 10 | +0.097 | 0 | 0 |

The dev split points the same way: no rank losses and a higher MRR. With 2 wins it would not reach 4 net wins on its own.

### 2026-12-20-hybrid-s snapshot (48 held-out tasks run on 2026-12-20: 30 core + 18 supplementary)

The core set has 24 scorable tasks (NA-2 and NA-3 are not in this snapshot).

| Budget | D wins | D losses | Ties | MRR C | MRR D | Δ MRR | Lost, per task | Lost, per passage | Gained |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 800 | 5 | 0 | 19 | 0.229 | 0.396 | +0.167 | 0 | 0 | TC-2, RN-2, SR-2, EQ-3 |
| 2,500 | 7 (PE-3, TC-2, RN-2, SR-2, NF-3, EQ-3, LF-3) | 0 | 17 | 0.349 | 0.479 | +0.131 | 0 | 3 (SD-3, NF-3, EQ-3) | TC-2 |
| 6,000 | 8 (the seven, plus NF-2 – → 4) | 0 | 16 | 0.353 | 0.490 | +0.136 | 0 | 1 (EQ-3) | NF-2 |

Supplementary set: 18 rubric tasks. Facet coverage of D against C:

| Budget | Coverage C | Coverage D | Facets covered C → D | D covers more | D covers fewer | Same |
| --- | --- | --- | --- | --- | --- | --- |
| 800 | 0.07 | 0.16 | 4 → 9 | 4 (X-CO-2, X-AD-4, X-CU-4, X-CM-2) | 0 | 14 |
| 2,500 | 0.21 | 0.26 | 12 → 15 | 3 (X-CO-2, X-CP-2, X-CU-4) | 0 | 15 |
| 6,000 | 0.26 | 0.29 | 15 → 17 | 3 (X-EX-2 2 → 3, X-CO-2 0 → 1, X-CU-4 0 → 2) | 2 (X-AD-2 3 → 2, X-AD-3 2 → 1) | 13 |

At 6,000 the D results average more tokens (2,982 against 2,246) and cover more registrable domains (2.8 against 2.4). The primary-source share falls slightly (0.05 → 0.03 at 2,500 and 6,000).

### Per category group (gating snapshot, held-out, 2,500)

| Group | Scorable | D wins | D losses | Ties | MRR C → D | Win tasks |
| --- | --- | --- | --- | --- | --- | --- |
| **Technical (code-heavy)** | 12 | 3 | 0 | 9 | 0.354 → 0.458 (+0.104) | PE-3 (programming_errors), EQ-3 (exact_identifiers), LF-3 (long_form_docs) |
| Research | 8 | 3 | 0 | 5 | 0.323 → 0.542 (+0.219) | TC-2, SR-2, NF-3 |
| Current | 3 | 1 | 0 | 2 | 0.067 → 0.111 (+0.044) | RN-2 |
| Judgement | 1 | 0 | 0 | 1 | 0.333 → 0.333 | – |

**On first answer rank, code-heavy categories got better, not worse.** The Technical group has 3 wins, no losses and no task that lost its answer. In software_docs, api_usage and troubleshooting every task tied. github_repos has no answer-pattern tasks: GH-3 is navigational and failed under every variant, D included. The dev split agrees: TS-1 (troubleshooting) is a win. The hybrid-s snapshot gives the same Technical result (3 wins, 0 losses). One code-heavy signal points the other way at passage level: in EQ-3 (exact_identifiers) D drops C's two signature tables (rule IDs such as 999079 and 2034658) in favour of prose from the same page. The answer is still found earlier, but an identifier-heavy table losing to prose is the kind of effect the model's English web-passage training could cause. With 12 Technical tasks, 9 of them ties, a small negative effect on code-heavy queries cannot be ruled out.

## System measurements (`eval/reports/2026-12-20-perf.md`)

Machine: Apple M4, 10 cores, 16 GB, Node 24.14.0. The benchmark used 30 queries: the core held-out set without NA-2 and NA-3. Provider responses were replayed from `2026-12-19` with their recorded latency, so nothing was sent to SearXNG or any other engine. Pages were fetched live through the production guarded fetcher, with robots.txt respected. The report was re-rendered from the same raw records (`npm run eval:perf -- --from-json eval/private/2026-12-20-perf.json --commit 9eb0b34…`); only its event-loop summary row changed.

| Measure | Lexical | Neural |
| --- | --- | --- |
| Total p50 / p95, warm | 2,532 / 8,025 ms | 2,740 / 8,211 ms |
| Rerank stage p50 / p95 / max, warm | 0 / 0 / 1 ms | 239 / 405 / 499 ms (deep mode, 48 pairs: 405 and 499 ms) |
| Rerank stage p50 / p95 / max, cold (model loads in the first search) | 0 / 1 / 1 ms | 337 / 532 / 613 ms; no deadline fallback |
| Peak RSS: warm / concurrency / cold max | 325 / 238 / 323 MB | 470 / 340 / 436 MB |
| RSS after start, before any search | 128 MB | 240 MB (model loaded in 141 ms) |
| CPU time, warm run (30 searches) | 11.7 s | 25.4 s |
| Longest stall per search, p95 (target ≤ 300 ms) | 60.5 ms | 77.7 ms |
| p99 stall in rerank windows: all pooled / warm / concurrency / cold | – | 68.2 / 22.2 / 16.1 / 116.7 ms |
| Reranker fallbacks | – | 0 in the 56 searches that reached the reranker (27 warm, 27 cold, 2 concurrency) |
| 7-way concurrency | 3 ok, 3 `SEARCH_BUSY` (wait_timeout), 1 `SEARCH_BUSY` (queue_full) | same |

Measurement definitions (fixed before the run):

- **Rerank stage:** the `ms.rerank` field of the server's "Search completed" log, over searches that reached the reranker.
- **Event-loop stall:** a `monitorEventLoopDelay` sample (10 ms resolution) minus the 10 ms resolution. Each rerank call gets a fresh histogram. Windows are pooled by sample count. The gate figure pools every neural rerank window of the cold, warm and concurrency runs.
- **Added peak RSS:** neural peak minus lexical peak for the same run. The gate uses the largest of the warm, concurrency and cold runs.

## Proposed follow-up (not started; needs owner approval)

**Move neural inference to a `worker_threads` worker.** One worker per process owns the model: it reads and hash-checks the files, creates the session and runs inference. The main thread sends the query and passage texts and receives scores. The existing single-flight load, deadline and `withFallback` handling stay on the main thread, so a worker crash or timeout becomes a lexical fallback with a reason (a crashed worker may need its own reason value). This takes model hashing, session creation and per-pair inference off the event loop; the cold stall (52–131 ms once per process) is the one that has to go. Cost: one more thread, and a structured-clone copy of up to 48 passages per search. RSS should stay about the same, since the session moves rather than being duplicated. Acceptance would be a new `eval:perf` run showing the pooled rerank-window p99 ≤ 50 ms with the cold windows included, and unchanged quality numbers (the inference itself is the same). A cheaper partial fix, hashing the model in chunks with yields, would only remove part of the cold stall, because session creation also blocks; it is not proposed on its own. The M5 spec lists worker-thread inference as out of scope, so this is a new task for the owner to approve.

## Caveats

- **The eval scores every pair; production has a deadline.** In `eval:score`, D scores every shortlist pair under a 60 s stage deadline, so the result does not depend on machine load. Production cuts the rerank stage at 1.5 s (or the remaining search deadline). In the perf runs the slowest rerank took 613 ms (cold) and 499 ms (warm), with no deadline fallback, so production would have scored every pair in these runs too.
- **The concurrency run did not reach the reranker queue.** Two search slots and the 3 s slot wait admitted only 3 of the 7 searches (2 reached the reranker, 1 had no passages), so at most 2 reranks overlapped. The reranker's own queue and `busy` fallback were not exercised. This is the same for lexical and neural, and the run follows 07's 7-way design.
- **Live pages vary between runs.** The lexical and neural runs fetched the pages at different moments, so fetch timings differ between them for network reasons.
- **The task set is small.** Quality rests on 24 tasks, 17 of them ties. The direction is consistent across both snapshots and both splits, with no rank losses anywhere. The size of the gain is not precisely known.

## G5 checks

- **Gate decision recorded with numbers:** this report.
- **Lexical-only install:** in this worktree, `npm ci --omit=optional` (the full `node_modules` set aside and restored afterwards), then `npm test`: 552 tests, 549 pass, 0 fail, 3 skipped. The 3 skipped are the real-model tests in `test/search-reranker.test.ts`, which skip when the optional packages are absent; neither `onnxruntime-node` nor `@huggingface/tokenizers` was installed. With the optional packages installed, all 552 pass. `npm run build` and `npm run eval:typecheck` pass.

## Not done here (outside this task's scope or permissions)

- **Documentation and `.env.example` wording.** Under this outcome they should describe neural as opt-in and experimental, not "recommended once provisioned". The design docs are outside this worktree, and `.env.example` was not opened, because this task's rules forbid reading `.env` files. Left to the owner or orchestrator.
- **`PROGRESS.md`** records gate G5 outside this worktree.

## Final G5 decision (2026-12-20, owner-approved)

**G5 fails.** Two criteria fail under the strict, pre-registered readings, and neither is weakened here:

| Criterion | Threshold | Measured | Result |
| --- | --- | --- | --- |
| Event loop: p99 stall attributable to reranking (cold, warm and concurrency windows pooled) | ≤ 50 ms | 68.2 ms | **fail** |
| Quality: tasks where D loses an answer-bearing passage that C had, per passage | ≤ 1 at each budget | 0 / **3** / 1 at 800 / 2,500 / 6,000 | **fail** |

All other criteria pass (net wins 7, ΔMRR +0.131, warm rerank p95 405 ms, added RSS 145.3 MB).

- **Re-run.** `npm run eval:score -- --snapshot 2026-12-19 --set core` was re-run on 2026-12-20 on the frozen snapshot with the same model. `eval/reports/2026-12-19-core.md` was reproduced byte-for-byte (no diff), so the quality numbers above stand. The neural code has not changed since `9eb0b34`, so `eval:perf` was not re-measured; the event-loop figure stands as measured.
- **Owner decision.** The `worker_threads` follow-up is **declined**. A worker could remove the event-loop stall but could not change the ranking, so the per-passage criterion would still fail.
- **What follows.** Lexical ranking is the production default. Neural stays opt-in (`WEB_SEARCH_RERANKER=neural` plus `npm run search:provision-model`) and is labelled **experimental, not recommended**. Nothing is removed. Opting in means accepting a one-time stall of 50–130 ms in the first neural search of each server process.
