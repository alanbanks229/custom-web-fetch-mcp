import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { DocumentService, RetrievedDocument } from '../src/services/document.js';
import { WebFetchError } from '../src/services/errors.js';
import { ENVELOPE_SHARE, estimateTokens, type SearchMode } from '../src/search/budget.js';
import { createSelector, queryTerms, rankCandidates, type CandidatePolicy, type RankedCandidate, type Selector } from '../src/search/candidates.js';
import { chunkDocument, type Chunk } from '../src/search/chunker.js';
import type { WebSearchResult } from '../src/search/contract.js';
import { EVIDENCE_POOL_BALANCED, EVIDENCE_POOL_DEEP, selectEvidence, type SelectedPassage } from '../src/search/evidence.js';
import { rankLexical, type LexicalDoc } from '../src/search/lexical.js';
import { createDeadline, KeyedSemaphore, PAGE_BODY_MAX_BYTES, PAGE_FETCHES_PER_HOST, PASSAGES_PER_SEARCH, resolveModeProfiles } from '../src/search/limits.js';
import { normaliseDomains, planQueries } from '../src/search/query.js';
import { createNeuralReranker, DEFAULT_MANIFEST_PATH } from '../src/search/neural-reranker.js';
import {
  buildShortlist,
  createLexicalReranker,
  evidenceEligibility,
  RerankerFallbackError,
  SHORTLIST_BALANCED,
  SHORTLIST_DEEP,
  type Reranker,
  type RerankerFallbackReason
} from '../src/search/reranker.js';
import { retrievePages, type RetrievalResult } from '../src/search/retrieval.js';
import type { SearchCandidate } from '../src/search/types.js';
import { createLogger } from '../src/utils/logger.js';
import { packDiscovery, packReading } from '../src/search/web-search.js';
import {
  REPORTS_DIR,
  SNAPSHOTS_DIR,
  SUPPLEMENTARY_TASKS_FILE,
  TASKS_FILE,
  loadTasks,
  parseFlags,
  parseSplit,
  type EvalArm,
  type EvalTask,
  type SnapshotManifest,
  type Split,
  type SplitOption,
  type StoredDocument,
  type TaskSet,
  type TaskSetOption,
  type TaskSnapshot
} from './common.js';
import {
  compilePatterns,
  distinctHosts,
  duplicateRate,
  firstExpectedSourceRank,
  FRESHNESS_WINDOW_DAYS,
  freshnessShare,
  hasAnswer,
  isAnswerBearing,
  matchesExpectedSource,
  mean,
  ndcgAtK,
  precisionAtK,
  reciprocalRank,
  sensesCovered
} from './metrics.js';
import {
  checkBudget,
  checkCitations,
  navigationalSuccess,
  presented,
  rubricMetrics,
  type BudgetCheck,
  type CitationResult,
  type RubricMetrics
} from './rubric.js';

/**
 * `npm run eval:score` (M4-T5): replays ranking variants offline on a snapshot, with the real
 * stage functions, and writes a Markdown report. Makes no network request: provider responses
 * and pages come from the snapshot files only.
 *
 * Variants (07 — Variants):
 *   A  search snippets only (discovery packing)
 *   B  pages read, each cut from the top at an equal share of the budget
 *   C  lexical ranking + redundancy-aware evidence selection (the default pipeline)
 *   C0 C with NAV_PENALTY off (the navigation-penalty decision)
 *   E  C without redundancy-aware selection (plain top-N)
 *   D  C plus the real neural reranker (M5-T3); scored only when a reranker is passed in
 *      (`ScoreOptions.neural`; the command line loads the provisioned model)
 */

export const DEFAULT_BUDGETS = [800, 2_500, 6_000] as const;
export const GATE_BUDGET = 2_500;
/** The variants every run scores (and eval:hybrid scores). D is added on top when a neural reranker is given. */
export const VARIANTS = ['A', 'B', 'C', 'C0', 'E'] as const;
export const NEURAL_VARIANT = 'D' as const;
export type Variant = (typeof VARIANTS)[number] | typeof NEURAL_VARIANT;
const MAX_RESULTS = 10;
const REPLAY_MAX_PAGES = 8;

// ── Replay seams ──────────────────────────────────────────────────────────────────────────────

/** The error the fetcher would have thrown for a recorded failure code (round-trips classifyFetchError). */
export function errorForFailure(code: string): Error {
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return new WebFetchError('HTTP_ERROR', `HTTP ${http[1]}`, { statusCode: Number(http[1]) });
  switch (code) {
    case 'timeout':
      return new WebFetchError('TIMEOUT', 'recorded timeout');
    case 'unsafe_url':
      return new WebFetchError('UNSAFE_URL', 'recorded unsafe_url');
    case 'too_large':
      return new WebFetchError('SIZE_LIMIT', 'recorded too_large');
    case 'unsupported_type':
      return new WebFetchError('UNSUPPORTED_CONTENT', 'recorded unsupported_type');
    case 'robots_disallowed':
      return new WebFetchError('ACCESS_DENIED', 'recorded robots_disallowed', { details: 'robots_txt' });
    default:
      return new WebFetchError('NETWORK', `recorded ${code}`);
  }
}

/** Serves recorded pages; a URL the snapshot never fetched fails as `network` and is counted. */
export function replayDocuments(snapshot: TaskSnapshot): { service: DocumentService; misses: string[] } {
  const byUrl = new Map<string, TaskSnapshot['documents'][number]>();
  for (const record of snapshot.documents) byUrl.set(record.url, record);
  const misses: string[] = [];
  const service: DocumentService = async (request) => {
    const record = byUrl.get(request.url);
    if (!record) {
      misses.push(request.url);
      throw new WebFetchError('NETWORK', 'not in snapshot');
    }

    if (!record.ok) throw errorForFailure(record.failure);
    return toRetrieved(record.document);
  };
  return { service, misses };
}

function toRetrieved(document: StoredDocument): RetrievedDocument {
  return { ...document, contentKind: document.contentKind as RetrievedDocument['contentKind'], metadata: document.metadata as RetrievedDocument['metadata'] };
}

/** Provider responses per query index, as the pipeline received them. */
export function replayResponses(snapshot: TaskSnapshot): SearchCandidate[][] {
  const responses: SearchCandidate[][] = [];
  for (const record of snapshot.provider) responses[record.queryIndex] = [...record.candidates];
  for (let i = 0; i < responses.length; i += 1) responses[i] ??= [];
  return responses.length > 0 ? responses : [[]];
}

// ── Per-task replay ───────────────────────────────────────────────────────────────────────────

interface Reading {
  readonly selector: Selector;
  readonly retrieval?: RetrievalResult;
  readonly target: number;
  readonly selectedOrder: ReadonlyMap<string, number>;
}

interface PassageSource {
  readonly sourceIndex: number;
  readonly candidate: RankedCandidate;
  readonly document?: RetrievedDocument;
  readonly truncated: boolean;
}

interface PassageRanking {
  readonly sources: readonly PassageSource[];
  readonly passages: number;
  readonly selected: readonly SelectedPassage[];
  readonly ranking: 'lexical' | 'neural' | 'none';
  readonly allZero: boolean;
  /** The reranker outcome (absent when no reranker ran: no passages, or every BM25 score zero). */
  readonly rerank?: RerankSummary;
}

/** What the reranker did for one packed result (reported for D). */
export interface RerankSummary {
  readonly ranking: 'lexical' | 'neural';
  readonly rerankedCount: number;
  readonly shortlist: number;
  readonly fallback?: RerankerFallbackReason;
}

export interface Replay {
  readonly task: EvalTask;
  readonly snapshot: TaskSnapshot;
  readonly mode: SearchMode;
  readonly queries: readonly string[];
  readonly ranked: readonly RankedCandidate[];
  readonly reading?: Reading;
  readonly replayMisses: readonly string[];
}

/**
 * Live page reading for an in-memory replay (eval:hybrid): pages come from `documents` (a guarded,
 * shared document service) instead of the snapshot's recorded pages, under the production timeouts.
 */
export interface LiveReading {
  readonly documents: DocumentService;
  readonly deadlineMs?: number;
  readonly pageTimeoutMs?: number;
  readonly pageCap?: number;
}

export async function replayTask(task: EvalTask, snapshot: TaskSnapshot, policy?: CandidatePolicy, live?: LiveReading): Promise<Replay> {
  const mode: SearchMode = task.args.mode ?? 'balanced';
  const profile = resolveModeProfiles()[mode];
  const includeDomains = normaliseDomains(task.args.includeDomains);
  const excludeDomains = normaliseDomains(task.args.excludeDomains);
  const queries = planQueries({ query: task.query, alternateQueries: task.args.alternateQueries }, profile.alternates).queries;
  const { ranked } = rankCandidates(replayResponses(snapshot), { includeDomains, excludeDomains, ...(policy ? { policy } : {}) });
  if (mode === 'discovery') return { task, snapshot, mode, queries, ranked, replayMisses: [] };

  const order = new Map<string, number>();
  const inner = createSelector(ranked, {
    diversity: includeDomains.length === 0,
    queryTerms: queryTerms(queries[0]),
    ...(mode === 'balanced' ? { excerptAware: { freshness: Boolean(task.args.freshness) } } : {})
  });
  const selector: Selector = {
    excerptOnly: inner.excerptOnly,
    cachedFailures: inner.cachedFailures,
    eligible: inner.eligible,
    next() {
      const candidate = inner.next();
      if (candidate && !order.has(candidate.key)) order.set(candidate.key, order.size);
      return candidate;
    }
  };

  const { service, misses } = live ? { service: live.documents, misses: [] as string[] } : replayDocuments(snapshot);
  let retrieval: RetrievalResult | undefined;
  if (ranked.length > 0) {
    const deadline = createDeadline(live?.deadlineMs ?? profile.deadlineMs);
    try {
      retrieval = await retrievePages({
        selector,
        pages: REPLAY_MAX_PAGES,
        replacements: profile.replacements,
        pageTimeoutMs: live?.pageTimeoutMs ?? profile.pageTimeoutMs,
        pageCap: live?.pageCap ?? PAGE_BODY_MAX_BYTES,
        deadline,
        signal: deadline.signal,
        fetchPerHost: new KeyedSemaphore(PAGE_FETCHES_PER_HOST),
        document: service
      });
    } finally {
      deadline.dispose();
    }
  }

  return {
    task,
    snapshot,
    mode,
    queries,
    ranked,
    reading: { selector, retrieval, target: Math.min(REPLAY_MAX_PAGES, selector.eligible), selectedOrder: order },
    replayMisses: misses
  };
}

