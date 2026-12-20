# Evaluation report — snapshot 2026-12-20

- Snapshot: `2026-12-20`, code `bbcd5f124a6e54e0eac3b6eb4264c4e478720021` (dirty), SearXNG 2026.12.12+24d2ed53d, 13 engines enabled
- Task file: commit `59fd194d74d961beae36a281ef02dd8d6bb2f03d`; labels not frozen: 0 of 50
- Split: heldout. Budgets: 800, 2500, 6000. Provider: SearXNG only; Brave-only results excluded before the pipeline; no metered provider. Arm scored: searxng.
- Variants: A, B, C, C0, E, D. D: neural reranker cross-encoder/ms-marco-MiniLM-L6-v2 @ 233902d25c44, onnx/model_qint8_arm64.onnx, intra-op threads 2, every shortlist pair scored (60 s stage deadline, no production 1.5 s cut).
- Core set: 32 task(s); engine failures: 0 (excluded from ranking comparisons; 0 of them on unsupported tasks); unsupported on searxng: 2; missing from snapshot: 2. Sets are reported separately, never pooled.
- Supplementary set: 18 task(s); engine failures: 0 (excluded from ranking comparisons; 0 of them on unsupported tasks); unsupported on searxng: 0; missing from snapshot: 0. Sets are reported separately, never pooled.

## Engine status

| Split | Tasks | Engine-failure tasks | Mean unresponsive engines | Brave-only results dropped |
| --- | --- | --- | --- | --- |
| heldout | 30 | none | 0.13 | 0 |

Per engine over the 30 task(s) above (enabled engines from the snapshot manifest; Brave-derived results were dropped before ranking):

| Engine | Tasks answered | Tasks unresponsive | Reasons |
| --- | --- | --- | --- |
| arxiv | 2 | 0 |  |
| crossref | 2 | 0 |  |
| docker hub | 2 | 0 |  |
| fynd | 21 | 0 |  |
| mwmbl | 21 | 1 | timeout |
| openalex | 2 | 0 |  |
| pubmed | 0 | 2 | timeout |
| wikipedia | 1 | 1 | http_error |

## Search stage

Engine-failure tasks are counted here (as misses). Source recall and MRR are over tasks with `expectSources`.

| Split | Tasks | Engine failures | Source recall | Source MRR |
| --- | --- | --- | --- | --- |
| heldout | 30 | 0 | 6/21 (29%) | 0.18 |

## Retrieval stage

Engine failures excluded. Pages as read by the live snapshot run.

| Split | Tasks | Pages attempted | Pages read | Fetch success | Expected source read |
| --- | --- | --- | --- | --- | --- |
| heldout | 30 | 245 | 164 | 0.67 | 3/21 (14%) |

## Evidence stage (per variant)

Engine failures excluded. Answer-bearing: tasks with answer patterns whose packed result holds an answer-bearing passage. MRR, nDCG@5 and P@5 are over the presented passage list (by rank) with binary answer-bearing labels, averaged over tasks with answer patterns.

### heldout — budget 800

| Variant | Answer-bearing | MRR | nDCG@5 | P@5 | Duplicate rate | Hosts (mean) | Est. tokens (mean) | Freshness (mean) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 2/24 (8%) | 0.06 | 0.07 | 0.03 | 0.00 | 3.6 | 644 | 0.00 |
| B | 2/24 (8%) | 0.03 | 0.04 | 0.02 | 0.00 | 2.7 | 700 | 0.00 |
| C | 6/24 (25%) | 0.23 | 0.23 | 0.06 | 0.00 | 1.7 | 712 | 0.00 |
| C0 | 6/24 (25%) | 0.23 | 0.23 | 0.06 | 0.00 | 1.7 | 710 | 0.00 |
| E | 5/24 (21%) | 0.25 | 0.26 | 0.07 | 0.00 | 1.6 | 700 | 0.00 |
| D | 10/24 (42%) | 0.40 | 0.40 | 0.09 | 0.00 | 1.4 | 715 | 0.00 |

### heldout — budget 2500

