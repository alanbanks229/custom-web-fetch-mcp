# M5-T3 reranker gate (G5) — 2026-12-20

**Decision: all four criteria pass. Outcome "All pass": the neural reranker is documented as recommended once provisioned. The code default stays `lexical`, because the model has to be provisioned explicitly (`npm run search:provision-model`).**

Variant D is C (lexical ranking with redundancy-aware evidence selection) plus the real neural reranker: `cross-encoder/ms-marco-MiniLM-L6-v2` at revision `233902d25c44`, file `onnx/model_qint8_arm64.onnx`, `onnxruntime-node` 1.30.0, 2 intra-op threads. It was scored on the same snapshot, the same pages and the same budgets as C. Nothing was tuned: the labels, thresholds, reranker and ranking code are the ones committed before any D number existed (code `9eb0b34`, plus the harness changes in this commit).

## Pre-registered scope

The orchestrator set this scope before any D number existed:

- The gate is decided on the frozen `2026-12-19` snapshot, core set, held-out split, using the thresholds exactly as the spec states them.
- Quality is measured at the 2,500 budget over tasks with answer patterns. No budget may lose an answer-bearing passage that C had in more than 1 task.
- Latency: the warm p95 of the rerank stage. Memory: added peak RSS. Event loop: the p99 stall attributable to reranking.
- Reported but not gating: the dev split of the same snapshot; the `2026-12-20-hybrid-s` snapshot (held-out tasks, core and supplementary, including facet coverage); results per category group.

## Gate table

| Criterion | Threshold | Measured | Result |
| --- | --- | --- | --- |
| Quality: net wins at 2,500 (D ranks the first answer-bearing passage higher than C, minus lower) | ≥ 4 | 7 wins − 0 losses = **7** (24 scorable tasks, 17 ties) | pass |
| Quality: MRR gain at 2,500 | ≥ 0.05 | 0.307 → 0.438 = **+0.131** | pass |
| Quality: tasks where D loses an answer-bearing passage that C had, at every budget | ≤ 1 at each budget | **0 / 0 / 0** at 800 / 2,500 / 6,000 | pass |
| Latency: rerank stage p95, warm | ≤ 700 ms | **405 ms** (27 searches that reached the reranker; max 499 ms) | pass |
| Memory: added peak RSS (neural − lexical) | ≤ 250 MB | **145.3 MB** (largest of warm 145.3, concurrency 102.1, cold 112.9) | pass |
| Event loop: p99 stall attributable to reranking, warm | ≤ 50 ms | **22.2 ms** (450 samples in 27 rerank windows; max 38.2 ms) | pass |

Sources: `eval/reports/2026-12-19-core.md` (section "Variant D vs C (M5-T3 quality)", held-out) and `eval/reports/2026-12-20-perf.md`.

## Outcome table applied

| Outcome | Condition | Applies |
| --- | --- | --- |
| All pass | quality, latency, memory and event loop all pass | **yes** |
| Quality passes, event loop or latency fails | – | no |
| Quality better but short of the threshold (net wins 1–3) | – | no (net wins 7) |
| No net wins, or net losses | – | no |

Under this outcome, the neural reranker is documented as recommended once provisioned, and the code default stays `lexical`. No worker-thread follow-up is triggered and nothing is removed.

## Quality: raw task counts (gating: 2026-12-19, core, held-out)

These are tasks with answer patterns, excluding engine failures (there were none). Unsupported tasks stay in, as in the pre-registered core sections. The snapshot has 32 held-out tasks; 24 have answer patterns.

| Budget | Scorable | D wins | D losses | Ties | Net | MRR C | MRR D | Δ MRR | Answer lost (C had, D not) | Answer gained |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 800 | 24 | 5 | 0 | 19 | 5 | 0.188 | 0.354 | +0.167 | 0 | 4 (TC-2, RN-2, SR-2, EQ-3) |
| 2,500 | 24 | 7 | 0 | 17 | 7 | 0.307 | 0.438 | +0.131 | 0 | 1 (TC-2) |
| 6,000 | 24 | 7 | 0 | 17 | 7 | 0.312 | 0.438 | +0.126 | 0 | 0 |