/** Variant C (and C0, E, D): the passage stage of web-search.ts with the evaluation switches. */
export async function rankPassagesForEval(
  replay: Replay,
  limit: number,
  options: { navPenalty: boolean; diversity: boolean; reranker?: Reranker }
): Promise<PassageRanking> {
  const reading = replay.reading as Reading;
  const rankOf = new Map(replay.ranked.map((candidate, index) => [candidate.key, index]));
  const selectionOrder = (candidate: RankedCandidate) => reading.selectedOrder.get(candidate.key) ?? replay.ranked.length + (rankOf.get(candidate.key) ?? 0);
  const pages = [...(reading.retrieval?.pages ?? [])].sort((a, b) => selectionOrder(a.candidate) - selectionOrder(b.candidate));
  const inputs = [
    ...pages.map(({ candidate, document }) => ({ candidate, document: document as RetrievedDocument | undefined, markdown: document.markdown, title: candidate.title || document.title || '' })),
    ...reading.selector.excerptOnly.map((candidate) => ({ candidate, document: undefined, markdown: (candidate.excerpts ?? []).join('\n\n'), title: candidate.title }))
  ];
  const sources: PassageSource[] = [];
  const docs: LexicalDoc[] = [];
  for (const [sourceIndex, entry] of inputs.entries()) {
    const room = PASSAGES_PER_SEARCH - docs.length;
    const { chunks, truncated } = room > 0 ? chunkDocument(entry.markdown, sourceIndex, entry.document ? {} : { kind: 'provider_excerpt' }) : { chunks: [], truncated: true };
    const kept = chunks.slice(0, Math.max(0, room));
    for (const chunk of kept) docs.push({ chunk, title: entry.title });
    sources.push({ sourceIndex, candidate: entry.candidate, document: entry.document, truncated: truncated || kept.length < chunks.length });
  }

  if (docs.length === 0) return { sources, passages: 0, selected: [], ranking: 'none', allZero: false };
  const pool = replay.mode === 'deep' ? EVIDENCE_POOL_DEEP : EVIDENCE_POOL_BALANCED;
  const lexical = rankLexical(replay.queries, docs, { navPenalty: options.navPenalty });
  if (lexical.allZero) {
    const selected = selectEvidence(lexical.ranked, { pool, budgetTokens: limit, eligible: () => true, diversity: options.diversity });
    return { sources, passages: docs.length, selected, ranking: 'lexical', allZero: true };
  }

  const fetched = new Set(sources.filter((source) => source.document).map((source) => source.sourceIndex));
  const { shortlist, rest } = buildShortlist(lexical.ranked, replay.mode === 'deep' ? SHORTLIST_DEEP : SHORTLIST_BALANCED, (i) => fetched.has(i));
  const reranker = options.reranker ?? createLexicalReranker();
  const outcome = await reranker.rerank(replay.queries[0], shortlist, { signal: new AbortController().signal, deadlineMs: 60_000 });
  const eligible = evidenceEligibility(outcome, lexical.ranked);
  const selected = selectEvidence([...outcome.ranked, ...rest], { pool, budgetTokens: limit, eligible, diversity: options.diversity });
  const rerank: RerankSummary = {
    ranking: outcome.ranking,
    rerankedCount: outcome.rerankedCount,
    shortlist: shortlist.length,
    ...(outcome.fallback ? { fallback: outcome.fallback } : {})
  };
  return { sources, passages: docs.length, selected, ranking: outcome.ranking, allZero: false, rerank };
}

/** Variant B: one passage per read page, its Markdown cut from the top at an equal share of the budget. */
export function truncationPassages(replay: Replay, limit: number): PassageRanking {
  const reading = replay.reading as Reading;
  const rankOf = new Map(replay.ranked.map((candidate, index) => [candidate.key, index]));
  const selectionOrder = (candidate: RankedCandidate) => reading.selectedOrder.get(candidate.key) ?? replay.ranked.length + (rankOf.get(candidate.key) ?? 0);
  const pages = [...(reading.retrieval?.pages ?? [])].sort((a, b) => selectionOrder(a.candidate) - selectionOrder(b.candidate));
  if (pages.length === 0) return { sources: [], passages: 0, selected: [], ranking: 'none', allZero: false };
  const shareTokens = Math.max(1, Math.floor(((1 - ENVELOPE_SHARE) * limit) / pages.length));
  const sources: PassageSource[] = [];
  const selected: SelectedPassage[] = [];
  pages.forEach(({ candidate, document }, sourceIndex) => {
    const text = cutToTokens(document.markdown, shareTokens);
    sources.push({ sourceIndex, candidate, document, truncated: text.length < document.markdown.length });
    if (text) selected.push({ sourceIndex, firstIndex: 0, headingPath: [], text, rank: sourceIndex + 1, corroboratedBy: [] });
  });
  return { sources, passages: selected.length, selected, ranking: 'none', allZero: false };
}

/** The longest prefix whose JSON string is estimated at ≤ `tokens`, cut back to a line end when one is near. */
export function cutToTokens(text: string, tokens: number): string {
  if (estimateTokens(JSON.stringify(text)) <= tokens) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(JSON.stringify(text.slice(0, mid))) <= tokens) low = mid;
    else high = mid - 1;
  }

  const prefix = text.slice(0, low);
  const lineEnd = prefix.lastIndexOf('\n');
  return (lineEnd > prefix.length * 0.5 ? prefix.slice(0, lineEnd) : prefix).trimEnd();
}

function baseEnvelope(replay: Replay, limit: number, reading: boolean): WebSearchResult {
  const pagesRead = replay.reading?.retrieval?.pages.length ?? 0;
  const status = replay.ranked.length === 0 ? 'no_results' : reading && pagesRead < (replay.reading?.target ?? 0) ? 'partial' : 'ok';
  const args = replay.task.args;
  return {
    ok: true,
    query: replay.task.query,
    status,
    mode: reading ? replay.mode : 'discovery',
    contentTrust: 'untrusted_web_content',
    applied: {
      category: args.category ?? 'general',
      ...(args.freshness ? { freshness: { requested: args.freshness, providerFilter: replay.snapshot.provider.some((record) => record.timeRangeApplied) } } : {}),
      ...(args.includeDomains?.length ? { includeDomains: normaliseDomains(args.includeDomains) } : {}),
      ...(args.excludeDomains?.length ? { excludeDomains: normaliseDomains(args.excludeDomains) } : {})
    },
    sources: [],
    evidence: [],
    diagnostics: {
      ranking: 'none',
      engines: { unresponsive: replay.snapshot.enginesUnresponsive.slice(0, 8).map((entry) => ({ engine: entry.engine, reason: entry.reason as never })) },
      counts: { candidates: replay.ranked.length, pagesAttempted: 0, pagesFetched: 0, passages: 0, sourcesWithEvidence: 0 },
      notes: [],
      elapsedMs: 0
    },
    budget: { limit, estimated: 0, basis: 'caller', omittedPassages: 0 }
  } as WebSearchResult;
}

/** Builds one variant's packed result at one budget. D needs `options.neural` (the neural reranker). */
export async function buildVariant(replay: Replay, variant: Variant, limit: number, options: { neural?: Reranker } = {}): Promise<WebSearchResult> {
  return (await buildVariantWithRerank(replay, variant, limit, options)).result;
}

async function buildVariantWithRerank(
  replay: Replay,
  variant: Variant,
  limit: number,
  options: { neural?: Reranker }
): Promise<{ result: WebSearchResult; rerank?: RerankSummary }> {
  if (variant === 'A' || !replay.reading) return { result: packDiscovery(baseEnvelope(replay, limit, false), replay.ranked, MAX_RESULTS, limit) };
  if (variant === NEURAL_VARIANT && !options.neural) throw new Error('Variant D needs a neural reranker');
  const passages =
    variant === 'B'
      ? truncationPassages(replay, limit)
      : await rankPassagesForEval(replay, limit, {
          navPenalty: variant !== 'C0',
          diversity: variant !== 'E',
          ...(variant === NEURAL_VARIANT ? { reranker: options.neural } : {})
        });
  const base = baseEnvelope(replay, limit, true);
  base.diagnostics.ranking = passages.ranking;
  if (passages.rerank?.fallback && variant === NEURAL_VARIANT) base.diagnostics.rerankerFallback = passages.rerank.fallback;
  const result = packReading(base, replay.ranked, replay.reading as never, { ...passages, ms: { chunk: 0, lexical: 0, rerank: 0 } } as never, MAX_RESULTS, limit);
  return { result, ...(passages.rerank ? { rerank: passages.rerank } : {}) };
}

// ── Metrics per task ──────────────────────────────────────────────────────────────────────────

export interface VariantMetrics {
  readonly hasAnswer: boolean | null; // null: task has no answer patterns
  readonly firstAnswerRank: number | null;
  readonly rr: number;
  readonly ndcg5: number;
  readonly p5: number;
  readonly duplicateRate: number;
  readonly hosts: number;
  readonly estimated: number;
  readonly freshness?: number;
  readonly senses?: readonly string[];
  readonly hostsOk?: boolean;
  /** Tasks with facets (both sets). */
  readonly rubric?: RubricMetrics;
  /** Navigational tasks: the expected source is among the listed sources. */
  readonly navigational?: boolean;
  /** Every variant but A (whose passages are search snippets, not page text). */
  readonly citation?: CitationResult;
  readonly budgetCheck?: BudgetCheck;
  /** D only: what the neural reranker did (absent when no reranker ran). */
  readonly rerank?: RerankSummary;
  /** D only, tasks with answer patterns: C's answer-bearing passages that D does not present (see `answerPassagesLost`). */
  readonly answerPassagesLostVsC?: number;
}