| Variant | Answer-bearing | MRR | nDCG@5 | P@5 | Duplicate rate | Hosts (mean) | Est. tokens (mean) | Freshness (mean) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 3/24 (13%) | 0.06 | 0.06 | 0.03 | 0.01 | 6.0 | 1093 | 0.00 |
| B | 7/24 (29%) | 0.13 | 0.15 | 0.07 | 0.00 | 4.8 | 2095 | 0.00 |
| C | 11/24 (46%) | 0.35 | 0.38 | 0.13 | 0.00 | 3.0 | 2207 | 0.00 |
| C0 | 11/24 (46%) | 0.35 | 0.38 | 0.13 | 0.00 | 2.9 | 2210 | 0.00 |
| E | 12/24 (50%) | 0.30 | 0.31 | 0.12 | 0.01 | 2.7 | 2210 | 0.00 |
| D | 12/24 (50%) | 0.48 | 0.46 | 0.21 | 0.00 | 2.8 | 2232 | 0.00 |

### heldout — budget 6000

| Variant | Answer-bearing | MRR | nDCG@5 | P@5 | Duplicate rate | Hosts (mean) | Est. tokens (mean) | Freshness (mean) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 3/24 (13%) | 0.06 | 0.06 | 0.03 | 0.01 | 6.0 | 1093 | 0.00 |
| B | 11/24 (46%) | 0.29 | 0.29 | 0.13 | 0.00 | 4.9 | 3824 | 0.00 |
| C | 12/24 (50%) | 0.35 | 0.30 | 0.13 | 0.00 | 3.2 | 3649 | 0.00 |
| C0 | 12/24 (50%) | 0.35 | 0.30 | 0.13 | 0.00 | 3.1 | 3626 | 0.00 |
| E | 12/24 (50%) | 0.30 | 0.25 | 0.12 | 0.00 | 3.2 | 3824 | 0.00 |
| D | 13/24 (54%) | 0.49 | 0.45 | 0.23 | 0.00 | 3.4 | 3961 | 0.00 |

## Gate G4 (budget 2500)

Answer-bearing task counts; tasks with answer patterns, engine failures excluded. G4 passes when C ≥ A + 3 and C ≥ B + 3.

| Split | Scorable tasks | A | B | C | C − A | C − B | G4 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| heldout | 24 | 3 | 7 | 11 | 8 | 4 | pass |

Not gating: the same counts without tasks unsupported on searxng (RN-2, RN-3).

| Split | Scorable tasks | A | B | C | C − A | C − B |
| --- | --- | --- | --- | --- | --- | --- |
| heldout | 23 | 3 | 6 | 10 | 7 | 4 |

Unsupported on searxng, included in G4 above (answer-bearing A/B/C at 2500): RN-2 no/yes/yes

## Navigation penalty (C with NAV_PENALTY on vs C0 off)

Keep it on only if no task loses its answer-bearing passage and at least as many tasks improve in first-relevant rank as get worse.

| Split | Budget | Answer lost with penalty | Answer gained with penalty | First rank better | First rank worse | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| heldout | 800 | 0 | 0 | 0 | 0 | keep on |
| heldout | 2500 | 0 | 0 | 0 | 0 | keep on |
| heldout | 6000 | 0 | 0 | 0 | 0 | keep on |

## Per category (budget 2500)

### heldout

| Category | Tasks | Engine failures | Source recall | A answer-bearing | B answer-bearing | C answer-bearing | C0 answer-bearing | E answer-bearing | D answer-bearing |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| software_docs | 2 | 0 | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) |
| recent_versions | 2 | 0 | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) |
| programming_errors | 2 | 0 | – | 0/2 (0%) | 0/2 (0%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) |
| api_usage | 2 | 0 | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) |
| github_repos | 2 | 0 | 0/2 (0%) | – | – | – | – | – | – |
| tech_comparisons | 2 | 0 | 1/1 (100%) | 1/2 (50%) | 2/2 (100%) | 1/2 (50%) | 1/2 (50%) | 2/2 (100%) | 2/2 (100%) |
| troubleshooting | 2 | 0 | 0/1 (0%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) |
| recent_news | 2 | 0 | 0/1 (0%) | 0/1 (0%) | 1/1 (100%) | 1/1 (100%) | 1/1 (100%) | 1/1 (100%) | 1/1 (100%) |
| scientific_research | 2 | 0 | 2/2 (100%) | 0/2 (0%) | 0/2 (0%) | 2/2 (100%) | 2/2 (100%) | 2/2 (100%) | 2/2 (100%) |
| ambiguous | 2 | 0 | – | – | – | – | – | – | – |
| niche_factual | 2 | 0 | 2/2 (100%) | 0/2 (0%) | 0/2 (0%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) |
| exact_identifiers | 2 | 0 | 0/2 (0%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) |
| multi_source | 2 | 0 | 1/2 (50%) | 0/2 (0%) | 0/2 (0%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) | 1/2 (50%) |
| conflicting_sources | 2 | 0 | – | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) |
| long_form_docs | 2 | 0 | 0/2 (0%) | 0/2 (0%) | 2/2 (100%) | 2/2 (100%) | 2/2 (100%) | 2/2 (100%) | 2/2 (100%) |
| no_answer | 0 | 0 | – | – | – | – | – | – | – |