Tasks behind each count (first answer-bearing rank C → D; "–" means none):

- **Wins at 2,500 (7):** PE-3 4 → 2, TC-2 – → 1, RN-2 5 → 3 (unsupported on SearXNG), SR-2 3 → 1, NF-3 4 → 3, EQ-3 2 → 1, LF-3 2 → 1.
- **Losses at 2,500 (0):** none.
- **Ties at 2,500 (17):**
  - Same rank: SD-3 1 → 1, TC-3 1 → 1, TS-2 1 → 1, MS-2 1 → 1, CS-2 3 → 3, LF-2 1 → 1.
  - Neither has an answer-bearing passage: SD-2, RV-2, RV-3, PE-2, AU-2, AU-3, TS-3, SR-3, NF-2, EQ-2, MS-3.
- **Wins at 800 (5):** TC-2, RN-2, SR-2, EQ-3, LF-3. Losses: none. Ties: 19.
- **Wins at 6,000 (7):** PE-3, TC-2, RN-2, SR-2, NF-3, EQ-3, LF-3. Losses: none. Ties: 17.
- **Lost passages, under either definition:** none at any budget. This holds both for the task-level answer-bearing flag (with `answerMode: "all"`) and for "C presented any answer-bearing passage and D presented none".

Robustness checks (not gating):

- **Without the unsupported task RN-2:** 23 scorable tasks. At 2,500: 6 wins, 0 losses, Δ MRR +0.130 (0.312 → 0.442). At 800: 4 wins, 0 losses, +0.152. At 6,000: 6 wins, 0 losses, +0.125. Nothing lost. The quality criterion would still pass.
- **Sign test:** with 7 wins and 0 losses, a two-sided sign test gives p ≈ 0.016. The effect is consistent in direction. The sample is still small: 24 tasks, 17 of them ties.
- **Reproducibility:** re-running `eval:score` gave identical numbers. D's inference is deterministic on this machine.
- **Citation accuracy and token budget:** every D passage is verbatim (for example 197/197 held-out passages at 2,500), and no packed result went over budget (810 checked).

## Not gating

### Same snapshot, dev split (12 scorable tasks)

| Budget | D wins | D losses | Ties | Δ MRR | Lost |
| --- | --- | --- | --- | --- | --- |
| 800 | 2 (TS-1, CS-1) | 0 | 10 | +0.167 | 0 |
| 2,500 | 2 (TS-1 2 → 1, CS-1 3 → 1) | 0 | 10 | +0.097 | 0 |
| 6,000 | 2 | 0 | 10 | +0.097 | 0 |

The dev split points the same way: no losses and a higher MRR. With 2 wins it would not reach 4 net wins on its own.

### 2026-12-20-hybrid-s snapshot (48 held-out tasks run on 2026-12-20: 30 core + 18 supplementary)

The core set has 24 scorable tasks (NA-2 and NA-3 are not in this snapshot).

| Budget | D wins | D losses | Ties | MRR C | MRR D | Δ MRR | Lost | Gained |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 800 | 5 | 0 | 19 | 0.229 | 0.396 | +0.167 | 0 | TC-2, RN-2, SR-2, EQ-3 |
| 2,500 | 7 (PE-3, TC-2, RN-2, SR-2, NF-3, EQ-3, LF-3) | 0 | 17 | 0.349 | 0.479 | +0.131 | 0 | TC-2 |
| 6,000 | 8 (the seven, plus NF-2 – → 4) | 0 | 16 | 0.353 | 0.490 | +0.136 | 0 | NF-2 |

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

**Code-heavy categories got better, not worse.** The Technical group has 3 wins, no losses and no lost answers. In software_docs, api_usage and troubleshooting every task tied. github_repos has no answer-pattern tasks: GH-3 is navigational and failed under every variant, D included. The dev split agrees: TS-1 (troubleshooting) is a win. The hybrid-s snapshot gives the same Technical result (3 wins, 0 losses). The model is trained on English web passages. The concern was that code and identifiers would suffer, and no task here shows that. With 12 Technical tasks, 9 of them ties, a small negative effect on code-heavy queries cannot be ruled out.