/** The ranked passage list a variant presents: evidence by rank (A: the listed sources' title and snippet). */
export function rankedTexts(result: WebSearchResult, variant: Variant): { texts: string[]; urls: string[] } {
  if (variant === 'A') {
    return { texts: result.sources.map((source) => `${source.title}\n${source.snippet ?? ''}`), urls: result.sources.map((source) => source.url) };
  }

  const urlOf = new Map(result.sources.map((source) => [source.id, source.url]));
  const evidence = result.evidence.map((item, index) => ({ item, index })).sort((a, b) => a.item.rank - b.item.rank || a.index - b.index);
  return { texts: evidence.map(({ item }) => item.text), urls: evidence.map(({ item }) => urlOf.get(item.source) ?? '') };
}

const normaliseSpace = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * Per-passage reading of the M5-T3 loss criterion: how many of `base`'s answer-bearing passages
 * `other` does not present. Texts are compared whitespace normalised, across sources. A passage
 * counts as presented when one of `other`'s passages contains it, or when an answer-bearing passage
 * of `other` is part of it (evidence selection joins neighbouring chunks, so the same answer can
 * arrive as a shorter span of the same text).
 */
export function answerPassagesLost(baseTexts: readonly string[], otherTexts: readonly string[], patterns: readonly RegExp[]): number {
  const other = otherTexts.map((text) => ({ text: normaliseSpace(text), answer: isAnswerBearing(text, patterns) }));
  return baseTexts.filter((text) => isAnswerBearing(text, patterns)).filter((text) => {
    const needle = normaliseSpace(text);
    return !other.some((candidate) => candidate.text.includes(needle) || (candidate.answer && needle.includes(candidate.text)));
  }).length;
}

export function variantMetrics(task: EvalTask, result: WebSearchResult, variant: Variant, asOf: Date): VariantMetrics {
  const { texts, urls } = rankedTexts(result, variant);
  const patterns = compilePatterns(task.answerPatterns);
  const labels = texts.map((text) => isAnswerBearing(text, patterns));
  const scorable = patterns.length > 0;
  const first = labels.indexOf(true);
  const window = FRESHNESS_WINDOW_DAYS[task.args.freshness ?? 'year'];
  const evidenceSourceUrls = [...new Set(urls)];
  const dates = task.timeSensitive
    ? result.sources.filter((source) => variant === 'A' || evidenceSourceUrls.includes(source.url)).map((source) => source.publishedAt)
    : [];
  const hosts = distinctHosts(evidenceSourceUrls);
  const seen = [...texts, ...result.sources.map((source) => `${source.title}\n${source.snippet ?? ''}`)];
  return {
    hasAnswer: scorable ? hasAnswer(texts, patterns, task.answerMode ?? 'any') : null,
    firstAnswerRank: first < 0 ? null : first + 1,
    rr: reciprocalRank(labels),
    ndcg5: ndcgAtK(labels, 5),
    p5: precisionAtK(labels, 5),
    duplicateRate: duplicateRate(texts),
    hosts,
    estimated: result.budget.estimated,
    ...(task.timeSensitive ? { freshness: freshnessShare(dates, asOf, window) } : {}),
    ...(task.senses ? { senses: sensesCovered(seen, task.senses) } : {}),
    ...(task.minHosts ? { hostsOk: hosts >= task.minHosts } : {})
  };
}

/** The text each evidence kind cites, from the replay's own pages and candidates. */
export function citedTextFor(replay: Replay): (source: { url: string }, kind: string) => string | undefined {
  const pages = new Map<string, string>();
  for (const { document } of replay.reading?.retrieval?.pages ?? []) pages.set(document.finalUrl, document.markdown);
  const candidates = new Map(replay.ranked.map((candidate) => [candidate.url, candidate]));
  return (source, kind) => {
    if (kind === 'page_passage') return pages.get(source.url);
    const candidate = candidates.get(source.url);
    if (!candidate) return undefined;
    if (kind === 'provider_excerpt') return (candidate.excerpts ?? []).join('\n\n');
    return candidate.snippet || candidate.excerpts?.[0];
  };
}

/** Rubric, navigational success, citation accuracy (not for A) and the budget check of one packed result. */
export function variantExtras(
  task: EvalTask,
  replay: Replay,
  result: WebSearchResult,
  variant: Variant,
  limit: number,
  asOf: Date
): Pick<VariantMetrics, 'rubric' | 'navigational' | 'citation' | 'budgetCheck'> {
  const rubric = rubricMetrics(task, presented(result, variant === 'A'), result.budget.estimated, asOf);
  const navigational = navigationalSuccess(task, result);
  return {
    ...(rubric ? { rubric } : {}),
    ...(navigational !== undefined ? { navigational } : {}),
    ...(variant === 'A' ? {} : { citation: checkCitations(result, citedTextFor(replay)) }),
    budgetCheck: checkBudget(result, limit)
  };
}

/** A task is unsupported on an arm when it lists that arm in `unsupportedOn`. */
export function isUnsupported(task: EvalTask, arm: EvalArm): boolean {
  return task.unsupportedOn?.includes(arm) ?? false;
}

export interface TaskScore {
  readonly task: EvalTask;
  /** No engine for this task's category on the scored arm: reported separately, never a success or a failure. */
  readonly unsupported?: boolean;
  readonly status: 'ok' | 'engine_failure' | 'missing';
  readonly sourceRank?: number | null; // null: expected source not in the pool; undefined: no expectSources
  readonly unresponsive: number;
  readonly enginesUnresponsive: readonly { readonly engine: string; readonly reason: string }[];
  readonly enginesAnswered: readonly string[];
  readonly droppedBrave: number;
  readonly pagesAttempted: number;
  readonly pagesRead: number;
  readonly expectedRead?: boolean;
  readonly replayMisses: number;
  /** budget → variant → metrics (absent for engine failures and missing tasks). */
  readonly variants?: ReadonlyMap<number, ReadonlyMap<Variant, VariantMetrics>>;
}

export async function scoreTask(
  task: EvalTask,
  snapshot: TaskSnapshot | undefined,
  budgets: readonly number[],
  asOf: Date,
  policy?: CandidatePolicy,
  arm: EvalArm = 'searxng',
  neural?: Reranker
): Promise<TaskScore> {
  const unsupported = isUnsupported(task, arm);
  if (!snapshot) return { task, unsupported, status: 'missing', unresponsive: 0, enginesUnresponsive: [], enginesAnswered: [], droppedBrave: 0, pagesAttempted: 0, pagesRead: 0, replayMisses: 0 };
  const replay = await replayTask(task, snapshot, policy);
  const urls = replay.ranked.map((candidate) => candidate.url);
  const rank = firstExpectedSourceRank(urls, task.expectSources);
  const counts = (snapshot.live?.diagnostics as { counts?: { pagesAttempted?: number; pagesFetched?: number } } | undefined)?.counts;
  const common = {
    task,
    unsupported,
    sourceRank: task.expectSources.length === 0 ? undefined : (rank ?? null),
    unresponsive: snapshot.enginesUnresponsive.length,
    enginesUnresponsive: snapshot.enginesUnresponsive,
    enginesAnswered: snapshot.enginesAnswered,
    droppedBrave: snapshot.droppedBrave,
    pagesAttempted: counts?.pagesAttempted ?? 0,
    pagesRead: counts?.pagesFetched ?? 0
  };
  if (snapshot.status === 'engine_failure') return { ...common, status: 'engine_failure', replayMisses: 0 };

  const readUrls = (replay.reading?.retrieval?.pages ?? []).flatMap(({ candidate, document }) => [candidate.url, document.finalUrl]);
  const variants = new Map<number, Map<Variant, VariantMetrics>>();
  const patterns = compilePatterns(task.answerPatterns);
  for (const budget of budgets) {
    const perVariant = new Map<Variant, VariantMetrics>();
    let cTexts: string[] | undefined;
    for (const variant of variantsFor(neural)) {
      const { result, rerank } = await buildVariantWithRerank(replay, variant, budget, { neural });
      if (variant === 'C') cTexts = rankedTexts(result, variant).texts;
      const lostVsC =
        variant === NEURAL_VARIANT && cTexts && patterns.length > 0 ? answerPassagesLost(cTexts, rankedTexts(result, variant).texts, patterns) : undefined;
      perVariant.set(variant, {
        ...variantMetrics(task, result, variant, asOf),
        ...variantExtras(task, replay, result, variant, budget, asOf),
        ...(variant === NEURAL_VARIANT && rerank ? { rerank } : {}),
        ...(lostVsC !== undefined ? { answerPassagesLostVsC: lostVsC } : {})
      });
    }
    variants.set(budget, perVariant);
  }

  return {
    ...common,
    status: 'ok',
    ...(task.expectSources.length ? { expectedRead: readUrls.some((url) => matchesExpectedSource(url, task.expectSources)) } : {}),
    replayMisses: replay.replayMisses.length,
    variants
  };
}

/** The variants scored in one run: the fixed five, plus D when a neural reranker is given. */
export function variantsFor(neural: Reranker | undefined): readonly Variant[] {
  return neural ? [...VARIANTS, NEURAL_VARIANT] : VARIANTS;
}

// ── Report ────────────────────────────────────────────────────────────────────────────────────