## Per task (budget 2500)

First answer-bearing rank per variant ("–": none; "n/a": no answer pattern). Hosts and senses are for C.

### heldout

| Task | Category | Status | Source rank | Pages read | A | B | C | C0 | E | D | Hosts (C) | Senses (C) | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SD-2 | software_docs | ok | not found | 0 | – | – | – | – | – | – | 0 |  |  |
| SD-3 | software_docs | ok | not found | 8 | – | – | 1 | 1 | 1 | 1 | 3 |  |  |
| RV-2 | recent_versions | ok | not found | 8 | – | – | – | – | – | – | 4 |  |  |
| RV-3 | recent_versions | ok | not found | 5 | – | – | – | – | – | – | 2 |  |  |
| PE-2 | programming_errors | ok | any | 8 | – | – | – | – | – | – | 2 |  |  |
| PE-3 | programming_errors | ok | any | 4 | – | – | 4 | 4 | 4 | 2 | 1 |  |  |
| AU-2 | api_usage | ok | not found | 3 | – | – | – | – | – | – | 3 |  |  |
| AU-3 | api_usage | ok | not found | 0 | – | – | – | – | – | – | 1 |  |  |
| GH-2 | github_repos | ok | not found | 5 | n/a | n/a | n/a | n/a | n/a | n/a | 1 |  |  |
| GH-3 | github_repos | ok | not found | 3 | n/a | n/a | n/a | n/a | n/a | n/a | 1 |  |  |
| TC-2 | tech_comparisons | ok | any | 8 | 8 | 6 | – | – | 8 | 1 | 2 |  |  |
| TC-3 | tech_comparisons | ok | 3 | 4 | – | 3 | 1 | 1 | 1 | 1 | 4 |  |  |
| TS-2 | troubleshooting | ok | not found | 7 | 1 | 3 | 1 | 1 | 4 | 1 | 4 |  |  |
| TS-3 | troubleshooting | ok | any | 5 | – | – | – | – | – | – | 3 |  |  |
| RN-2 | recent_news | ok (unsupported) | not found | 7 | – | 4 | 5 | 5 | 5 | 3 | 6 |  |  |
| RN-3 | recent_news | ok (unsupported) | any | 3 | n/a | n/a | n/a | n/a | n/a | n/a | 3 |  |  |
| SR-2 | scientific_research | ok | 1 | 8 | – | – | 3 | 3 | 3 | 1 | 2 |  |  |
| SR-3 | scientific_research | ok | 1 | 5 | – | – | 1 | 1 | 1 | 1 | 4 |  |  |
| AM-2 | ambiguous | ok | any | 8 | n/a | n/a | n/a | n/a | n/a | n/a | 4 | language (need 2) |  |
| AM-3 | ambiguous | ok | any | 7 | n/a | n/a | n/a | n/a | n/a | n/a | 5 | car (need 2) |  |
| NF-2 | niche_factual | ok | 3 | 5 | – | – | – | – | – | – | 3 |  |  |
| NF-3 | niche_factual | ok | 1 | 8 | – | – | 4 | 4 | 6 | 3 | 5 |  |  |
| EQ-2 | exact_identifiers | ok | not found | 0 | – | – | – | – | – | – | 0 |  |  |
| EQ-3 | exact_identifiers | ok | not found | 8 | 3 | 4 | 2 | 2 | 7 | 1 | 5 |  |  |
| MS-2 | multi_source | ok | not found | 8 | – | – | 1 | 1 | 1 | 1 | 3 |  |  |
| MS-3 | multi_source | ok | 9 | 8 | – | – | – | – | – | – | 4 |  |  |
| CS-2 | conflicting_sources | ok | any | 6 | – | 1 | 3 | 3 | 4 | 3 | 4 |  |  |
| CS-3 | conflicting_sources | ok | any | 5 | n/a | n/a | n/a | n/a | n/a | n/a | 3 |  |  |
| LF-2 | long_form_docs | ok | not found | 2 | – | 2 | 1 | 1 | 1 | 1 | 2 |  |  |
| LF-3 | long_form_docs | ok | not found | 8 | – | 4 | 2 | 2 | 2 | 1 | 6 |  |  |
| NA-2 | no_answer | missing | any |  |  |  |  |  |  |  |  |  |  |
| NA-3 | no_answer | missing | any |  |  |  |  |  |  |  |  |  |  |