## System measurements (`eval/reports/2026-12-20-perf.md`)

Machine: Apple M4, 10 cores, 16 GB, Node 24.14.0. The benchmark used 30 queries: the core held-out set without NA-2 and NA-3. Provider responses were replayed from `2026-12-19` with their recorded latency, so nothing was sent to SearXNG or any other engine. Pages were fetched live through the production guarded fetcher, with robots.txt respected.

| Measure | Lexical | Neural |
| --- | --- | --- |
| Total p50 / p95, warm | 2,532 / 8,025 ms | 2,740 / 8,211 ms |
| Rerank stage p50 / p95 / max, warm | 0 / 0 / 1 ms | 239 / 405 / 499 ms (deep mode, 48 pairs: 405 and 499 ms) |
| Rerank stage p50 / p95 / max, cold (model loads in the first search) | 0 / 1 / 1 ms | 337 / 532 / 613 ms; no deadline fallback |
| Peak RSS: warm / concurrency / cold max | 325 / 238 / 323 MB | 470 / 340 / 436 MB |
| RSS after start, before any search | 128 MB | 240 MB (model loaded in 141 ms) |
| CPU time, warm run (30 searches) | 11.7 s | 25.4 s |
| Longest stall per search, p95 (target ≤ 300 ms) | 60.5 ms | 77.7 ms |
| p99 stall in rerank windows: warm / concurrency / cold | – | 22.2 / 16.1 / 116.7 ms |
| Reranker fallbacks | – | 0 in the 56 searches that reached the reranker (27 warm, 27 cold, 2 concurrency) |
| 7-way concurrency | 3 ok, 3 `SEARCH_BUSY` (wait_timeout), 1 `SEARCH_BUSY` (queue_full) | same |

Measurement definitions (fixed before the run):

- **Rerank stage:** the `ms.rerank` field of the server's "Search completed" log, over searches that reached the reranker.
- **Event-loop stall:** a `monitorEventLoopDelay` sample (10 ms resolution) minus the 10 ms resolution. Each rerank call gets a fresh histogram. Windows are pooled by sample count.
- **Added peak RSS:** neural peak minus lexical peak for the same run. The gate uses the largest of the warm, concurrency and cold runs.

## Caveats

- **The first neural search per process stalls the event loop.** In every cold process the first rerank window includes model loading: hashing 23 MB, then creating the session. These windows stall by 117 ms at p99 and 131 ms at worst. This happens once per process, at the first neural search, and is not a warm-path cost. The gate criterion is warm, as in 07 ("Model initialisation: once per process … first neural search may be up to 0.5 s slower").
- **The eval scores every pair; production has a deadline.** In `eval:score`, D scores every shortlist pair under a 60 s stage deadline, so the result does not depend on machine load. Production cuts the rerank stage at 1.5 s. In the perf runs the slowest rerank took 613 ms (cold) and 499 ms (warm), with no deadline fallback, so production would have scored every pair in these runs too.
- **The concurrency run did not reach the reranker queue.** Two search slots and the 3 s slot wait admitted only 3 of the 7 searches, so at most 2 reranks overlapped. The reranker's own queue and `busy` fallback were not reached. This is the same for lexical and neural.
- **Live pages vary between runs.** The lexical and neural runs fetched the pages at different moments, so fetch timings differ between them for network reasons.
- **The task set is small.** Quality rests on 24 tasks, 17 of them ties. The direction is consistent across both snapshots and both splits, with no losses anywhere. The size of the gain is not precisely known.

## Not done here (outside this task's scope or permissions)

- **Recommendation wording.** The outcome table asks for the documentation and the `.env.example` comment to say "recommended once provisioned". The design docs are outside this worktree. `.env.example` was not opened, because this task's rules forbid reading `.env` files. Both edits are left to the owner or orchestrator.
- **`PROGRESS.md`** records gate G5 outside this worktree.
- **G5 also requires the lexical-only install (`npm ci --omit=optional`) to pass all tests.** That was not re-run here. Only `npm test` with the optional packages installed was run: 550 tests passed.