export interface ScoreOptions {
  readonly snapshotDir: string;
  readonly tasks: readonly EvalTask[];
  readonly budgets?: readonly number[];
  readonly split?: SplitOption;
  /** Tests only: fixture hostnames. */
  readonly policy?: CandidatePolicy;
  readonly tasksFileCommit?: string | null;
  /** The arm the snapshot represents (stored snapshots are SearXNG-only). */
  readonly arm?: EvalArm;
  /** Variant D's reranker (M5-T3: the real neural reranker). Absent: D is not scored. */
  readonly neural?: Reranker;
  /** One line describing D's model, or why D was not scored. */
  readonly neuralNote?: string;
}

export interface ScoreOutput {
  readonly markdown: string;
  readonly scores: readonly TaskScore[];
  readonly manifest: SnapshotManifest;
}

export function readSnapshot(dir: string): { manifest: SnapshotManifest; tasks: Map<string, TaskSnapshot> } {
  const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as SnapshotManifest;
  const tasks = new Map<string, TaskSnapshot>();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') || name === 'manifest.json') continue;
    const snapshot = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as TaskSnapshot;
    tasks.set(snapshot.id, snapshot);
  }

  return { manifest, tasks };
}

export async function scoreSnapshot(options: ScoreOptions): Promise<ScoreOutput> {
  const budgets = options.budgets ?? DEFAULT_BUDGETS;
  const split = options.split ?? 'all';
  const { manifest, tasks: snapshots } = readSnapshot(options.snapshotDir);
  const asOf = new Date(`${manifest.date}T23:59:59Z`);
  const selected = options.tasks.filter((task) => split === 'all' || task.split === split);
  const scores: TaskScore[] = [];
  const arm = options.arm ?? 'searxng';
  for (const task of selected) scores.push(await scoreTask(task, snapshots.get(task.id), budgets, asOf, options.policy, arm, options.neural));
  const variants = variantsFor(options.neural);
  return { markdown: renderReport({ manifest, scores, budgets, split, arm, variants, neuralNote: options.neuralNote, tasksFileCommit: options.tasksFileCommit }), scores, manifest };
}