## Variant D vs C (M5-T3 quality)

Tasks with answer patterns, engine failures excluded (unsupported tasks stay in, marked). Win: D ranks the first answer-bearing passage higher than C (a passage beats none); loss: lower; tie: same rank or neither has one. MRR over the same tasks. Lost, per task: the packed result is answer-bearing with C and not with D. Lost, per passage: D does not present one of C's answer-bearing passages (whitespace normalised: no D passage contains it, and no answer-bearing D passage is part of it), even if D presents other answer-bearing passages. Quality passes at budget 2500 when wins − losses ≥ 4 and MRR(D) − MRR(C) ≥ 0.05, and at no budget more than 1 task is lost; the verdict requires the loss limit under both readings.

### heldout

| Budget | Scorable | D wins | D losses | Ties | Net | MRR C | MRR D | Δ MRR | Lost, per task (C had, D not) | Lost, per passage (tasks) | Gained |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 800 | 24 | 5 | 0 | 19 | 5 | 0.229 | 0.396 | +0.167 | 0 | 0 | 4 (TC-2, RN-2, SR-2, EQ-3) |
| 2500 | 24 | 7 | 0 | 17 | 7 | 0.349 | 0.479 | +0.131 | 0 | 3 (SD-3: 1, NF-3: 1, EQ-3: 2) | 1 (TC-2) |
| 6000 | 24 | 8 | 0 | 16 | 8 | 0.353 | 0.490 | +0.136 | 0 | 1 (EQ-3: 2) | 1 (NF-2) |

Quality criterion (heldout): net wins 7 ≥ 4: yes; Δ MRR +0.131 ≥ 0.05: yes; lost ≤ 1 at every budget, per task: yes; per passage: no → **fail** (pass under the per-task reading only).

Per task (first answer-bearing rank C → D, outcome for D):

| Task | Category | C→D @800 | @800 | C→D @2500 | @2500 | C→D @6000 | @6000 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SD-2 | software_docs | – → – | tie | – → – | tie | – → – | tie |
| SD-3 | software_docs | – → – | tie | 1 → 1 | tie | 1 → 1 | tie |
| RV-2 | recent_versions | – → – | tie | – → – | tie | – → – | tie |
| RV-3 | recent_versions | – → – | tie | – → – | tie | – → – | tie |
| PE-2 | programming_errors | – → – | tie | – → – | tie | – → – | tie |
| PE-3 | programming_errors | – → – | tie | 4 → 2 | win | 4 → 2 | win |
| AU-2 | api_usage | – → – | tie | – → – | tie | – → – | tie |
| AU-3 | api_usage | – → – | tie | – → – | tie | – → – | tie |
| TC-2 | tech_comparisons | – → 1 | win | – → 1 | win | 6 → 1 | win |
| TC-3 | tech_comparisons | 1 → 1 | tie | 1 → 1 | tie | 1 → 1 | tie |
| TS-2 | troubleshooting | 1 → 1 | tie | 1 → 1 | tie | 1 → 1 | tie |
| TS-3 | troubleshooting | – → – | tie | – → – | tie | – → – | tie |
| RN-2 (unsupported) | recent_news | – → 2 | win | 5 → 3 | win | 5 → 3 | win |
| SR-2 | scientific_research | – → 1 | win | 3 → 1 | win | 3 → 1 | win |
| SR-3 | scientific_research | 1 → 1 | tie | 1 → 1 | tie | 1 → 1 | tie |
| NF-2 | niche_factual | – → – | tie | – → – | tie | – → 4 | win |
| NF-3 | niche_factual | – → – | tie | 4 → 3 | win | 5 → 3 | win |
| EQ-2 | exact_identifiers | – → – | tie | – → – | tie | – → – | tie |
| EQ-3 | exact_identifiers | – → 1 | win | 2 → 1 | win | 2 → 1 | win |
| MS-2 | multi_source | 1 → 1 | tie | 1 → 1 | tie | 1 → 1 | tie |
| MS-3 | multi_source | – → – | tie | – → – | tie | – → – | tie |
| CS-2 | conflicting_sources | – → – | tie | 3 → 3 | tie | 3 → 3 | tie |
| LF-2 | long_form_docs | 1 → 1 | tie | 1 → 1 | tie | 1 → 1 | tie |
| LF-3 | long_form_docs | 2 → 1 | win | 2 → 1 | win | 2 → 1 | win |

Per category group (budget 2500; code-heavy = Technical), then per category:

| Group / category | Scorable | D wins | D losses | Ties | Net | MRR C | MRR D | Δ MRR | Lost | Win tasks | Loss tasks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Technical** (code-heavy) | 12 | 3 | 0 | 9 | 3 | 0.354 | 0.458 | +0.104 | 0 | PE-3, EQ-3, LF-3 | – |
| **Research** | 8 | 3 | 0 | 5 | 3 | 0.448 | 0.667 | +0.219 | 0 | TC-2, SR-2, NF-3 | – |
| **Current** | 3 | 1 | 0 | 2 | 1 | 0.067 | 0.111 | +0.044 | 0 | RN-2 | – |
| **Judgement** | 1 | 0 | 0 | 1 | 0 | 0.333 | 0.333 | +0.000 | 0 | – | – |
| Technical / api_usage | 2 | 0 | 0 | 2 | 0 | 0.000 | 0.000 | +0.000 | 0 | – | – |
| Technical / exact_identifiers | 2 | 1 | 0 | 1 | 1 | 0.250 | 0.500 | +0.250 | 0 | EQ-3 | – |
| Technical / github_repos | 0 | 0 | 0 | 0 | 0 | – | – | – | 0 | – | – |
| Technical / long_form_docs | 2 | 1 | 0 | 1 | 1 | 0.750 | 1.000 | +0.250 | 0 | LF-3 | – |
| Technical / programming_errors | 2 | 1 | 0 | 1 | 1 | 0.125 | 0.250 | +0.125 | 0 | PE-3 | – |
| Technical / software_docs | 2 | 0 | 0 | 2 | 0 | 0.500 | 0.500 | +0.000 | 0 | – | – |
| Technical / troubleshooting | 2 | 0 | 0 | 2 | 0 | 0.500 | 0.500 | +0.000 | 0 | – | – |
| Research / multi_source | 2 | 0 | 0 | 2 | 0 | 0.500 | 0.500 | +0.000 | 0 | – | – |
| Research / niche_factual | 2 | 1 | 0 | 1 | 1 | 0.125 | 0.167 | +0.042 | 0 | NF-3 | – |
| Research / scientific_research | 2 | 1 | 0 | 1 | 1 | 0.667 | 1.000 | +0.333 | 0 | SR-2 | – |
| Research / tech_comparisons | 2 | 1 | 0 | 1 | 1 | 0.500 | 1.000 | +0.500 | 0 | TC-2 | – |
| Current / recent_news | 1 | 1 | 0 | 0 | 1 | 0.200 | 0.333 | +0.133 | 0 | RN-2 | – |
| Current / recent_versions | 2 | 0 | 0 | 2 | 0 | 0.000 | 0.000 | +0.000 | 0 | – | – |
| Judgement / ambiguous | 0 | 0 | 0 | 0 | 0 | – | – | – | 0 | – | – |
| Judgement / conflicting_sources | 1 | 0 | 0 | 1 | 0 | 0.333 | 0.333 | +0.000 | 0 | – | – |
| Judgement / no_answer | 0 | 0 | 0 | 0 | 0 | – | – | – | 0 | – | – |

D reranker outcomes over 3 budget(s): neural: 81; no rerank (no passages or all BM25 zero): 9. Mean pairs scored per rerank: 31.1.

## Core set: unsupported tasks