const fmt = (value: number | undefined | null, digits = 2) => (value === undefined || value === null || Number.isNaN(value) ? '–' : value.toFixed(digits));
const pct = (n: number, d: number) => (d === 0 ? '–' : `${n}/${d} (${Math.round((100 * n) / d)}%)`);
const row = (cells: readonly (string | number)[]) => `| ${cells.map((cell) => String(cell).replace(/\|/g, '\\|')).join(' | ')} |`;
const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]) =>
  [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');

function renderReport(args: {
  manifest: SnapshotManifest;
  scores: readonly TaskScore[];
  budgets: readonly number[];
  split: SplitOption;
  arm: EvalArm;
  variants: readonly Variant[];
  neuralNote?: string;
  tasksFileCommit?: string | null;
}): string {
  const { manifest, scores, budgets, split } = args;
  const draft = scores.filter((score) => score.task.labelStatus !== 'frozen').length;
  const sets = TASK_SETS.map((set) => ({ set, scores: scores.filter((score) => (score.task.set ?? 'core') === set) })).filter((entry) => entry.scores.length > 0);
  const summary = (group: readonly TaskScore[]) =>
    `${group.length} task(s); engine failures: ${group.filter((s) => s.status === 'engine_failure').length} (excluded from ranking comparisons; ${group.filter((s) => s.status === 'engine_failure' && s.unsupported).length} of them on unsupported tasks); unsupported on ${args.arm}: ${group.filter((s) => s.unsupported).length}; missing from snapshot: ${group.filter((s) => s.status === 'missing').length}`;
  const out: string[] = [];

  out.push(`# Evaluation report — snapshot ${manifest.date}`, '');
  out.push(
    `- Snapshot: \`${manifest.date}\`, code \`${manifest.code.commit ?? 'unknown'}\`${manifest.code.dirty ? ' (dirty)' : ''}, SearXNG ${manifest.searxng.version ?? 'unknown'}, ${manifest.searxng.engines.length} engines enabled`,
    `- Task file: ${args.tasksFileCommit ? `commit \`${args.tasksFileCommit}\`` : 'commit unknown'}; labels not frozen: ${draft} of ${scores.length}${draft ? ' — **numbers are not valid for decisions until the labels are frozen**' : ''}`,
    `- Split: ${split}. Budgets: ${budgets.join(', ')}. Provider: SearXNG only; Brave-only results excluded before the pipeline; no metered provider. Arm scored: ${args.arm}.`,
    `- Variants: ${args.variants.join(', ')}.${args.neuralNote ? ` ${args.neuralNote}` : ''}`,
    ...sets.map((entry) => `- ${SET_LABEL[entry.set]}: ${summary(entry.scores)}. Sets are reported separately, never pooled.`),
    ''
  );

  for (const entry of sets) {
    if (entry.set === 'core') out.push(renderCore({ ...args, scores: entry.scores }));
    else out.push(renderSupplementary({ ...args, scores: entry.scores }));
  }

  return out.join('\n');
}

const TASK_SETS: readonly TaskSet[] = ['core', 'supplementary'];
const SET_LABEL: Readonly<Record<TaskSet, string>> = { core: 'Core set', supplementary: 'Supplementary set' };

type RenderArgs = { manifest: SnapshotManifest; scores: readonly TaskScore[]; budgets: readonly number[]; split: SplitOption; arm: EvalArm; variants: readonly Variant[] };

function gateBudgetOf(budgets: readonly number[]): number {
  return budgets.includes(GATE_BUDGET) ? GATE_BUDGET : budgets[Math.floor(budgets.length / 2)];
}

function splitsOf(split: SplitOption): Split[] {
  return split === 'all' ? ['dev', 'heldout'] : [split];
}

/**
 * The core report: the M4-T5 sections computed exactly as pre-registered (every task, unsupported ones
 * included and marked; the G4 rule counts tasks with answer patterns that were not engine failures),
 * then a separate, non-gating G4 line without unsupported tasks, then the new sections.
 */
function renderCore(args: RenderArgs): string {
  const { manifest, scores, budgets } = args;
  const splits = splitsOf(args.split);
  const gateBudget = gateBudgetOf(budgets);
  const out: string[] = [];

  // Engine status.
  out.push('## Engine status', '');
  out.push(
    table(
      ['Split', 'Tasks', 'Engine-failure tasks', 'Mean unresponsive engines', 'Brave-only results dropped'],
      splits.map((s) => {
        const group = scores.filter((score) => score.task.split === s && score.status !== 'missing');
        return [s, group.length, group.filter((g) => g.status === 'engine_failure').map((g) => g.task.id).join(', ') || 'none', fmt(mean(group.map((g) => g.unresponsive))), group.reduce((sum, g) => sum + g.droppedBrave, 0)];
      })
    ),
    ''
  );
  const present = scores.filter((score) => score.status !== 'missing');
  const engines = new Map<string, { answered: number; unresponsive: number; reasons: Set<string> }>();
  const entry = (name: string) => {
    let value = engines.get(name);
    if (!value) engines.set(name, (value = { answered: 0, unresponsive: 0, reasons: new Set() }));
    return value;
  };
  for (const engine of manifest.searxng.engines) entry(engine.name);
  for (const score of present) {
    for (const name of score.enginesAnswered) entry(name).answered += 1;
    for (const item of score.enginesUnresponsive) {
      entry(item.engine).unresponsive += 1;
      entry(item.engine).reasons.add(item.reason);
    }
  }
  out.push(
    `Per engine over the ${present.length} task(s) above (enabled engines from the snapshot manifest; Brave-derived results were dropped before ranking):`,
    '',
    table(
      ['Engine', 'Tasks answered', 'Tasks unresponsive', 'Reasons'],
      [...engines]
        .filter(([, value]) => value.answered > 0 || value.unresponsive > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, value]) => [name, value.answered, value.unresponsive, [...value.reasons].sort().join(', ')])
    ),
    ''
  );

  // Search stage (engine failures counted, as misses).
  out.push('## Search stage', '', 'Engine-failure tasks are counted here (as misses). Source recall and MRR are over tasks with `expectSources`.', '');
  out.push(
    table(
      ['Split', 'Tasks', 'Engine failures', 'Source recall', 'Source MRR'],
      splits.map((s) => {
        const group = scores.filter((score) => score.task.split === s && score.status !== 'missing');
        const withSources = group.filter((g) => g.sourceRank !== undefined);
        const hits = withSources.filter((g) => g.status !== 'engine_failure' && typeof g.sourceRank === 'number');
        const rr = withSources.map((g) => (g.status !== 'engine_failure' && typeof g.sourceRank === 'number' ? 1 / g.sourceRank : 0));
        return [s, group.length, group.filter((g) => g.status === 'engine_failure').length, pct(hits.length, withSources.length), fmt(mean(rr))];
      })
    ),
    ''
  );

  // Retrieval stage.
  out.push('## Retrieval stage', '', 'Engine failures excluded. Pages as read by the live snapshot run.', '');
  out.push(
    table(
      ['Split', 'Tasks', 'Pages attempted', 'Pages read', 'Fetch success', 'Expected source read'],
      splits.map((s) => {
        const group = scores.filter((score) => score.task.split === s && score.status === 'ok');
        const attempted = group.reduce((sum, g) => sum + g.pagesAttempted, 0);
        const read = group.reduce((sum, g) => sum + g.pagesRead, 0);
        const expected = group.filter((g) => g.expectedRead !== undefined);
        return [s, group.length, attempted, read, attempted ? fmt(read / attempted) : '–', pct(expected.filter((g) => g.expectedRead).length, expected.length)];
      })
    ),
    ''
  );

  // Evidence stage, per split and budget.
  out.push('## Evidence stage (per variant)', '', 'Engine failures excluded. Answer-bearing: tasks with answer patterns whose packed result holds an answer-bearing passage. MRR, nDCG@5 and P@5 are over the presented passage list (by rank) with binary answer-bearing labels, averaged over tasks with answer patterns.', '');
  for (const s of splits) {
    for (const budget of budgets) {
      out.push(`### ${s} — budget ${budget}`, '');
      const group = scores.filter((score) => score.task.split === s && score.status === 'ok' && score.variants);
      out.push(
        table(
          ['Variant', 'Answer-bearing', 'MRR', 'nDCG@5', 'P@5', 'Duplicate rate', 'Hosts (mean)', 'Est. tokens (mean)', 'Freshness (mean)'],
          args.variants.map((variant) => {
            const metrics = group.map((g) => (g.variants as ReadonlyMap<number, ReadonlyMap<Variant, VariantMetrics>>).get(budget)?.get(variant) as VariantMetrics);
            const scorable = metrics.filter((m) => m.hasAnswer !== null);
            const fresh = metrics.map((m) => m.freshness).filter((f): f is number => typeof f === 'number');
            return [
              variant,
              pct(scorable.filter((m) => m.hasAnswer).length, scorable.length),
              fmt(mean(scorable.map((m) => m.rr))),
              fmt(mean(scorable.map((m) => m.ndcg5))),
              fmt(mean(scorable.map((m) => m.p5))),
              fmt(mean(metrics.map((m) => m.duplicateRate))),
              fmt(mean(metrics.map((m) => m.hosts)), 1),
              fmt(mean(metrics.map((m) => m.estimated)), 0),
              fresh.length ? fmt(mean(fresh)) : '–'
            ];
          })
        ),
        ''
      );
    }
  }

  // Gate G4 and the navigation-penalty decision.
  out.push(`## Gate G4 (budget ${gateBudget})`, '', 'Answer-bearing task counts; tasks with answer patterns, engine failures excluded. G4 passes when C ≥ A + 3 and C ≥ B + 3.', '');
  const count = (group: readonly TaskScore[], variant: Variant, budget: number) =>
    group.filter((g) => g.variants?.get(budget)?.get(variant)?.hasAnswer === true).length;
  out.push(
    table(
      ['Split', 'Scorable tasks', 'A', 'B', 'C', 'C − A', 'C − B', 'G4'],
      splits.map((s) => {
        const group = scores.filter((g) => g.task.split === s && g.status === 'ok' && g.variants?.get(gateBudget)?.get('C')?.hasAnswer !== null);
        const [a, b, c] = [count(group, 'A', gateBudget), count(group, 'B', gateBudget), count(group, 'C', gateBudget)];
        return [s, group.length, a, b, c, c - a, c - b, c >= a + 3 && c >= b + 3 ? 'pass' : 'fail'];
      })
    ),
    ''
  );
  // Not gating (G4 is the table above): the same counts without tasks unsupported on this arm.
  const unsupportedScorable = scores.filter((g) => g.unsupported && g.status === 'ok' && g.variants?.get(gateBudget)?.get('C')?.hasAnswer !== null);
  if (scores.some((g) => g.unsupported)) {
    out.push(
      `Not gating: the same counts without tasks unsupported on ${args.arm} (${scores.filter((g) => g.unsupported).map((g) => g.task.id).join(', ')}).`,
      '',
      table(
        ['Split', 'Scorable tasks', 'A', 'B', 'C', 'C − A', 'C − B'],
        splits.map((s) => {
          const group = scores.filter((g) => !g.unsupported && g.task.split === s && g.status === 'ok' && g.variants?.get(gateBudget)?.get('C')?.hasAnswer !== null);
          const [a, b, c] = [count(group, 'A', gateBudget), count(group, 'B', gateBudget), count(group, 'C', gateBudget)];
          return [s, group.length, a, b, c, c - a, c - b];
        })
      ),
      ''
    );
  }
  if (unsupportedScorable.length > 0) {
    out.push(
      `Unsupported on ${args.arm}, included in G4 above (answer-bearing A/B/C at ${gateBudget}): ` +
        unsupportedScorable
          .map((g) => `${g.task.id} ${(['A', 'B', 'C'] as const).map((v) => (g.variants?.get(gateBudget)?.get(v)?.hasAnswer ? 'yes' : 'no')).join('/')}`)
          .join('; '),
      ''
    );
  }

  out.push('## Navigation penalty (C with NAV_PENALTY on vs C0 off)', '', 'Keep it on only if no task loses its answer-bearing passage and at least as many tasks improve in first-relevant rank as get worse.', '');
  out.push(
    table(
      ['Split', 'Budget', 'Answer lost with penalty', 'Answer gained with penalty', 'First rank better', 'First rank worse', 'Verdict'],
      splits.flatMap((s) =>
        budgets.map((budget) => {
          let lost = 0;
          let gained = 0;
          let better = 0;
          let worse = 0;
          for (const g of scores.filter((score) => score.task.split === s && score.status === 'ok')) {
            const on = g.variants?.get(budget)?.get('C');
            const off = g.variants?.get(budget)?.get('C0');
            if (!on || !off || on.hasAnswer === null) continue;
            if (off.hasAnswer && !on.hasAnswer) lost += 1;
            if (on.hasAnswer && !off.hasAnswer) gained += 1;
            const a = on.firstAnswerRank ?? Infinity;
            const b = off.firstAnswerRank ?? Infinity;
            if (a < b) better += 1;
            if (a > b) worse += 1;
          }

          return [s, budget, lost, gained, better, worse, lost === 0 && better >= worse ? 'keep on' : 'turn off'];
        })
      )
    ),
    ''
  );

  // Per category (gate budget).
  out.push(`## Per category (budget ${gateBudget})`, '');
  for (const s of splits) {
    out.push(`### ${s}`, '');
    const categories = [...new Set(scores.filter((g) => g.task.split === s).map((g) => g.task.category))];
    out.push(
      table(
        ['Category', 'Tasks', 'Engine failures', 'Source recall', ...args.variants.map((v) => `${v} answer-bearing`)],
        categories.map((category) => {
          const group = scores.filter((g) => g.task.split === s && g.task.category === category && g.status !== 'missing');
          const withSources = group.filter((g) => g.sourceRank !== undefined);
          const ok = group.filter((g) => g.status === 'ok' && g.variants?.get(gateBudget)?.get('C')?.hasAnswer !== null);
          return [
            category,
            group.length,
            group.filter((g) => g.status === 'engine_failure').length,
            pct(withSources.filter((g) => g.status === 'ok' && typeof g.sourceRank === 'number').length, withSources.length),
            ...args.variants.map((variant) => pct(count(ok, variant, gateBudget), ok.length))
          ];
        })
      ),
      ''
    );
  }

  // Per task (gate budget).
  out.push(`## Per task (budget ${gateBudget})`, '', 'First answer-bearing rank per variant ("–": none; "n/a": no answer pattern). Hosts and senses are for C.', '');
  for (const s of splits) {
    out.push(`### ${s}`, '');
    out.push(
      table(
        ['Task', 'Category', 'Status', 'Source rank', 'Pages read', ...args.variants, 'Hosts (C)', 'Senses (C)', 'Notes'],
        scores
          .filter((g) => g.task.split === s)
          .map((g) => {
            const at = g.variants?.get(gateBudget);
            const cell = (variant: Variant) => {
              const m = at?.get(variant);
              if (!m) return '';
              if (m.hasAnswer === null) return 'n/a';
              return m.firstAnswerRank === null ? '–' : String(m.firstAnswerRank);
            };
            const c = at?.get('C');
            const notes = [
              g.replayMisses ? `${g.replayMisses} replay miss(es)` : '',
              g.droppedBrave ? `${g.droppedBrave} Brave-only dropped` : '',
              c?.hostsOk === false ? `fewer than ${g.task.minHosts} hosts` : '',
              g.task.answerAtSnapshot && g.task.answerPatterns.length === 0 ? 'answer not yet recorded' : ''
            ].filter(Boolean);
            return [
              g.task.id,
              g.task.category,
              g.unsupported ? `${g.status} (unsupported)` : g.status,
              g.sourceRank === undefined ? 'any' : g.sourceRank === null ? 'not found' : g.sourceRank,
              g.status === 'ok' ? g.pagesRead : '',
              ...args.variants.map(cell),
              c ? c.hosts : '',
              c?.senses ? `${c.senses.join(', ') || 'none'}${g.task.minSenses ? ` (need ${g.task.minSenses})` : ''}` : '',
              notes.join('; ')
            ];
          })
      ),
      ''
    );
  }

  if (args.variants.includes(NEURAL_VARIANT)) out.push(renderNeuralCore(args));
  out.push(renderExtras({ ...args, label: SET_LABEL.core }));
  return out.join('\n');
}

/** The supplementary report: engine status, retrieval, the rubric per task, then the shared sections. */
function renderSupplementary(args: RenderArgs): string {
  const { scores } = args;
  const splits = splitsOf(args.split);
  const gateBudget = gateBudgetOf(args.budgets);
  const scored = scores.filter((score) => !score.unsupported);
  const label = SET_LABEL.supplementary;
  const out: string[] = [`## ${label}`, '', 'Rubric-scored tasks (`X-`). Reported on their own; no number here is pooled with the core set.', ''];

  out.push(`## ${label}: engine status and retrieval`, '', 'Unsupported tasks excluded. Pages as read by the live snapshot run.', '');
  out.push(
    table(
      ['Split', 'Tasks', 'Engine-failure tasks', 'Mean unresponsive engines', 'Pages attempted', 'Pages read', 'Fetch success'],
      splits.map((s) => {
        const group = scored.filter((g) => g.task.split === s && g.status !== 'missing');
        const ok = group.filter((g) => g.status === 'ok');
        const attempted = ok.reduce((sum, g) => sum + g.pagesAttempted, 0);
        const read = ok.reduce((sum, g) => sum + g.pagesRead, 0);
        return [s, group.length, group.filter((g) => g.status === 'engine_failure').map((g) => g.task.id).join(', ') || 'none', fmt(mean(group.map((g) => g.unresponsive))), attempted, read, attempted ? fmt(read / attempted) : '–'];
      })
    ),
    ''
  );

  out.push(`## ${label}: per task (budget ${gateBudget}, variant C)`, '', 'Facets covered of total, sides present, distinct registrable domains, distinct source types, freshness, primary-source share, tokens per covered facet.', '');
  for (const s of splits) {
    out.push(`### ${s}`, '');
    out.push(
      table(
        ['Task', 'Category', 'Status', 'Facets', 'Sides', 'Domains', 'Types', 'Freshness', 'Primary share', 'Tokens / facet', 'Facets (A)'],
        scores
          .filter((g) => g.task.split === s)
          .map((g) => {
            const c = g.variants?.get(gateBudget)?.get('C')?.rubric;
            const a = g.variants?.get(gateBudget)?.get('A')?.rubric;
            return [
              g.task.id,
              g.task.category,
              g.unsupported ? `${g.status} (unsupported)` : g.status,
              c ? `${c.facetsCovered}/${c.facets}` : '',
              c?.sidesPresent ?? '',
              c ? c.domains : '',
              c ? c.sourceTypes : '',
              c?.freshness === undefined ? '' : fmt(c.freshness),
              c ? fmt(c.primaryShare) : '',
              c ? fmt(c.tokensPerFacet, 0) : '',
              a ? `${a.facetsCovered}/${a.facets}` : ''
            ];
          })
      ),
      ''
    );
  }

  if (args.variants.includes(NEURAL_VARIANT)) out.push(renderNeuralSupplementary(args));
  out.push(renderExtras({ ...args, label }));
  return out.join('\n');
}