Tasks with no engine for their category on arm `searxng`. The pre-registered core sections and Gate G4 above keep them, marked "(unsupported)", as the rule was registered; the non-gating line under G4 and the sections below leave them out.

| Split | Unsupported | Tasks |
| --- | --- | --- |
| heldout | 2 | RN-2, RN-3 |

## Core set: navigational tasks

Success: the expected source is among the listed sources.

| Split | Budget | A | B | C | C0 | E | D |
| --- | --- | --- | --- | --- | --- | --- | --- |
| heldout | 800 | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) |
| heldout | 2500 | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) |
| heldout | 6000 | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) |

## Core set: citation accuracy

Each evidence passage must occur verbatim (whitespace normalised) in the converted page it cites (provider excerpts: in the excerpt text; snippets: in the snippet). A presents search snippets: n/a.

| Split | Budget | A | B | C | C0 | E | D |
| --- | --- | --- | --- | --- | --- | --- | --- |
| heldout | 800 | n/a | 79/79 (100%) | 74/74 (100%) | 72/72 (100%) | 73/73 (100%) | 58/58 (100%) |
| heldout | 2500 | n/a | 154/154 (100%) | 228/228 (100%) | 228/228 (100%) | 269/269 (100%) | 209/209 (100%) |
| heldout | 6000 | n/a | 155/155 (100%) | 317/317 (100%) | 315/315 (100%) | 398/398 (100%) | 323/323 (100%) |

No citation violations.

## Core set: token budget check

Packed results checked: 504; over budget (estimated or re-measured): 0.

## Supplementary set

Rubric-scored tasks (`X-`). Reported on their own; no number here is pooled with the core set.

## Supplementary set: engine status and retrieval

Unsupported tasks excluded. Pages as read by the live snapshot run.

| Split | Tasks | Engine-failure tasks | Mean unresponsive engines | Pages attempted | Pages read | Fetch success |
| --- | --- | --- | --- | --- | --- | --- |
| heldout | 18 | none | 0.00 | 106 | 88 | 0.83 |

## Supplementary set: per task (budget 2500, variant C)

Facets covered of total, sides present, distinct registrable domains, distinct source types, freshness, primary-source share, tokens per covered facet.

### heldout

| Task | Category | Status | Facets | Sides | Domains | Types | Freshness | Primary share | Tokens / facet | Facets (A) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| X-EX-2 | exploratory | ok | 2/4 |  | 2 | 1 |  | 0.00 | 1236 | 0/4 |
| X-EX-3 | exploratory | ok | 0/4 |  | 0 | 0 |  | – | – | 0/4 |
| X-EX-4 | exploratory | ok | 0/4 |  | 1 | 1 |  | 0.00 | – | 0/4 |
| X-CO-2 | community_opinion | ok | 0/3 | 0 | 2 | 2 |  | 0.50 | – | 0/3 |
| X-CO-3 | community_opinion | ok | 0/4 | 0 | 1 | 1 | 0.00 | 0.00 | – | 0/4 |
| X-CO-4 | community_opinion | ok | 1/3 | 0 | 2 | 1 |  | 0.00 | 2498 | 0/3 |
| X-AD-2 | adoption | ok | 2/3 |  | 2 | 1 | 0.00 | 0.00 | 1211 | 1/3 |
| X-AD-3 | adoption | ok | 1/3 |  | 2 | 1 | 0.00 | 0.00 | 2466 | 0/3 |
| X-AD-4 | adoption | ok | 2/3 | 0 | 3 | 2 | 0.00 | 0.00 | 1221 | 1/3 |
| X-CP-2 | comparison | ok | 1/3 | 2 | 3 | 2 |  | 0.00 | 2473 | 0/3 |
| X-CP-3 | comparison | ok | 0/3 |  | 3 | 1 |  | 0.00 | – | 0/3 |
| X-CP-4 | comparison | ok | 1/4 |  | 6 | 1 | 0.50 | 0.00 | 2475 | 1/4 |
| X-CU-2 | current_info | ok | 0/4 |  | 1 | 1 | 0.00 | 0.00 | – | 0/4 |
| X-CU-3 | current_info | ok | 0/3 |  | 2 | 1 | – | 0.00 | – | 1/3 |
| X-CU-4 | current_info | ok | 0/4 |  | 2 | 2 | – | 0.00 | – | 1/4 |
| X-CM-2 | company | ok | 2/3 |  | 2 | 1 | 1.00 | 0.00 | 1250 | 0/3 |
| X-CM-3 | company | ok | 0/2 |  | 3 | 2 | 0.00 | 0.33 | – | 0/2 |
| X-CM-4 | company | ok | 0/3 |  | 3 | 1 | 0.50 | 0.00 | – | 0/3 |