// ── Variant D vs C (M5-T3) ────────────────────────────────────────────────────────────────────

/** Category groups of 07 — "When may we say it approaches commercial search?". */
export const CATEGORY_GROUPS: Readonly<Record<string, string>> = {
  software_docs: 'Technical',
  api_usage: 'Technical',
  programming_errors: 'Technical',
  troubleshooting: 'Technical',
  github_repos: 'Technical',
  long_form_docs: 'Technical',
  exact_identifiers: 'Technical',
  scientific_research: 'Research',
  tech_comparisons: 'Research',
  multi_source: 'Research',
  niche_factual: 'Research',
  recent_news: 'Current',
  recent_versions: 'Current',
  ambiguous: 'Judgement',
  conflicting_sources: 'Judgement',
  no_answer: 'Judgement'
};
export const GROUP_ORDER = ['Technical', 'Research', 'Current', 'Judgement'] as const;
/** Code-heavy categories (code, identifiers, error text, API names in the passages): the Technical group. */
export const CODE_HEAVY_GROUP = 'Technical';

export const groupOf = (category: string): string => CATEGORY_GROUPS[category] ?? 'Other';

/** M5-T3 quality thresholds (08 — G5; M5-T3 — Gate). Not tunable. */
export const NEURAL_GATE = { netWins: 4, mrrGain: 0.05, maxLostPerBudget: 1 } as const;

export type PairOutcome = 'win' | 'loss' | 'tie';

export interface PairTask {
  readonly id: string;
  readonly category: string;
  readonly unsupported: boolean;
  readonly baseRank: number | null;
  readonly otherRank: number | null;
  readonly baseRr: number;
  readonly otherRr: number;
  readonly baseHas: boolean;
  readonly otherHas: boolean;
  /** Base's answer-bearing passages that `other` does not present (only for C against D; else 0). */
  readonly passagesLost: number;
  /** `win`: `other` ranks the first answer-bearing passage higher (a passage beats none). */
  readonly outcome: PairOutcome;
}

export interface PairComparison {
  readonly budget: number;
  readonly tasks: readonly PairTask[];
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly mrrBase: number;
  readonly mrrOther: number;
  /** Tasks whose packed result was answer-bearing with `base` and not with `other` (per-task reading). */
  readonly lost: readonly string[];
  /** Tasks where `other` drops at least one answer-bearing passage that `base` presented (per-passage reading; C against D only). */
  readonly passageLost: readonly string[];
  readonly gained: readonly string[];
}

/**
 * Variant `other` against `base` at one budget, over the given tasks that have answer patterns and
 * were not engine failures (unsupported tasks stay in, as in the pre-registered core sections).
 * First answer-bearing rank: lower is better, none is worse than any rank.
 */
export function comparePair(scores: readonly TaskScore[], budget: number, base: Variant = 'C', other: Variant = NEURAL_VARIANT): PairComparison {
  const tasks: PairTask[] = [];
  for (const g of scores) {
    if (g.status !== 'ok') continue;
    const b = g.variants?.get(budget)?.get(base);
    const o = g.variants?.get(budget)?.get(other);
    if (!b || !o || b.hasAnswer === null) continue;
    const br = b.firstAnswerRank ?? Infinity;
    const or = o.firstAnswerRank ?? Infinity;
    tasks.push({
      id: g.task.id,
      category: g.task.category,
      unsupported: g.unsupported === true,
      baseRank: b.firstAnswerRank,
      otherRank: o.firstAnswerRank,
      baseRr: b.rr,
      otherRr: o.rr,
      baseHas: b.hasAnswer === true,
      otherHas: o.hasAnswer === true,
      passagesLost: base === 'C' ? (o.answerPassagesLostVsC ?? 0) : 0,
      outcome: or < br ? 'win' : or > br ? 'loss' : 'tie'
    });
  }
  return {
    budget,
    tasks,
    wins: tasks.filter((t) => t.outcome === 'win').length,
    losses: tasks.filter((t) => t.outcome === 'loss').length,
    ties: tasks.filter((t) => t.outcome === 'tie').length,
    mrrBase: mean(tasks.map((t) => t.baseRr)),
    mrrOther: mean(tasks.map((t) => t.otherRr)),
    lost: tasks.filter((t) => t.baseHas && !t.otherHas).map((t) => t.id),
    passageLost: tasks.filter((t) => t.passagesLost > 0).map((t) => t.id),
    gained: tasks.filter((t) => !t.baseHas && t.otherHas).map((t) => t.id)
  };
}

export interface NeuralQualityVerdict {
  readonly gate: PairComparison;
  readonly perBudget: readonly PairComparison[];
  readonly netOk: boolean;
  readonly mrrOk: boolean;
  /** Per-task reading of the loss criterion: at most `maxLostPerBudget` tasks lose their answer, at every budget. */
  readonly lostOk: boolean;
  /** Per-passage (literal) reading: at most `maxLostPerBudget` tasks drop an answer-bearing passage C had, at every budget. */
  readonly passageLostOk: boolean;
  /** Every sub-criterion, the loss criterion under both readings. */
  readonly pass: boolean;
}

/** The M5-T3 quality criterion for one task group (a split of the core set). */
export function neuralQuality(scores: readonly TaskScore[], budgets: readonly number[], gateBudget: number): NeuralQualityVerdict {
  const perBudget = budgets.map((budget) => comparePair(scores, budget));
  const gate = perBudget.find((c) => c.budget === gateBudget) ?? comparePair(scores, gateBudget);
  const netOk = gate.wins - gate.losses >= NEURAL_GATE.netWins;
  const mrrOk = gate.mrrOther - gate.mrrBase >= NEURAL_GATE.mrrGain - 1e-9;
  const lostOk = perBudget.every((c) => c.lost.length <= NEURAL_GATE.maxLostPerBudget);
  const passageLostOk = perBudget.every((c) => c.passageLost.length <= NEURAL_GATE.maxLostPerBudget);
  return { gate, perBudget, netOk, mrrOk, lostOk, passageLostOk, pass: netOk && mrrOk && lostOk && passageLostOk };
}

const signed = (value: number, digits = 2) => (Number.isNaN(value) ? '–' : `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`);
const rankCell = (rank: number | null) => (rank === null ? '–' : String(rank));

/** D's reranker outcomes over the scored packed results (ranking neural, or the fallback reason). */
function rerankOutcomes(scores: readonly TaskScore[], budgets: readonly number[]): string {
  const counts = new Map<string, number>();
  let pairs = 0;
  let results = 0;
  for (const g of scores) {
    for (const budget of budgets) {
      const m = g.variants?.get(budget)?.get(NEURAL_VARIANT);
      if (!m) continue;
      const key = m.rerank ? (m.rerank.fallback ? `${m.rerank.ranking} (${m.rerank.fallback})` : m.rerank.ranking) : 'no rerank (no passages or all BM25 zero)';
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (m.rerank) {
        pairs += m.rerank.rerankedCount;
        results += 1;
      }
    }
  }
  const parts = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([key, n]) => `${key}: ${n}`);
  return `D reranker outcomes over ${budgets.length} budget(s): ${parts.join('; ') || 'none'}. Mean pairs scored per rerank: ${results ? fmt(pairs / results, 1) : '–'}.`;
}

/** Core set: the M5-T3 quality comparison of D against C, per split, budget, task and category group. */
function renderNeuralCore(args: RenderArgs): string {
  const { scores, budgets } = args;
  const splits = splitsOf(args.split);
  const gateBudget = gateBudgetOf(budgets);
  const out: string[] = [];
  out.push(
    '## Variant D vs C (M5-T3 quality)',
    '',
    `Tasks with answer patterns, engine failures excluded (unsupported tasks stay in, marked). Win: D ranks the first answer-bearing passage higher than C (a passage beats none); loss: lower; tie: same rank or neither has one. MRR over the same tasks. Lost, per task: the packed result is answer-bearing with C and not with D. Lost, per passage: D does not present one of C's answer-bearing passages (whitespace normalised: no D passage contains it, and no answer-bearing D passage is part of it), even if D presents other answer-bearing passages. Quality passes at budget ${gateBudget} when wins − losses ≥ ${NEURAL_GATE.netWins} and MRR(D) − MRR(C) ≥ ${NEURAL_GATE.mrrGain}, and at no budget more than ${NEURAL_GATE.maxLostPerBudget} task is lost; the verdict requires the loss limit under both readings.`,
    ''
  );
  for (const s of splits) {
    const group = scores.filter((g) => g.task.split === s);
    const verdict = neuralQuality(group, budgets, gateBudget);
    out.push(`### ${s}`, '');
    out.push(
      table(
        ['Budget', 'Scorable', 'D wins', 'D losses', 'Ties', 'Net', 'MRR C', 'MRR D', 'Δ MRR', 'Lost, per task (C had, D not)', 'Lost, per passage (tasks)', 'Gained'],
        verdict.perBudget.map((c) => [
          c.budget,
          c.tasks.length,
          c.wins,
          c.losses,
          c.ties,
          c.wins - c.losses,
          fmt(c.mrrBase, 3),
          fmt(c.mrrOther, 3),
          signed(c.mrrOther - c.mrrBase, 3),
          c.lost.length ? `${c.lost.length} (${c.lost.join(', ')})` : '0',
          c.passageLost.length ? `${c.passageLost.length} (${c.passageLost.map((id) => `${id}: ${c.tasks.find((t) => t.id === id)?.passagesLost}`).join(', ')})` : '0',
          c.gained.length ? `${c.gained.length} (${c.gained.join(', ')})` : '0'
        ])
      ),
      '',
      `Quality criterion (${s}): net wins ${verdict.gate.wins - verdict.gate.losses} ≥ ${NEURAL_GATE.netWins}: ${verdict.netOk ? 'yes' : 'no'}; Δ MRR ${signed(verdict.gate.mrrOther - verdict.gate.mrrBase, 3)} ≥ ${NEURAL_GATE.mrrGain}: ${verdict.mrrOk ? 'yes' : 'no'}; lost ≤ ${NEURAL_GATE.maxLostPerBudget} at every budget, per task: ${verdict.lostOk ? 'yes' : 'no'}; per passage: ${verdict.passageLostOk ? 'yes' : 'no'} → **${verdict.pass ? 'pass' : 'fail'}**${verdict.netOk && verdict.mrrOk && verdict.lostOk && !verdict.passageLostOk ? ' (pass under the per-task reading only)' : ''}.`,
      ''
    );

    out.push(`Per task (first answer-bearing rank C → D, outcome for D):`, '');
    const ids = verdict.perBudget[0]?.tasks.map((t) => t.id) ?? [];
    out.push(
      table(
        ['Task', 'Category', ...verdict.perBudget.flatMap((c) => [`C→D @${c.budget}`, `@${c.budget}`])],
        ids.map((id) => {
          const first = verdict.perBudget[0].tasks.find((t) => t.id === id) as PairTask;
          return [
            `${id}${first.unsupported ? ' (unsupported)' : ''}`,
            first.category,
            ...verdict.perBudget.flatMap((c) => {
              const t = c.tasks.find((x) => x.id === id);
              return t ? [`${rankCell(t.baseRank)} → ${rankCell(t.otherRank)}`, t.outcome] : ['', ''];
            })
          ];
        })
      ),
      ''
    );

    out.push(`Per category group (budget ${gateBudget}; code-heavy = ${CODE_HEAVY_GROUP}), then per category:`, '');
    const rows: (string | number)[][] = [];
    const add = (label: string, subset: readonly TaskScore[]) => {
      const c = comparePair(subset, gateBudget);
      rows.push([
        label,
        c.tasks.length,
        c.wins,
        c.losses,
        c.ties,
        c.wins - c.losses,
        c.tasks.length ? fmt(c.mrrBase, 3) : '–',
        c.tasks.length ? fmt(c.mrrOther, 3) : '–',
        c.tasks.length ? signed(c.mrrOther - c.mrrBase, 3) : '–',
        c.lost.join(', ') || '0',
        c.tasks.filter((t) => t.outcome === 'win').map((t) => t.id).join(', ') || '–',
        c.tasks.filter((t) => t.outcome === 'loss').map((t) => t.id).join(', ') || '–'
      ]);
    };
    for (const name of GROUP_ORDER) add(`**${name}**${name === CODE_HEAVY_GROUP ? ' (code-heavy)' : ''}`, group.filter((g) => groupOf(g.task.category) === name));
    for (const category of [...new Set(group.map((g) => g.task.category))].sort((a, b) => GROUP_ORDER.indexOf(groupOf(a) as never) - GROUP_ORDER.indexOf(groupOf(b) as never) || a.localeCompare(b))) {
      add(`${groupOf(category)} / ${category}`, group.filter((g) => g.task.category === category));
    }
    out.push(table(['Group / category', 'Scorable', 'D wins', 'D losses', 'Ties', 'Net', 'MRR C', 'MRR D', 'Δ MRR', 'Lost', 'Win tasks', 'Loss tasks'], rows), '');
    out.push(rerankOutcomes(group, budgets), '');
  }
  return out.join('\n');
}

/** Supplementary set: facet coverage of D against C per budget and task (no answer patterns there). */
function renderNeuralSupplementary(args: RenderArgs): string {
  const { budgets } = args;
  const scores = args.scores.filter((g) => !g.unsupported && g.status === 'ok' && g.task.facets?.length);
  const splits = splitsOf(args.split);
  const label = SET_LABEL.supplementary;
  const out: string[] = [
    `## ${label}: variant D vs C (facet coverage)`,
    '',
    'Tasks with facets, unsupported and engine failures excluded. More/fewer: tasks where D covers more/fewer facets than C. Coverage: mean facets covered ÷ facets. Not gating.',
    ''
  ];
  const cover = (g: TaskScore, budget: number, v: Variant) => g.variants?.get(budget)?.get(v)?.rubric;
  for (const s of splits) {
    const group = scores.filter((g) => g.task.split === s);
    if (group.length === 0) continue;
    out.push(`### ${label}: ${s}`, '');
    out.push(
      table(
        ['Budget', 'Tasks', 'Coverage C', 'Coverage D', 'Facets covered C', 'Facets covered D', 'D more', 'D fewer', 'Same'],
        budgets.map((budget) => {
          const pairs = group.map((g) => ({ c: cover(g, budget, 'C'), d: cover(g, budget, NEURAL_VARIANT) })).filter((p) => p.c && p.d) as { c: RubricMetrics; d: RubricMetrics }[];
          return [
            budget,
            pairs.length,
            fmt(mean(pairs.map((p) => p.c.facetCoverage))),
            fmt(mean(pairs.map((p) => p.d.facetCoverage))),
            pairs.reduce((sum, p) => sum + p.c.facetsCovered, 0),
            pairs.reduce((sum, p) => sum + p.d.facetsCovered, 0),
            pairs.filter((p) => p.d.facetsCovered > p.c.facetsCovered).length,
            pairs.filter((p) => p.d.facetsCovered < p.c.facetsCovered).length,
            pairs.filter((p) => p.d.facetsCovered === p.c.facetsCovered).length
          ];
        })
      ),
      ''
    );
    out.push(
      table(
        ['Task', 'Category', ...budgets.map((b) => `C → D @${b}`)],
        group.map((g) => [
          g.task.id,
          g.task.category,
          ...budgets.map((budget) => {
            const c = cover(g, budget, 'C');
            const d = cover(g, budget, NEURAL_VARIANT);
            return c && d ? `${c.facetsCovered} → ${d.facetsCovered} of ${c.facets}` : '';
          })
        ])
      ),
      ''
    );
    out.push(rerankOutcomes(group, budgets), '');
  }
  return out.join('\n');
}