## Supplementary set: variant D vs C (facet coverage)

Tasks with facets, unsupported and engine failures excluded. More/fewer: tasks where D covers more/fewer facets than C. Coverage: mean facets covered ÷ facets. Not gating.

### Supplementary set: heldout

| Budget | Tasks | Coverage C | Coverage D | Facets covered C | Facets covered D | D more | D fewer | Same |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 800 | 18 | 0.07 | 0.16 | 4 | 9 | 4 | 0 | 14 |
| 2500 | 18 | 0.21 | 0.26 | 12 | 15 | 3 | 0 | 15 |
| 6000 | 18 | 0.26 | 0.29 | 15 | 17 | 3 | 2 | 13 |

| Task | Category | C → D @800 | C → D @2500 | C → D @6000 |
| --- | --- | --- | --- | --- |
| X-EX-2 | exploratory | 0 → 0 of 4 | 2 → 2 of 4 | 2 → 3 of 4 |
| X-EX-3 | exploratory | 0 → 0 of 4 | 0 → 0 of 4 | 0 → 0 of 4 |
| X-EX-4 | exploratory | 0 → 0 of 4 | 0 → 0 of 4 | 0 → 0 of 4 |
| X-CO-2 | community_opinion | 0 → 1 of 3 | 0 → 1 of 3 | 0 → 1 of 3 |
| X-CO-3 | community_opinion | 0 → 0 of 4 | 0 → 0 of 4 | 0 → 0 of 4 |
| X-CO-4 | community_opinion | 1 → 1 of 3 | 1 → 1 of 3 | 1 → 1 of 3 |
| X-AD-2 | adoption | 1 → 1 of 3 | 2 → 2 of 3 | 3 → 2 of 3 |
| X-AD-3 | adoption | 1 → 1 of 3 | 1 → 1 of 3 | 2 → 1 of 3 |
| X-AD-4 | adoption | 0 → 1 of 3 | 2 → 2 of 3 | 2 → 2 of 3 |
| X-CP-2 | comparison | 0 → 0 of 3 | 1 → 2 of 3 | 2 → 2 of 3 |
| X-CP-3 | comparison | 0 → 0 of 3 | 0 → 0 of 3 | 0 → 0 of 3 |
| X-CP-4 | comparison | 1 → 1 of 4 | 1 → 1 of 4 | 1 → 1 of 4 |
| X-CU-2 | current_info | 0 → 0 of 4 | 0 → 0 of 4 | 0 → 0 of 4 |
| X-CU-3 | current_info | 0 → 0 of 3 | 0 → 0 of 3 | 0 → 0 of 3 |
| X-CU-4 | current_info | 0 → 1 of 4 | 0 → 1 of 4 | 0 → 2 of 4 |
| X-CM-2 | company | 0 → 2 of 3 | 2 → 2 of 3 | 2 → 2 of 3 |
| X-CM-3 | company | 0 → 0 of 2 | 0 → 0 of 2 | 0 → 0 of 2 |
| X-CM-4 | company | 0 → 0 of 3 | 0 → 0 of 3 | 0 → 0 of 3 |

D reranker outcomes over 3 budget(s): neural: 48; no rerank (no passages or all BM25 zero): 6. Mean pairs scored per rerank: 26.8.

## Supplementary set: unsupported tasks

Tasks with no engine for their category on arm `searxng`: counted here only, excluded from success and failure counts.

| Split | Unsupported | Tasks |
| --- | --- | --- |
| heldout | 0 | none |

## Supplementary set: rubric (tasks with facets)