/** Sections both sets get: unsupported tasks, navigational tasks, rubric, citation accuracy, token budget. */
function renderExtras(args: RenderArgs & { label: string }): string {
  const { scores, budgets, label } = args;
  const splits = splitsOf(args.split);
  const scored = scores.filter((score) => !score.unsupported && score.status === 'ok' && score.variants);
  const at = (g: TaskScore, budget: number, variant: Variant) => g.variants?.get(budget)?.get(variant);
  const out: string[] = [];

  out.push(
    `## ${label}: unsupported tasks`,
    '',
    label === SET_LABEL.core
      ? `Tasks with no engine for their category on arm \`${args.arm}\`. The pre-registered core sections and Gate G4 above keep them, marked "(unsupported)", as the rule was registered; the non-gating line under G4 and the sections below leave them out.`
      : `Tasks with no engine for their category on arm \`${args.arm}\`: counted here only, excluded from success and failure counts.`,
    '',
    table(
      ['Split', 'Unsupported', 'Tasks'],
      splits.map((s) => {
        const group = scores.filter((g) => g.task.split === s && g.unsupported);
        return [s, group.length, group.map((g) => g.task.id).join(', ') || 'none'];
      })
    ),
    ''
  );

  const navigational = scored.filter((g) => g.task.navigational);
  if (navigational.length > 0) {
    out.push(`## ${label}: navigational tasks`, '', 'Success: the expected source is among the listed sources.', '');
    out.push(
      table(
        ['Split', 'Budget', ...args.variants],
        splits.flatMap((s) =>
          budgets.map((budget) => {
            const group = navigational.filter((g) => g.task.split === s);
            return [s, budget, ...args.variants.map((variant) => pct(group.filter((g) => at(g, budget, variant)?.navigational === true).length, group.length))];
          })
        )
      ),
      ''
    );
  }

  const faceted = scored.filter((g) => g.task.facets?.length);
  if (faceted.length > 0) {
    out.push(
      `## ${label}: rubric (tasks with facets)`,
      '',
      'Means over tasks with facets (unsupported and engine failures excluded). Facet coverage: facets whose pattern matches a presented passage ÷ facets. Sides: positions present (0–2; tasks with sides). Domains: distinct registrable domains among evidence sources. Types: distinct source types (primary = the task\'s primary domains; community/blog by the table in eval/rubric.ts; else other). Freshness: dated evidence sources inside `windowDays` (tasks with a window and a dated source). Tokens / facet: estimated tokens ÷ covered facets (tasks covering none are counted in "none covered").',
      ''
    );
    for (const s of splits) {
      for (const budget of budgets) {
        const group = faceted.filter((g) => g.task.split === s);
        if (group.length === 0) continue;
        out.push(`### ${label}: ${s} — budget ${budget}`, '');
        out.push(
          table(
            ['Variant', 'Tasks', 'Facet coverage', 'Sides present', 'Domains', 'Types', 'Freshness', 'Primary share', 'Tokens / facet', 'None covered'],
            args.variants.map((variant) => {
              const rubrics = group.map((g) => at(g, budget, variant)?.rubric).filter((r): r is RubricMetrics => !!r);
              const sides = rubrics.map((r) => r.sidesPresent).filter((v): v is number => typeof v === 'number');
              const fresh = rubrics.map((r) => r.freshness).filter((v): v is number => typeof v === 'number');
              const primary = rubrics.map((r) => r.primaryShare).filter((v): v is number => typeof v === 'number');
              const perFacet = rubrics.map((r) => r.tokensPerFacet).filter((v): v is number => typeof v === 'number');
              return [
                variant,
                rubrics.length,
                fmt(mean(rubrics.map((r) => r.facetCoverage))),
                sides.length ? `${fmt(mean(sides))} (n=${sides.length})` : '–',
                fmt(mean(rubrics.map((r) => r.domains)), 1),
                fmt(mean(rubrics.map((r) => r.sourceTypes)), 1),
                fresh.length ? `${fmt(mean(fresh))} (n=${fresh.length})` : '–',
                primary.length ? fmt(mean(primary)) : '–',
                perFacet.length ? fmt(mean(perFacet), 0) : '–',
                rubrics.length - perFacet.length
              ];
            })
          ),
          ''
        );
      }
    }
  }

  out.push(
    `## ${label}: citation accuracy`,
    '',
    'Each evidence passage must occur verbatim (whitespace normalised) in the converted page it cites (provider excerpts: in the excerpt text; snippets: in the snippet). A presents search snippets: n/a.',
    ''
  );
  const violations: (string | number)[][] = [];
  out.push(
    table(
      ['Split', 'Budget', ...args.variants],
      splits.flatMap((s) =>
        budgets.map((budget) => [
          s,
          budget,
          ...args.variants.map((variant) => {
            if (variant === 'A') return 'n/a';
            let checked = 0;
            let verbatim = 0;
            for (const g of scored.filter((score) => score.task.split === s)) {
              const citation = at(g, budget, variant)?.citation;
              if (!citation) continue;
              checked += citation.checked;
              verbatim += citation.verbatim;
              for (const v of citation.violations) violations.push([g.task.id, budget, variant, v.evidence, v.kind, v.reason]);
            }
            return pct(verbatim, checked);
          })
        ])
      )
    ),
    ''
  );
  out.push(violations.length ? table(['Task', 'Budget', 'Variant', 'Evidence', 'Kind', 'Reason'], violations) : 'No citation violations.', '');

  const over: (string | number)[][] = [];
  let results = 0;
  for (const g of scored) {
    for (const budget of budgets) {
      for (const variant of args.variants) {
        const check = at(g, budget, variant)?.budgetCheck;
        if (!check) continue;
        results += 1;
        if (!check.ok) over.push([g.task.id, budget, variant, check.estimated, check.measured]);
      }
    }
  }
  out.push(`## ${label}: token budget check`, '', `Packed results checked: ${results}; over budget (estimated or re-measured): ${over.length}.`, '');
  if (over.length) out.push(table(['Task', 'Budget', 'Variant', 'Estimated', 'Measured'], over), '');
  return out.join('\n');
}

// ── Command line ──────────────────────────────────────────────────────────────────────────────

const HELP = `Usage: npm run eval:score -- [--snapshot NAME] [--snapshots-dir DIR] [--budgets 800,2500,6000] [--split dev|heldout|all] [--set core|supplementary|all] [--no-neural] [--model-dir DIR] [--allow-draft]

Replays variants A, B, C, C0 (C without the navigation penalty), E and D (C plus the neural reranker)
offline on a snapshot and writes eval/reports/<snapshot>[-<set>][-<split>].md. Makes no network request.
--snapshot is a directory under eval/snapshots (default: the latest dated one; e.g. 2026-12-20-hybrid-s).
--snapshots-dir reads snapshots from another directory (read only) instead of eval/snapshots.
D loads the provisioned model from --model-dir (default models/reranker; npm run search:provision-model).
When the model or the optional packages are missing, D is left out and the report says why.
--no-neural leaves D out.
--set (default all) chooses the task files; core and supplementary are reported separately, never pooled.
Refuses to score while any selected task label is not frozen, unless --allow-draft is given.`;

/** `--set`: core, supplementary or all (default). */
export function parseSet(value: string | true | undefined): TaskSetOption {
  if (value === undefined) return 'all';
  if (value === 'core' || value === 'supplementary' || value === 'all') return value;
  throw new Error('--set must be core, supplementary or all');
}

/** Report file name: the snapshot name, then the set and split when they are not "all". */
export function reportName(snapshot: string, set: TaskSetOption, split: SplitOption): string {
  return `${snapshot}${set === 'all' ? '' : `-${set}`}${split === 'all' ? '' : `-${split}`}.md`;
}

const DEFAULT_MODEL_DIR = path.resolve(path.dirname(TASKS_FILE), '..', 'models', 'reranker');

/**
 * D's reranker: the production neural reranker (no fallback wrapper, so a load failure is seen here
 * and D is left out instead of silently scoring lexical order). Loaded once with a probe pair.
 */
async function loadNeuralVariant(modelDir: string): Promise<{ reranker?: Reranker; note: string }> {
  const reranker = createNeuralReranker({ modelDir, logger: createLogger('error') });
  const chunk: Chunk = { sourceIndex: 0, index: 0, headingPath: [], text: 'probe', kind: 'prose' };
  try {
    const outcome = await reranker.rerank('probe', [{ chunk, score: 1 }], { signal: new AbortController().signal, deadlineMs: 120_000 });
    if (outcome.ranking !== 'neural') return { note: `D not scored: the neural reranker did not rank (${outcome.fallback ?? 'unknown'}).` };
  } catch (error) {
    const reason = error instanceof RerankerFallbackError ? error.reason : (error as Error).message;
    return { note: `D not scored: the neural reranker is not available (${reason}).` };
  }
  let model = 'unknown model';
  try {
    const manifest = JSON.parse(readFileSync(DEFAULT_MANIFEST_PATH, 'utf8')) as { repo: string; revision: string; model: string };
    model = `${manifest.repo} @ ${manifest.revision.slice(0, 12)}, ${manifest.model}`;
  } catch {
    // The reranker verified the manifest already; this is only the report line.
  }
  return { reranker, note: `D: neural reranker ${model}, intra-op threads 2, every shortlist pair scored (60 s stage deadline, no production 1.5 s cut).` };
}

function latestSnapshot(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort().at(-1);
}

async function main(): Promise<number> {
  let flags: Record<string, string | true>;
  try {
    flags = parseFlags(process.argv.slice(2), {
      snapshot: 'value',
      'snapshots-dir': 'value',
      budgets: 'value',
      split: 'value',
      set: 'value',
      'no-neural': 'boolean',
      'model-dir': 'value',
      'allow-draft': 'boolean',
      help: 'boolean'
    });
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }

  if (flags.help) {
    console.log(HELP);
    return 0;
  }

  let split: SplitOption;
  let set: TaskSetOption;
  try {
    split = parseSplit(flags.split);
    set = parseSet(flags.set);
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }

  const budgets = typeof flags.budgets === 'string' ? flags.budgets.split(',').map((value) => Number.parseInt(value.trim(), 10)) : [...DEFAULT_BUDGETS];
  if (budgets.some((value) => !Number.isInteger(value) || value < 600 || value > 50_000)) {
    console.error('--budgets must be whole numbers between 600 and 50000');
    return 2;
  }

  const snapshotsDir = typeof flags['snapshots-dir'] === 'string' ? path.resolve(flags['snapshots-dir']) : SNAPSHOTS_DIR;
  const date = typeof flags.snapshot === 'string' ? flags.snapshot : latestSnapshot(snapshotsDir);
  if (!date || !existsSync(path.join(snapshotsDir, date, 'manifest.json'))) {
    console.error('No snapshot found. Take one with: npm run eval:snapshot');
    return 2;
  }

  const tasks = loadTasks({ set });
  const notFrozen = tasks.filter((task) => task.labelStatus !== 'frozen');
  if (notFrozen.length > 0 && !flags['allow-draft']) {
    console.error(
      `Refusing to score: ${notFrozen.length} task label(s) are not frozen. Verify the labels against the snapshot, set labelStatus "frozen", ` +
        'commit "M4-T5: freeze evaluation labels", then score. (--allow-draft overrides for harness checks only.)'
    );
    return 2;
  }

  let tasksFileCommit: string | null = null;
  try {
    const files = set === 'core' ? [TASKS_FILE] : set === 'supplementary' ? [SUPPLEMENTARY_TASKS_FILE] : [TASKS_FILE, SUPPLEMENTARY_TASKS_FILE];
    tasksFileCommit = execFileSync('git', ['log', '-1', '--format=%H', '--', ...files], { cwd: path.dirname(TASKS_FILE), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    tasksFileCommit = null;
  }

  const neural = flags['no-neural'] ? { note: 'D not scored (--no-neural).' } : await loadNeuralVariant(typeof flags['model-dir'] === 'string' ? flags['model-dir'] : DEFAULT_MODEL_DIR);
  if (!neural.reranker) console.error(neural.note);
  const { markdown } = await scoreSnapshot({
    snapshotDir: path.join(snapshotsDir, date),
    tasks,
    budgets,
    split,
    tasksFileCommit,
    ...(neural.reranker ? { neural: neural.reranker } : {}),
    neuralNote: neural.note
  });
  mkdirSync(REPORTS_DIR, { recursive: true });
  const file = path.join(REPORTS_DIR, reportName(date, set, split));
  writeFileSync(file, `${markdown}\n`);
  console.log(`Report written: ${file}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  );
}