Means over tasks with facets (unsupported and engine failures excluded). Facet coverage: facets whose pattern matches a presented passage ÷ facets. Sides: positions present (0–2; tasks with sides). Domains: distinct registrable domains among evidence sources. Types: distinct source types (primary = the task's primary domains; community/blog by the table in eval/rubric.ts; else other). Freshness: dated evidence sources inside `windowDays` (tasks with a window and a dated source). Tokens / facet: estimated tokens ÷ covered facets (tasks covering none are counted in "none covered").

### Supplementary set: heldout — budget 800

| Variant | Tasks | Facet coverage | Sides present | Domains | Types | Freshness | Primary share | Tokens / facet | None covered |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 18 | 0.08 | 0.20 (n=5) | 3.5 | 1.3 | – | 0.06 | 697 | 13 |
| B | 18 | 0.05 | 0.40 (n=5) | 2.4 | 1.2 | 0.22 (n=9) | 0.03 | 737 | 15 |
| C | 18 | 0.07 | 0.00 (n=5) | 1.4 | 1.1 | 0.31 (n=8) | 0.02 | 722 | 14 |
| C0 | 18 | 0.07 | 0.00 (n=5) | 1.3 | 1.0 | 0.36 (n=7) | 0.00 | 722 | 14 |
| E | 18 | 0.09 | 0.00 (n=5) | 1.3 | 1.1 | 0.31 (n=8) | 0.03 | 734 | 13 |
| D | 18 | 0.16 | 0.00 (n=5) | 1.2 | 0.9 | 0.25 (n=8) | 0.12 | 692 | 10 |

### Supplementary set: heldout — budget 2500

| Variant | Tasks | Facet coverage | Sides present | Domains | Types | Freshness | Primary share | Tokens / facet | None covered |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 18 | 0.08 | 0.20 (n=5) | 5.8 | 1.5 | – | 0.04 | 1137 | 13 |
| B | 18 | 0.17 | 0.60 (n=5) | 4.8 | 1.4 | 0.18 (n=9) | 0.01 | 1945 | 10 |
| C | 18 | 0.21 | 0.40 (n=5) | 2.2 | 1.2 | 0.22 (n=9) | 0.05 | 1854 | 10 |
| C0 | 18 | 0.23 | 0.40 (n=5) | 2.3 | 1.2 | 0.22 (n=9) | 0.04 | 1701 | 10 |
| E | 18 | 0.19 | 0.40 (n=5) | 2.2 | 1.2 | 0.22 (n=9) | 0.05 | 1867 | 11 |
| D | 18 | 0.26 | 0.40 (n=5) | 2.6 | 1.2 | 0.20 (n=9) | 0.03 | 1720 | 8 |

### Supplementary set: heldout — budget 6000

| Variant | Tasks | Facet coverage | Sides present | Domains | Types | Freshness | Primary share | Tokens / facet | None covered |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 18 | 0.08 | 0.20 (n=5) | 5.8 | 1.5 | – | 0.04 | 1137 | 13 |
| B | 18 | 0.31 | 0.60 (n=5) | 4.8 | 1.4 | 0.18 (n=9) | 0.01 | 3060 | 7 |
| C | 18 | 0.26 | 0.40 (n=5) | 2.4 | 1.2 | 0.28 (n=9) | 0.05 | 2246 | 10 |
| C0 | 18 | 0.26 | 0.40 (n=5) | 2.5 | 1.2 | 0.28 (n=9) | 0.04 | 2250 | 10 |
| E | 18 | 0.26 | 0.40 (n=5) | 2.4 | 1.2 | 0.28 (n=9) | 0.05 | 2319 | 10 |
| D | 18 | 0.29 | 0.60 (n=5) | 2.8 | 1.2 | 0.22 (n=9) | 0.03 | 2982 | 8 |

## Supplementary set: citation accuracy

Each evidence passage must occur verbatim (whitespace normalised) in the converted page it cites (provider excerpts: in the excerpt text; snippets: in the snippet). A presents search snippets: n/a.

| Split | Budget | A | B | C | C0 | E | D |
| --- | --- | --- | --- | --- | --- | --- | --- |
| heldout | 800 | n/a | 43/43 (100%) | 35/35 (100%) | 33/33 (100%) | 38/38 (100%) | 27/27 (100%) |
| heldout | 2500 | n/a | 89/89 (100%) | 124/124 (100%) | 121/121 (100%) | 160/160 (100%) | 101/101 (100%) |
| heldout | 6000 | n/a | 89/89 (100%) | 177/177 (100%) | 179/179 (100%) | 227/227 (100%) | 181/181 (100%) |

No citation violations.

## Supplementary set: token budget check

Packed results checked: 324; over budget (estimated or re-measured): 0.

