import { randomUUID } from 'node:crypto';

import type { AppConfig } from '../config.js';
import { WebFetchError, type WebFetchErrorType } from '../services/errors.js';
import { createDocumentService, type DocumentService, type RetrievedDocument } from '../services/document.js';
import type { Logger } from '../utils/logger.js';
import { fillEstimate, measure, packResult, resolveBudget, shrinkEnvelope, type PackItem, type PackSource, type SearchMode } from './budget.js';
import { chunkDocument } from './chunker.js';
import { EVIDENCE_POOL_BALANCED, EVIDENCE_POOL_DEEP, selectEvidence, type SelectedPassage } from './evidence.js';
import { rankLexical, type LexicalDoc } from './lexical.js';
import { buildShortlist, createLexicalReranker, evidenceEligibility, SHORTLIST_BALANCED, SHORTLIST_DEEP, type Reranker } from './reranker.js';
import { createConfiguredReranker } from './neural-reranker.js';
import { classifyIntent, type IntentResult } from './intent.js';
import {
  createHostMemory,
  createTtlCache,
  DOCUMENT_CACHE_MAX_CHARS,
  DOCUMENT_CACHE_MAX_ENTRIES,
  FRESH_DOCUMENT_MAX_AGE_MS,
  hostMemoryFailure,
  NEGATIVE_CACHE_MAX_ENTRIES,
  NEGATIVE_CACHE_TTL_MS,
  negativeCacheable,
  type HostMemoryStore,
  type TtlCacheHandle
} from './cache.js';
import { createCachingDocuments, type CachingDocuments } from './document-cache.js';
import { createSearchMetrics, type SearchMetrics } from './metrics.js';
import { createTavilyReconciler, type TavilyReconciler, type TavilyReconcilerOverrides } from './tavily-reconcile.js';
import { sharedRobotsPolicy, type RobotsGate } from '../services/robots.js';
import { createSelector, defaultCandidatePolicy, queryTerms, rankCandidates, type CandidatePolicy, type RankedCandidate, type Selector } from './candidates.js';
import type { EnabledSearchConfig } from './config.js';
import type { ProviderDiagnosticsOutput, WebSearchInput, WebSearchResult, WebSearchSource } from './contract.js';
import { cut } from './http.js';
import { NOTES } from './notes.js';
import { checkOutboundQuery, isInternalHostname, OUTBOUND_REFUSAL_MESSAGE } from './privacy.js';
import { normaliseDomains, planQueries, withSiteFilter } from './query.js';
import {
  createDeadline,
  createSearchLimits,
  LimitBusyError,
  PAGE_BODY_MAX_BYTES,
  PASSAGES_PER_SEARCH,
  PROCESS_RATE_KEY,
  PROVIDER_REQUESTS_IN_FLIGHT,
  RERANK_STAGE_TIMEOUT_MS,
  resolveModeProfiles,
  SEARCH_SLOT_WAIT_MS,
  SEARXNG_CACHE_MAX_ENTRIES,
  SEARXNG_CACHE_TTL_MS,
  SEARXNG_PACER,
  TtlCache,
  type Pacer,
  type Deadline,
  type ModeProfile,
  type ModeProfileOverride,
  type SearchLimits,
  type Semaphore
} from './limits.js';
import { createReadiness, type Readiness, type ReadinessState } from './readiness.js';
import { retrievePages, type RetrievalResult } from './retrieval.js';
import { createSearxngProvider } from './searxng-provider.js';
import { createBraveProvider } from './brave-provider.js';
import { METERED_PROVIDERS, type MeteredProviderName } from './config.js';
import { createExaProvider } from './exa-provider.js';
import { openLedger, type UsageLedger } from './ledger.js';
import { defaultEngineUsageStore, type EngineUsageStore } from './engine-usage.js';
import { clientKeyFor, createMeter, MeteredProviderError, PROVIDER_TIMEOUT_MS, type Meter } from './meter.js';
import { loadPricing, type PricingLoad } from './pricing.js';
import { createRoutedExecutor, DEADLINE_MARGIN_MS, routedAvailability } from './router.js';
import { createTavilyProvider } from './tavily-provider.js';
import {
  SearchProviderError,
  type EngineFailureReason,
  type SearchCandidate,
  type SearchCategory,
  type SearchProvider,
  type SearchProviderResponse,
  type SearchRequest
} from './types.js';

/**
 * Orchestrator (docs/web-search/02-architecture.md#orchestrator-srcsearchweb-searchts).
 * Discovery lists ranked links with snippets; balanced and deep read pages, rank their passages
 * (chunker → BM25 → reranker → evidence selection) and pack them to the budget.
 */

const MAX_UNRESPONSIVE_LISTED = 8;
const SOURCE_SNIPPET_CHARS = 300;
const DEFAULT_MAX_RESULTS = 10;
const ENGINE_NAME_CHARS = 32;
const SOURCE_TITLE_CHARS = 300;

export type WebSearchService = (
  input: WebSearchInput,
  context: { signal: AbortSignal; clientIp: string }
) => Promise<WebSearchResult>;

/** A typed tool error: rendered as `{ ok: false, error: { type, message, retryable, details } }`. */
export class SearchToolError extends WebFetchError {
  constructor(
    type: WebFetchErrorType,
    message: string,
    readonly retryable: boolean,
    readonly info: Readonly<Record<string, string>> = {}
  ) {
    super(type, message);
    this.name = 'SearchToolError';
  }

  toJSON(): { ok: false; error: { type: string; message: string; retryable: boolean; details?: Record<string, string> } } {
    return {
      ok: false,
      error: {
        type: this.type,
        message: this.message,
        retryable: this.retryable,
        ...(Object.keys(this.info).length ? { details: { ...this.info } } : {})
      }
    };
  }
}

/** What one search needs from the provider stage. */
export interface SearchPlan {
  readonly queries: readonly string[]; // normalised; index 0 = primary
  readonly category: SearchCategory;
  readonly language?: string;
  readonly freshness?: SearchRequest['freshness'];
  readonly includeDomains: readonly string[];
  readonly excludeDomains: readonly string[];
  /** Query intent (intent.ts); the router classifies the primary query when absent. */
  readonly intent?: IntentResult;
}

export interface ProviderRun {
  readonly responses: SearchCandidate[][]; // per query index
  readonly unresponsive: { engine: string; reason: EngineFailureReason }[];
  readonly timeRangeApplied: boolean;
  readonly queriesSent: readonly string[];
  readonly notes: readonly string[];
  readonly provider?: ProviderDiagnosticsOutput;
  /** SearXNG answered from its identical-query cache. */
  readonly cached?: boolean;
  /** Routing facts for logs and metrics (never sent to the client beyond `applied.intent`). */
  readonly routing?: { readonly intent: string; readonly narrow: boolean; readonly meteredDispatched: number; readonly escalated: boolean };
}

export type SearchExecutor = (
  plan: SearchPlan,
  context: { signal: AbortSignal; deadline: number; clientIp: string; clientKey: string; toolCallId: string }
) => Promise<ProviderRun>;

export interface Availability {
  /** Whether a search could run now. Network-free apart from the cached local SearXNG probe. */
  check(options: { forceProbe: boolean }): Promise<{ available: boolean; state: string; reason?: string }>;
}

export interface WebSearchServiceDeps {
  readonly config: EnabledSearchConfig;
  readonly executor: SearchExecutor;
  readonly availability: Availability;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly candidatePolicy?: CandidatePolicy;
  readonly outboundSecrets?: readonly string[];
  /** Process-wide limits; built once in createSearchServices. A private set is made when absent (unit tests). */
  readonly limits?: SearchLimits;
  /** Test-only: mode profile overrides (e.g. 300 ms deadlines). */
  readonly modeProfile?: ModeProfileOverride;
  /** Page reading (balanced, deep). Without it nothing is fetched (unit tests of other stages). */
  readonly documents?: { readonly service: DocumentService; readonly requestTimeoutMs: number; readonly maxFetchBytes: number };
  /** Second ranking stage (default: lexical, which keeps the BM25 order). */
  readonly reranker?: Reranker;
  /** Search caches (M6-T2): documents, negative URL cache, host fetchability memory. None when absent. */
  readonly caches?: SearchCaches;
  /** In-memory counters for /health/search (M6-T4). */
  readonly metrics?: SearchMetrics;
}

/** The page caches shared by all searches of a process (05 — Caching). `web_fetch` never uses them. */
export interface SearchCaches {
  readonly documents: CachingDocuments;
  readonly documentStore: TtlCacheHandle<RetrievedDocument>;
  readonly negative: TtlCacheHandle<string>;
  readonly hostMemory: HostMemoryStore;
}

export function createSearchCaches(inner: DocumentService, options: { robots?: RobotsGate; now?: () => number; policy?: CandidatePolicy } = {}): SearchCaches {
  const documentStore = createTtlCache<RetrievedDocument>({
    maxEntries: DOCUMENT_CACHE_MAX_ENTRIES,
    maxWeight: DOCUMENT_CACHE_MAX_CHARS,
    weigh: (document) => document.markdown.length,
    ...(options.now ? { now: options.now } : {})
  });
  return {
    documents: createCachingDocuments(inner, { cache: documentStore, ...(options.robots ? { robots: options.robots } : {}), ...(options.policy ? { policy: options.policy } : {}) }),
    documentStore,
    negative: createTtlCache<string>({ maxEntries: NEGATIVE_CACHE_MAX_ENTRIES, ...(options.now ? { now: options.now } : {}) }),
    hostMemory: createHostMemory(options.now)
  };
}

export function createWebSearchService(deps: WebSearchServiceDeps): WebSearchService {
  const now = deps.now ?? Date.now;
  const limits = deps.limits ?? createSearchLimits({ rateLimitWindowMs: 60_000, rateLimitMax: deps.config.rateLimitMax });
  const profiles = resolveModeProfiles(deps.modeProfile);

  return async (input, context) => {
    const started = now();
    const toolCallId = randomUUID();
    const mode = input.mode;
    const profile = profiles[mode];

    // 1. Rate: per client, then process-wide (02 — Limits and deadlines). Checked before anything
    //    else so that every web_search call counts, valid or not.
    try {
      checkRate(limits, context.clientIp);
    } catch (error) {
      deps.metrics?.count('rateLimited');
      throw error;
    }

    const includeDomains = normaliseDomains(input.includeDomains);
    const excludeDomains = normaliseDomains(input.excludeDomains);

    const conflict = includeDomains.find((domain) => excludeDomains.includes(domain));
    if (conflict) {
      throw new SearchToolError('PARSE_ERROR', `Hostname ${conflict} is in both includeDomains and excludeDomains.`, false);
    }

    const planned = planQueries(input, profile.alternates);
    if (!planned.queries[0]) {
      throw new SearchToolError('PARSE_ERROR', 'The query is empty after normalisation.', false);
    }

    for (const query of planned.queries) {
      if (!checkOutboundQuery(query, deps.outboundSecrets ?? []).ok) {
        throw new SearchToolError('PARSE_ERROR', OUTBOUND_REFUSAL_MESSAGE, false);
      }
    }
    // Domain filters travel to providers too (`site:` terms, include/exclude fields).
    for (const domain of [...(input.includeDomains ?? []), ...(input.excludeDomains ?? [])]) {
      if (isInternalHostname(domain) || !checkOutboundQuery(domain, deps.outboundSecrets ?? []).ok) {
        throw new SearchToolError('PARSE_ERROR', OUTBOUND_REFUSAL_MESSAGE, false);
      }
    }

    const ignoredOptions: string[] = [];
    if (mode === 'discovery' && input.maxPages !== undefined) ignoredOptions.push('maxPages');
    if (planned.ignoredAlternates > 0) ignoredOptions.push('alternateQueries');

    const budget = resolveBudget(input, mode, deps.config.maxTokenBudget);
    // The deadline starts when the handler accepts the call, so readiness and queue wait count.
    // Deadlines are wall-clock (the injectable `now` is for reporting and ledger timestamps).
    const deadline = createDeadline(Math.min(profile.deadlineMs, deps.config.deadlineMs), context.signal);
    const metrics = deps.metrics;
    try {
      // 2. Readiness: an unavailable backend is reported without queueing.
      const availability = await deps.availability.check({ forceProbe: true });
      if (!availability.available) {
        throw unavailableError(availability.state, availability.reason);
      }

      // 3. A search slot, waiting at most 3 s (and never past the deadline).
      const release = await acquireSearchSlot(limits.searches, context.signal, Math.min(SEARCH_SLOT_WAIT_MS, deadline.remaining()));
      try {
        const result = await runSearch(deps, now, {
          input,
          context,
          started,
          toolCallId,
          includeDomains,
          excludeDomains,
          planned,
          ignoredOptions,
          budget,
          deadline,
          profile,
          limits
        });
        metrics?.count('searches');
        if (result.status === 'partial') metrics?.count('searchesPartial');
        if (result.status === 'no_results') metrics?.count('searchesNoResults');
        metrics?.observe('totalMs', result.diagnostics.elapsedMs);
        metrics?.observe('responseTokens', result.budget.estimated);
        return result;
      } finally {
        release();
      }
    } catch (error) {
      if (metrics) countFailure(metrics, error, context.signal.aborted);
      throw error;
    } finally {
      deadline.dispose();
    }
  };
}

function countFailure(metrics: SearchMetrics, error: unknown, cancelled: boolean): void {
  if (cancelled || (error instanceof SearchToolError && error.type === 'ABORTED')) {
    metrics.count('cancelled');
    return;
  }
  metrics.count('searchesFailed');
  if (error instanceof SearchToolError) {
    if (error.type === 'SEARCH_BUSY') metrics.count('busyRejections');
    if (error.type === 'SEARCH_RATE_LIMITED') metrics.count('rateLimited');
    if (error.type === 'TIMEOUT') metrics.count('deadlineHits');
  }
}

interface SearchCall {
  readonly input: WebSearchInput;
  readonly context: { signal: AbortSignal; clientIp: string };
  readonly started: number;
  readonly toolCallId: string;
  readonly includeDomains: string[];
  readonly excludeDomains: string[];
  readonly planned: ReturnType<typeof planQueries>;
  readonly ignoredOptions: string[];
  readonly budget: ReturnType<typeof resolveBudget>;
  readonly deadline: ReturnType<typeof createDeadline>;
  readonly profile: ModeProfile;
  readonly limits: SearchLimits;
}

function checkRate(limits: SearchLimits, clientIp: string): void {
  for (const [scope, limiter, key] of [
    ['client', limits.clientRate, clientIp],
    ['process', limits.processRate, PROCESS_RATE_KEY]
  ] as const) {
    const result = limiter.check(key);
    if (!result.allowed) {
      const retryAfterSeconds = String(result.retryAfterSeconds ?? 1);
      throw new SearchToolError(
        'SEARCH_RATE_LIMITED',
        scope === 'client'
          ? `Too many searches from this client; retry in ${retryAfterSeconds} s.`
          : `Too many searches on this server; retry in ${retryAfterSeconds} s.`,
        true,
        { scope, retryAfterSeconds }
      );
    }
  }
}

async function acquireSearchSlot(searches: Semaphore, signal: AbortSignal, timeoutMs: number): Promise<() => void> {
  try {
    return await searches.acquire({ signal, timeoutMs });
  } catch (error) {
    if (error instanceof LimitBusyError) {
      throw new SearchToolError(
        'SEARCH_BUSY',
        error.reason === 'queue_full'
          ? 'Search is busy: too many searches are running or queued. Retry shortly.'
          : 'Search is busy: no search slot became free in time. Retry shortly.',
        true,
        { reason: error.reason }
      );
    }

    throw error;
  }
}

async function runSearch(deps: WebSearchServiceDeps, now: () => number, call: SearchCall): Promise<WebSearchResult> {
  const { input, context, started, toolCallId, includeDomains, excludeDomains, planned, ignoredOptions, budget, deadline } = call;
  const mode = input.mode;
  const signal = deadline.signal;

  const intent = classifyIntent({ query: planned.queries[0], category: input.category, freshness: input.freshness, includeDomains });
  const plan: SearchPlan = {
    queries: planned.queries,
    category: input.category,
    language: input.language,
    freshness: input.freshness,
    includeDomains,
    excludeDomains,
    intent
  };

  let run: ProviderRun;
  const providerStarted = Date.now();
  try {
    run = await deps.executor(plan, { signal, deadline: deadline.at, clientIp: context.clientIp, clientKey: clientKeyFor(context.clientIp), toolCallId });
  } catch (error) {
    if (context.signal.aborted) {
      throw error;
    }

    if (signal.aborted && !(error instanceof SearchToolError)) {
      throw new SearchToolError('TIMEOUT', 'The search deadline passed before any result was available.', true);
    }

    throw error;
  }

  const fused = rankCandidates(run.responses, {
    includeDomains,
    excludeDomains,
    policy: deps.candidatePolicy
  });
  const counts = fused.counts;
  // Freshness post-filter (M6-T1): when no provider filtered by date, drop candidates whose stated
  // date is older than the window; undated candidates are kept (a note says so).
  const ranked =
    input.freshness && !run.timeRangeApplied
      ? fused.ranked.filter((candidate) => withinFreshness(candidate.publishedAt, input.freshness as NonNullable<WebSearchInput['freshness']>, now()))
      : fused.ranked;
  const fresh = Boolean(input.freshness) || input.category === 'news';
  // Stage timings for the "Search completed" log.
  const trace = { providerMs: Date.now() - providerStarted, fetchMs: 0, convertMs: 0, retrievalMs: 0 };

  const rankIndex = new Map(ranked.map((candidate, index) => [candidate.key, index]));
  // Balanced and deep: read pages (05 — Page selection, Page retrieval).
  let reading: Reading | undefined;
  if (mode !== 'discovery') {
    const pagesWanted = input.maxPages ?? call.profile.pages;
    const { selector, order: selectedOrder } = recordingSelector(
      createSelector(ranked, {
        diversity: includeDomains.length === 0,
        queryTerms: queryTerms(planned.queries[0]),
        ...(mode === 'balanced' ? { excerptAware: { freshness: Boolean(input.freshness) } } : {}),
        ...(deps.caches
          ? { hostMemory: deps.caches.hostMemory, negativeCache: { get: (key: string) => deps.caches?.negative.get(key) } }
          : {})
      })
    );
    let retrieval: RetrievalResult | undefined;
    if (deps.documents && ranked.length > 0) {
      retrieval = await retrievePages({
        selector,
        pages: pagesWanted,
        replacements: call.profile.replacements,
        pageTimeoutMs: Math.min(call.profile.pageTimeoutMs, deps.documents.requestTimeoutMs),
        pageCap: Math.min(deps.documents.maxFetchBytes, PAGE_BODY_MAX_BYTES),
        deadline,
        signal,
        fetchPerHost: call.limits.fetchPerHost,
        document: deps.caches ? deps.caches.documents.forSearch(fresh ? { maxAgeMs: FRESH_DOCUMENT_MAX_AGE_MS } : {}) : deps.documents.service,
        rankOf: (candidate) => rankIndex.get(candidate.key) ?? Number.MAX_SAFE_INTEGER,
        urlPolicy: deps.candidatePolicy ?? defaultCandidatePolicy,
        ...(deps.caches ? { onOutcome: (candidate, outcome) => remember(deps.caches as SearchCaches, candidate, outcome) } : {})
      });
      trace.fetchMs = retrieval.trace.fetchMs;
      trace.convertMs = retrieval.trace.convertMs;
      trace.retrievalMs = retrieval.trace.elapsedMs;
    }

    // The client has gone: no result is sent.
    if (context.signal.aborted) {
      throw new SearchToolError('ABORTED', 'The search was cancelled.', true);
    }

    reading = { selector, retrieval, target: Math.min(pagesWanted, selector.eligible), selectedOrder };
  }

  // Passage ranking (05 — Chunking, Lexical ranking, Neural reranking, Evidence selection).
  let passages: PassageRanking | undefined;
  if (reading) {
    passages = await rankPassages(reading, ranked, {
      queries: planned.queries,
      mode,
      limit: budget.limit,
      reranker: deps.reranker ?? createLexicalReranker(),
      deadline,
      signal
    });
    if (context.signal.aborted) {
      throw new SearchToolError('ABORTED', 'The search was cancelled.', true);
    }
  }

  const notes = [...budget.notes, ...run.notes];
  if (input.freshness && !run.timeRangeApplied) notes.push(NOTES.freshnessNotFiltered());
  if (ranked.length === 0) {
    notes.push(run.unresponsive.length > 0 ? NOTES.noResultsEnginesFailed(run.unresponsive.length) : NOTES.noResultsGenuine());
  } else if (ranked.length < 3) {
    notes.push(NOTES.fewResults());
  }
  const pagesRead = reading?.retrieval?.pages.length ?? 0;
  const dateConflicts = (reading?.retrieval?.pages ?? []).filter(({ candidate, document }) => datesConflict(document.metadata?.publishedAt, candidate.publishedAt)).length;
  if (dateConflicts > 0) notes.push(NOTES.dateConflict(dateConflicts));
  if (reading && ranked.length > 0) {
    if (passages?.allZero) notes.push(NOTES.noPassageMatched());
    else if (pagesRead === 0 && (passages?.passages ?? 0) === 0 && reading.target > 0) notes.push(NOTES.noPageRead());
    if (reading.retrieval?.stoppedBy === 'window') notes.push(NOTES.retrievalCutShort());
    const failures = [...(reading.retrieval?.failures ?? []), ...reading.selector.cachedFailures];
    if (failures.some((entry) => entry.failure === 'robots_disallowed')) notes.push(NOTES.robotsSkipped());
  }

  const sentDiffers = run.queriesSent.length > 1 || run.queriesSent[0] !== input.query;
  const base: WebSearchResult = {
    ok: true,
    query: input.query,
    status: ranked.length === 0 ? 'no_results' : reading && pagesRead < reading.target ? 'partial' : 'ok',
    mode,
    contentTrust: 'untrusted_web_content',
    applied: {
      ...(sentDiffers ? { queries: [...run.queriesSent] } : {}),
      category: input.category,
      intent: intent.intent,
      ...(input.language ? { language: input.language } : {}),
      ...(input.freshness ? { freshness: { requested: input.freshness, providerFilter: run.timeRangeApplied } } : {}),
      ...(includeDomains.length ? { includeDomains } : {}),
      ...(excludeDomains.length ? { excludeDomains } : {}),
      ...(ignoredOptions.length ? { ignoredOptions } : {})
    },
    sources: [],
    evidence: [],
    diagnostics: {
      ranking: passages?.ranking ?? 'none',
      ...(passages?.fallback ? { rerankerFallback: passages.fallback } : {}),
      engines: {
        unresponsive: run.unresponsive
          .slice(0, MAX_UNRESPONSIVE_LISTED)
          .map((entry) => ({ engine: cut(entry.engine, ENGINE_NAME_CHARS), reason: entry.reason }))
      },
      counts: { candidates: ranked.length, pagesAttempted: 0, pagesFetched: 0, passages: 0, sourcesWithEvidence: 0 },
      ...(run.provider ? { provider: run.provider } : {}),
      notes,
      elapsedMs: Math.max(0, now() - started)
    },
    budget: { limit: budget.limit, estimated: 0, basis: budget.basis, omittedPassages: 0 }
  };

  const maxResults = input.maxResults ?? DEFAULT_MAX_RESULTS;
  const packStarted = Date.now();
  const result = reading
    ? packReading(base, ranked, reading, passages, maxResults, budget.limit)
    : packDiscovery(base, ranked, maxResults, budget.limit);
  const packMs = Date.now() - packStarted;

  const documentHits = deps.caches ? (reading?.retrieval?.pages ?? []).filter(({ document }) => deps.caches?.documents.wasCached(document)).length : 0;
  const metrics = deps.metrics;
  if (metrics) {
    metrics.observe('providerMs', trace.providerMs);
    if (run.cached) metrics.count('cacheHits');
    if (documentHits) metrics.count('documentCacheHits', documentHits);
    if (reading?.retrieval) {
      metrics.count('pagesAttempted', reading.retrieval.attempted);
      metrics.count('pagesFetched', pagesRead);
      metrics.observe('fetchStageMs', trace.retrievalMs);
      if (reading.retrieval.stoppedBy === 'window') metrics.count('deadlineHits');
    }
    if (passages) metrics.observe('rerankMs', passages.ms.rerank);
    if (run.routing?.meteredDispatched) metrics.count('meteredDispatched', run.routing.meteredDispatched);
    if (run.routing?.escalated) metrics.count('meteredEscalations');
    if (run.provider?.fallbacks.length) metrics.count('meteredFallbacks');
  }

  deps.logger.info('Search completed', {
    requestId: toolCallId.replace(/-/g, '').slice(0, 8),
    mode,
    status: result.status,
    queryChars: input.query.length,
    ...(deps.config.logQueries ? { query: input.query } : {}),
    cache: run.cached ? 'hit' : 'miss',
    ...(documentHits ? { documentCacheHits: documentHits } : {}),
    intent: intent.intent,
    ...(run.routing ? { meteredDispatched: run.routing.meteredDispatched, escalated: run.routing.escalated } : {}),
    ranking: result.diagnostics.ranking,
    ...(result.diagnostics.rerankerFallback ? { rerankerFallback: result.diagnostics.rerankerFallback } : {}),
    deadlineHit: reading?.retrieval?.stoppedBy === 'window',
    provider: run.provider?.used ?? 'searxng',
    counts: { received: counts.received, candidates: ranked.length, merged: counts.merged, sources: result.sources.length },
    ms: {
      total: result.diagnostics.elapsedMs,
      provider: trace.providerMs,
      ...(reading ? { fetch: trace.fetchMs, convert: trace.convertMs, retrieval: trace.retrievalMs } : {}),
      ...(passages ? { chunk: passages.ms.chunk, lexical: passages.ms.lexical, rerank: passages.ms.rerank } : {}),
      pack: packMs
    },
    ...(reading?.retrieval
      ? { pages: { attempted: reading.retrieval.attempted, read: pagesRead, stoppedBy: reading.retrieval.stoppedBy } }
      : {}),
    ...(passages
      ? { passages: passages.passages, selected: passages.selected.length, evidence: result.evidence.length, omitted: result.budget.omittedPassages }
      : {}),
    budget: { limit: result.budget.limit, estimated: result.budget.estimated },
    enginesUnresponsive: result.diagnostics.engines.unresponsive
  });

  return result;
}

/** Freshness windows for the post-filter (05 — Freshness). */
export const FRESHNESS_WINDOW_MS = {
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 31 * 24 * 60 * 60 * 1000,
  year: 366 * 24 * 60 * 60 * 1000
} as const;

/** Undated (or unparsable) candidates are kept; dated ones must fall inside the window. */
export function withinFreshness(publishedAt: string | undefined, freshness: keyof typeof FRESHNESS_WINDOW_MS, now: number): boolean {
  if (!publishedAt) return true;
  const at = Date.parse(publishedAt);
  if (!Number.isFinite(at)) return true;
  return at >= now - FRESHNESS_WINDOW_MS[freshness];
}

const DATE_CONFLICT_MS = 2 * 24 * 60 * 60 * 1000;

/** Page and engine dates both stated and more than two days apart. */
export function datesConflict(pageDate: string | undefined, engineDate: string | undefined): boolean {
  if (!pageDate || !engineDate) return false;
  const a = Date.parse(pageDate);
  const b = Date.parse(engineDate);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > DATE_CONFLICT_MS;
}

/** Cache bookkeeping after each page outcome (M6-T2): negative URL cache and host fetchability memory. */
function remember(caches: SearchCaches, candidate: RankedCandidate, outcome: { readonly failure?: string }): void {
  if (!outcome.failure) return;
  if (negativeCacheable(outcome.failure)) caches.negative.set(candidate.key, outcome.failure, NEGATIVE_CACHE_TTL_MS);
  if (hostMemoryFailure(outcome.failure)) caches.hostMemory.record(candidate.host);
}

interface Reading {
  readonly selector: Selector;
  /** Absent when no document service is configured (unit tests) or there were no candidates. */
  readonly retrieval?: RetrievalResult;
  /** min(maxPages, fetchable candidates): the number of pages a complete read means. */
  readonly target: number;
  /** The order in which the selector offered candidates (dedupe key → 0, 1, …). */
  readonly selectedOrder: ReadonlyMap<string, number>;
}

/** Records the order of `next()` calls: "the page that was selected earlier" breaks ranking ties. */
function recordingSelector(selector: Selector): { selector: Selector; order: Map<string, number> } {
  const order = new Map<string, number>();
  return {
    order,
    selector: {
      excerptOnly: selector.excerptOnly,
      cachedFailures: selector.cachedFailures,
      eligible: selector.eligible,
      next() {
        const candidate = selector.next();
        if (candidate && !order.has(candidate.key)) order.set(candidate.key, order.size);
        return candidate;
      }
    }
  };
}

/** A document whose passages are ranked: a read page, or a candidate's provider excerpts. */
interface PassageSource {
  readonly sourceIndex: number;
  readonly candidate: RankedCandidate;
  readonly document?: RetrievedDocument; // absent for provider excerpts
  readonly truncated: boolean; // cut by the per-document or per-search passage limit
}

interface PassageRanking {
  readonly sources: readonly PassageSource[];
  readonly passages: number;
  readonly selected: readonly SelectedPassage[];
  readonly ranking: 'lexical' | 'neural' | 'none';
  readonly fallback?: string;
  readonly allZero: boolean;
  readonly ms: { readonly chunk: number; readonly lexical: number; readonly rerank: number };
}

/**
 * Balanced and deep after retrieval (M4-T4): chunk every read page (and provider excerpts) up to
 * 3,000 passages → BM25 → shortlist → reranker → reranked shortlist + the rest in BM25 order →
 * evidence selection.
 */
async function rankPassages(
  reading: Reading,
  ranked: readonly RankedCandidate[],
  args: {
    readonly queries: readonly string[];
    readonly mode: SearchMode;
    readonly limit: number;
    readonly reranker: Reranker;
    readonly deadline: Deadline;
    readonly signal: AbortSignal;
  }
): Promise<PassageRanking> {
  const rankOf = new Map(ranked.map((candidate, index) => [candidate.key, index]));
  const selectionOrder = (candidate: RankedCandidate) => reading.selectedOrder.get(candidate.key) ?? ranked.length + (rankOf.get(candidate.key) ?? 0);
  const pages = [...(reading.retrieval?.pages ?? [])].sort((a, b) => selectionOrder(a.candidate) - selectionOrder(b.candidate));

  const chunkStarted = Date.now();
  const inputs: { candidate: RankedCandidate; document?: RetrievedDocument; markdown: string; title: string }[] = [
    ...pages.map(({ candidate, document }) => ({ candidate, document, markdown: document.markdown, title: candidate.title || document.title || '' })),
    ...reading.selector.excerptOnly.map((candidate) => ({ candidate, markdown: (candidate.excerpts ?? []).join('\n\n'), title: candidate.title }))
  ];
  const sources: PassageSource[] = [];
  const docs: LexicalDoc[] = [];
  for (const [sourceIndex, entry] of inputs.entries()) {
    const room = PASSAGES_PER_SEARCH - docs.length;
    const { chunks, truncated } =
      room > 0 ? chunkDocument(entry.markdown, sourceIndex, entry.document ? {} : { kind: 'provider_excerpt' }) : { chunks: [], truncated: true };
    const kept = chunks.slice(0, Math.max(0, room));
    for (const chunk of kept) docs.push({ chunk, title: entry.title });
    sources.push({ sourceIndex, candidate: entry.candidate, document: entry.document, truncated: truncated || kept.length < chunks.length });
  }
  const chunkMs = Date.now() - chunkStarted;

  if (docs.length === 0) {
    return { sources, passages: 0, selected: [], ranking: 'none', allZero: false, ms: { chunk: chunkMs, lexical: 0, rerank: 0 } };
  }

  const lexicalStarted = Date.now();
  const lexical = rankLexical(args.queries, docs);
  const lexicalMs = Date.now() - lexicalStarted;
  const pool = args.mode === 'deep' ? EVIDENCE_POOL_DEEP : EVIDENCE_POOL_BALANCED;

  if (lexical.allZero) {
    // No passage matched any query term: the lead passages are returned and are the eligible ones.
    const selected = selectEvidence(lexical.ranked, { pool, budgetTokens: args.limit, eligible: () => true });
    return { sources, passages: docs.length, selected, ranking: 'lexical', allZero: true, ms: { chunk: chunkMs, lexical: lexicalMs, rerank: 0 } };
  }

  const rerankStarted = Date.now();
  const fetched = new Set(sources.filter((source) => source.document).map((source) => source.sourceIndex));
  const { shortlist, rest } = buildShortlist(lexical.ranked, args.mode === 'deep' ? SHORTLIST_DEEP : SHORTLIST_BALANCED, (i) => fetched.has(i));
  const outcome = await args.reranker.rerank(args.queries[0], shortlist, {
    signal: args.signal,
    deadlineMs: Math.max(0, Math.min(RERANK_STAGE_TIMEOUT_MS, args.deadline.remaining()))
  });
  const rerankMs = Date.now() - rerankStarted;

  // Eligibility (05 — Evidence selection): BM25 score above zero, or scored by the model (the
  // first `rerankedCount` entries of the outcome).
  const eligible = evidenceEligibility(outcome, lexical.ranked);
  const selected = selectEvidence([...outcome.ranked, ...rest], { pool, budgetTokens: args.limit, eligible });
  return {
    sources,
    passages: docs.length,
    selected,
    ranking: outcome.ranking,
    ...(outcome.fallback && outcome.fallback !== 'not_configured' ? { fallback: outcome.fallback } : {}),
    allZero: false,
    ms: { chunk: chunkMs, lexical: lexicalMs, rerank: rerankMs }
  };
}

const HEADING_LEVELS_SHOWN = 3;

/**
 * Balanced and deep output: ranked passages as evidence, or, when nothing could be read, the
 * search snippets (04 — Partial success). Packing follows 05 — Token budget and packing.
 */
export function packReading(
  base: WebSearchResult,
  ranked: readonly RankedCandidate[],
  reading: Reading,
  passages: PassageRanking | undefined,
  maxResults: number,
  limit: number
): WebSearchResult {
  const rankOf = new Map(ranked.map((candidate, index) => [candidate.key, index]));
  const byRank = <T extends { candidate: RankedCandidate }>(items: readonly T[]) =>
    [...items].sort((a, b) => (rankOf.get(a.candidate.key) ?? 0) - (rankOf.get(b.candidate.key) ?? 0));

  const retrieval = reading.retrieval;
  const passageSources = passages?.sources ?? [];
  const duplicates = byRank(retrieval?.duplicates ?? []);
  const allFailures = [...(retrieval?.failures ?? []), ...reading.selector.cachedFailures];
  const failed = byRank(allFailures.filter((f) => f.failure !== 'not_attempted'));
  const notAttempted = byRank(allFailures.filter((f) => f.failure === 'not_attempted'));
  const listed = new Set([...passageSources, ...duplicates, ...failed, ...notAttempted].map((item) => item.candidate.key));
  const rest = ranked.filter((candidate) => !listed.has(candidate.key));

  // Temporary ids: passage sources, duplicates, failures, never started, the rest.
  const tempId = new Map<string, string>();
  [...passageSources.map((s) => s.candidate), ...duplicates.map((d) => d.candidate), ...failed.map((f) => f.candidate), ...notAttempted.map((n) => n.candidate), ...rest].forEach(
    (candidate, index) => tempId.set(candidate.key, `S${index + 1}`)
  );
  const idOf = (candidate: RankedCandidate) => tempId.get(candidate.key) as string;

  const sources = new Map<string, PackSource>();
  const both = (source: WebSearchSource): PackSource => ({ withEvidence: source, alone: source });
  for (const { candidate, document, truncated } of passageSources) {
    const source: WebSearchSource = document
      ? fetchedSource(candidate, document, idOf(candidate))
      : {
          id: idOf(candidate),
          title: candidate.title,
          url: candidate.url,
          retrieval: 'provider_excerpt',
          ...(candidate.retrievedAt ? { retrievedAt: candidate.retrievedAt } : {}),
          ...(candidate.publishedAt ? { publishedAt: candidate.publishedAt, publishedSource: 'search_engine' as const } : {}),
          engines: [...candidate.engines]
        };
    sources.set(idOf(candidate), both(truncated ? { ...source, truncated: true } : source));
  }

  for (const { candidate, document, of } of duplicates) {
    sources.set(idOf(candidate), both({ ...fetchedSource(candidate, document, idOf(candidate)), duplicateOf: idOf(of) }));
  }

  const unreadState = (candidate: RankedCandidate, retrievalState: 'failed' | 'snippet_only', failure?: string): WebSearchSource => ({
    ...toSource(candidate, 0),
    id: idOf(candidate),
    retrieval: retrievalState,
    ...(failure ? { failure } : {})
  });
  const unread = [
    ...failed.map(({ candidate, failure }) => ({ candidate, source: unreadState(candidate, 'failed', failure) })),
    ...notAttempted.map(({ candidate }) => ({ candidate, source: unreadState(candidate, 'snippet_only', 'not_attempted') })),
    ...rest.map((candidate) => ({ candidate, source: unreadState(candidate, 'snippet_only', candidate.fetchable ? undefined : 'unsupported_type') }))
  ];

  // With no page read and no passage, search snippets become the evidence (and are then not
  // repeated on the source; a source whose snippet evidence is left out keeps its snippet).
  const snippetEvidence = (passages?.passages ?? 0) === 0 && (retrieval?.pages.length ?? 0) === 0;
  const items: PackItem[] = [];
  let snippetRank = 0;
  for (const { candidate, source } of unread) {
    const { snippet, ...withoutSnippet } = source;
    if (snippetEvidence && snippet) {
      sources.set(idOf(candidate), { withEvidence: withoutSnippet, alone: source });
      items.push({
        evidence: { source: idOf(candidate), id: `${idOf(candidate)}.snippet`, kind: 'search_snippet', text: snippet, rank: (snippetRank += 1) },
        order: 0
      });
    } else {
      sources.set(idOf(candidate), both(source));
    }
  }

  for (const passage of passages?.selected ?? []) {
    const owner = passageSources[passage.sourceIndex];
    const id = idOf(owner.candidate);
    const heading = passage.headingPath.slice(-HEADING_LEVELS_SHOWN).join(' > ');
    const corroboratedBy = passage.corroboratedBy.map((index) => idOf(passageSources[index].candidate));
    items.push({
      evidence: {
        source: id,
        id: `${id}.${owner.document ? 'p' : 'e'}${passage.firstIndex}`,
        kind: owner.document ? 'page_passage' : 'provider_excerpt',
        ...(heading ? { heading } : {}),
        text: passage.text,
        rank: passage.rank,
        ...(corroboratedBy.length ? { corroboratedBy } : {})
      },
      order: passage.firstIndex
    });
  }

  // Step 4 order: passage sources without evidence, duplicates, failed reads, then the unread
  // candidates in rank order.
  const unreadByRank = [...notAttempted.map((n) => n.candidate), ...rest].sort((a, b) => (rankOf.get(a.key) ?? 0) - (rankOf.get(b.key) ?? 0));
  const extras = [
    ...passageSources.map((s) => s.candidate),
    ...duplicates.map((d) => d.candidate),
    ...failed.map((f) => f.candidate),
    ...unreadByRank
  ].map(idOf);

  const envelope: WebSearchResult = structuredClone(base);
  envelope.diagnostics.counts.pagesAttempted = retrieval?.attempted ?? 0;
  envelope.diagnostics.counts.pagesFetched = retrieval?.pages.length ?? 0;
  envelope.diagnostics.counts.passages = passages?.passages ?? 0;
  return packResult({ envelope, limit, maxResults, sources, items, extras });
}

function fetchedSource(candidate: RankedCandidate, document: RetrievedDocument, id: string): WebSearchSource {
  const metadata = document.metadata;
  const published = metadata?.publishedAt
    ? { publishedAt: metadata.publishedAt, publishedSource: 'page_metadata' as const }
    : candidate.publishedAt
      ? { publishedAt: candidate.publishedAt, publishedSource: 'search_engine' as const }
      : {};
  const modifiedAt = metadata?.modifiedAt && metadata.modifiedAt !== published.publishedAt ? { modifiedAt: metadata.modifiedAt } : {};
  return {
    id,
    title: candidate.title || cut(document.title ?? '', SOURCE_TITLE_CHARS),
    url: document.finalUrl,
    ...(document.finalUrl !== candidate.url ? { requestedUrl: candidate.url } : {}),
    retrieval: 'fetched',
    ...published,
    ...modifiedAt,
    fetchedAt: document.fetchedAt,
    engines: [...candidate.engines],
    ...(document.truncated ? { truncated: true } : {})
  };
}

/** Steps 1, 4 and 5 of the packing procedure (05) for discovery output. */
export function packDiscovery(
  base: WebSearchResult,
  ranked: readonly RankedCandidate[],
  maxResults: number,
  limit: number
): WebSearchResult {
  const result: WebSearchResult = structuredClone(base);
  shrinkEnvelope(result, limit);

  const sources = ranked.slice(0, maxResults).map((candidate, index) => toSource(candidate, index));
  for (const source of sources) {
    result.sources.push(source);
    if (measure(result) > limit) {
      result.sources.pop();
      break;
    }
  }

  // Like the passage rule of step 3: a caller with a tiny budget still gets one link. If not even the
  // first source fits, list it without its snippet, then with a shortened title.
  if (result.sources.length === 0 && sources.length > 0) {
    const { snippet: _snippet, ...bare } = sources[0];
    result.sources.push(bare);
    if (measure(result) > limit) {
      result.sources[0] = { ...bare, title: cut(bare.title, 80) };
    }
  }

  // Step 5: fill `estimated` (measured with the field holding `limit`), assert, drop the last source if needed.
  while (true) {
    fillEstimate(result, limit);
    if (measure(result) <= limit || result.sources.length === 0) {
      break;
    }

    result.sources.pop();
  }

  return result;
}

function toSource(candidate: RankedCandidate, index: number): WebSearchSource {
  const snippet = cut(candidate.snippet || candidate.excerpts?.[0] || '', SOURCE_SNIPPET_CHARS);
  return {
    id: `S${index + 1}`,
    title: candidate.title,
    url: candidate.url,
    retrieval: 'snippet_only',
    ...(candidate.fetchable ? {} : { failure: 'unsupported_type' }),
    ...(snippet ? { snippet } : {}),
    ...(candidate.publishedAt ? { publishedAt: candidate.publishedAt, publishedSource: 'search_engine' as const } : {}),
    engines: [...candidate.engines]
  };
}

/** Any failure → a typed tool error. Unknown errors never leak their message (it may hold URLs). */
export function toSearchToolError(error: unknown): SearchToolError {
  if (error instanceof SearchToolError) {
    return error;
  }

  if (error instanceof WebFetchError) {
    return new SearchToolError(error.type, error.message, false);
  }

  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new SearchToolError('ABORTED', 'The search was cancelled.', true);
  }

  return new SearchToolError('SEARCH_PROVIDER_ERROR', 'The search failed unexpectedly.', true, { kind: 'internal' });
}

export function unavailableError(state: string, reason?: string): SearchToolError {
  const message =
    reason === 'budget_exhausted'
      ? 'Search is not available: every search route is out of its allowance.'
      : `Search backend is not available (${reason ?? state}).`;
  return new SearchToolError('SEARCH_UNAVAILABLE', message, true, { state, ...(reason ? { reason } : {}) });
}

/** Maps a SearXNG failure that ended a search (05 — Errors and retries) and updates readiness. */
export function searxngFailureToToolError(error: SearchProviderError, readiness: Readiness): SearchToolError {
  switch (error.kind) {
    case 'unreachable':
      readiness.markUnavailable('unreachable');
      return unavailableError('unavailable', 'unreachable');
    case 'timeout':
      return new SearchToolError('SEARCH_PROVIDER_ERROR', 'Search backend did not answer in time.', true, { kind: 'timeout' });
    case 'json_disabled':
      readiness.markMisconfigured('json_disabled');
      return new SearchToolError('SEARCH_PROVIDER_ERROR', 'Search backend rejected the request: JSON output is not enabled.', false, {
        kind: 'json_disabled'
      });
    case 'rate_limited':
      return new SearchToolError(
        'SEARCH_PROVIDER_ERROR',
        'Search backend refused the request as rate limited; its limiter must be off.',
        false,
        { kind: 'rate_limited' }
      );
    case 'local_rate_limit': {
      const retryAfterSeconds = String(Math.max(1, Math.ceil((error.retryAfterMs ?? 1_000) / 1_000)));
      return new SearchToolError(
        'SEARCH_RATE_LIMITED',
        error.limit === 'engines'
          ? `Every search engine for this request is at its rate limit (quota or spacing); retry in ${retryAfterSeconds} s.`
          : `This server's hourly cap on free search-engine requests is reached; retry in ${retryAfterSeconds} s.`,
        true,
        { scope: 'engines', retryAfterSeconds }
      );
    }
    case 'not_usable':
      // Engine usage store unusable: quotas cannot be honoured, so SearXNG is not used (fail closed).
      return new SearchToolError(
        'SEARCH_UNAVAILABLE',
        'Search backend is not available: the engine usage store cannot be opened or written, so engine quotas cannot be honoured.',
        false,
        { state: 'unavailable', reason: 'engine_usage_store' }
      );
    case 'bad_request':
      return new SearchToolError('SEARCH_PROVIDER_ERROR', 'Search backend rejected the request as invalid.', false, { kind: 'bad_request' });
    case 'server_error':
      return new SearchToolError('SEARCH_PROVIDER_ERROR', 'Search backend failed with a server error.', true, { kind: 'server_error' });
    case 'privacy_refused':
      return new SearchToolError('PARSE_ERROR', OUTBOUND_REFUSAL_MESSAGE, false);
    default:
      return new SearchToolError('SEARCH_PROVIDER_ERROR', 'Search backend returned an unusable response.', false, { kind: error.kind });
  }
}

/** Runs `tasks` with at most `limit` in flight, preserving order. */
export async function settleWithLimit<T>(tasks: ReadonlyArray<() => Promise<T>>, limit: number): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      try {
        results[index] = { status: 'fulfilled', value: await tasks[index]() };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/** SearXNG route: one request per query, at most two in flight (05 — Provider search). */
export function createSearxngExecutor(provider: SearchProvider, readiness: Readiness): SearchExecutor {
  return async (plan, context) => {
    const requests: SearchRequest[] = plan.queries.map((query, queryIndex) => ({
      query: withSiteFilter(query, plan.includeDomains, plan.category),
      category: plan.category,
      ...(plan.language ? { language: plan.language } : {}),
      ...(plan.freshness ? { freshness: plan.freshness } : {}),
      queryIndex
    }));

    const settled = await settleWithLimit(
      requests.map((request) => () => provider.search(request, { signal: context.signal, deadline: context.deadline })),
      PROVIDER_REQUESTS_IN_FLIGHT
    );

    if (context.signal.aborted) {
      throw context.signal.reason ?? new Error('aborted');
    }

    const succeeded = settled.filter((s) => s.status === 'fulfilled');
    if (succeeded.length === 0) {
      const primary = (settled[0] as PromiseRejectedResult).reason;
      if (primary instanceof SearchProviderError) {
        throw searxngFailureToToolError(primary, readiness);
      }

      throw primary;
    }

    readiness.markReady();
    const notes: string[] = [];
    if (settled[0].status === 'rejected') notes.push(NOTES.primaryFailed());
    else if (settled.some((s) => s.status === 'rejected')) notes.push(NOTES.alternateFailed());

    const responses: SearchCandidate[][] = settled.map((s) => (s.status === 'fulfilled' ? [...s.value.candidates] : []));
    const cached = settled.every((s) => s.status === 'fulfilled' && s.value.diagnostics.cached === true);
    const unresponsive = new Map<string, EngineFailureReason>();
    const skipped = new Map<string, 'quota' | 'spacing'>();
    let timeRangeApplied = false;
    for (const s of settled) {
      if (s.status !== 'fulfilled') continue;
      timeRangeApplied ||= s.value.diagnostics.timeRangeApplied;
      for (const entry of s.value.diagnostics.enginesUnresponsive) {
        if (!unresponsive.has(entry.engine)) unresponsive.set(entry.engine, entry.reason);
      }
      for (const entry of s.value.diagnostics.enginesSkipped ?? []) {
        if (!skipped.has(entry.engine)) skipped.set(entry.engine, entry.reason);
      }
    }

    // Engine names come from SearXNG's /config (this server's own deployment); only plain names are echoed.
    const skippedNames = [...skipped]
      .filter(([engine]) => /^[a-z0-9][a-z0-9 ._-]{0,39}$/i.test(engine))
      .slice(0, 8)
      .map(([engine, reason]) => `${engine} (${reason})`);
    if (skippedNames.length > 0) notes.push(NOTES.enginesSkipped(skippedNames));

    return {
      responses,
      unresponsive: [...unresponsive].map(([engine, reason]) => ({ engine, reason })),
      timeRangeApplied,
      queriesSent: requests.map((r) => r.query),
      notes,
      ...(cached ? { cached } : {})
    };
  };
}

export function readinessAvailability(readiness: Readiness): Availability {
  return {
    async check({ forceProbe }) {
      const state: ReadinessState = forceProbe ? await readiness.ensureReady() : await readiness.refreshIfStale();
      return state.kind === 'ready'
        ? { available: true, state: 'ready' }
        : { available: false, state: state.kind, ...('reason' in state ? { reason: state.reason } : {}) };
    }
  };
}

/** Body of GET /health/search (02 — Observability). Never contains a URL, path or secret. */
export async function searchHealth(search: SearchServices, config: AppConfig): Promise<Record<string, unknown>> {
  if (!search.enabled || !search.readiness) {
    return { enabled: false, state: 'disabled', reason: search.disabledReason ?? null };
  }

  const state = await search.readiness.refreshIfStale();
  const current = search.readiness.current();
  let provider: Record<string, unknown> | undefined;
  if (state.kind === 'ready' && search.provider) {
    try {
      const info = await search.provider.describe(AbortSignal.timeout(2_000));
      provider = { name: search.provider.name, ...(info.version ? { version: info.version } : {}), engines: info.engines.length };
    } catch {
      provider = undefined;
    }
  }

  // Metered providers: local, network-free figures (labelled estimated / provider_reported).
  const providers: Record<string, unknown>[] = [];
  if (config.search?.enabled) {
    for (const name of METERED_PROVIDERS) {
      const entry = config.search.metered[name];
      if (search.meter && entry.enabled) {
        providers.push(search.meter.summary(name));
      } else if (entry.disabledReason) {
        providers.push({ provider: name, enabled: false, state: 'not_usable', reason: entry.disabledReason });
      }
    }
  }

  const searxngReady = state.kind === 'ready';
  const meteredUsable = search.meter ? search.meter.enabledProviders().some((name) => search.meter?.usable(name).usable) : false;

  return {
    enabled: true,
    state: searxngReady || meteredUsable ? 'ready' : state.kind,
    reason: searxngReady || meteredUsable ? null : 'reason' in state ? state.reason : null,
    searxng: {
      state: state.kind,
      ...('reason' in state ? { reason: state.reason } : {}),
      // Engine quotas: when not usable, SearXNG searches are refused (fail closed).
      ...(search.engineUsage ? { engineUsage: search.engineUsage.health().ok ? 'ok' : 'not_usable' } : {})
    },
    lastProbeAt: current.checkedAt !== undefined ? new Date(current.checkedAt).toISOString() : null,
    ...(provider ? { provider } : {}),
    ...(providers.length ? { providers } : {}),
    reranker: search.reranker?.status?.() ?? {
      configured: config.search?.enabled ? config.search.reranker : 'lexical',
      loaded: false,
      lastFallback: null
    },
    ...(search.tavilyReconciler ? { tavilyReconciliation: search.tavilyReconciler.status() } : {}),
    rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    caches: {
      ...(search.searxngCache ? { provider: { entries: search.searxngCache.size } } : {}),
      ...(search.caches
        ? {
            documents: pick(search.caches.documentStore.stats()),
            negative: pick(search.caches.negative.stats()),
            hosts: search.caches.hostMemory.stats()
          }
        : {})
    },
    ...(search.metrics ? search.metrics.snapshot() : {})
  };
}

function pick(stats: { entries: number; weight: number; hits: number; misses: number; coalesced: number }) {
  return { entries: stats.entries, weight: stats.weight, hits: stats.hits, misses: stats.misses, coalesced: stats.coalesced };
}

/** The search bundle built once per process (02 — orchestrator). */
export interface SearchServices {
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly readiness?: Readiness;
  readonly provider?: SearchProvider;
  readonly webSearch?: WebSearchService;
  readonly availability?: Availability;
  /** Present when at least one metered provider is enabled by configuration. */
  readonly meter?: Meter;
  /** Process-wide slots and rates, built once here (02 — Limits and deadlines). */
  readonly limits?: SearchLimits;
  /** SearXNG per-engine quotas and spacing (absent when a test disables it or injects a provider). */
  readonly engineUsage?: EngineUsageStore;
  /** The passage reranker chosen from `WEB_SEARCH_RERANKER`, built once here. */
  readonly reranker?: Reranker;
  /** Page caches (M6-T2) and counters (M6-T4), process-wide. */
  readonly caches?: SearchCaches;
  readonly metrics?: SearchMetrics;
  readonly searxngCache?: TtlCache<SearchProviderResponse>;
  /** Automatic Tavily billing reconciliation (present only when Tavily is enabled). */
  readonly tavilyReconciler?: TavilyReconciler;
  /** Stops timers and closes stores; called at shutdown. */
  close(): void;
}

export interface SearchServiceOverrides {
  readonly provider?: SearchProvider;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
  readonly candidatePolicy?: CandidatePolicy;
  /** Metered providers (tests): a temporary ledger, loopback base URLs and a fetch seam. */
  readonly ledger?: UsageLedger;
  readonly pricing?: PricingLoad;
  readonly meterBaseUrls?: Partial<Record<MeteredProviderName, string>>;
  readonly meterFetchFn?: typeof fetch;
  /** Tests: a limits bundle to observe, and mode profile overrides (e.g. 300 ms deadlines). */
  readonly limits?: SearchLimits;
  readonly modeProfile?: ModeProfileOverride;
  /** Test seam only: the document service used for page reading (e.g. with fixture fetch/lookup seams). */
  readonly documentService?: DocumentService;
  /** SearXNG pacing; defaults to the process-wide `SEARXNG_PACER`. `null` disables (tests only). */
  readonly searxngPacer?: Pacer | null;
  /** SearXNG identical-query cache; defaults to a fresh in-memory cache. `null` disables (tests only). */
  readonly searxngCache?: TtlCache<SearchProviderResponse> | null;
  /**
   * SearXNG per-engine quotas and spacing; defaults to the persistent store at the fixed path (under
   * the test runner: a private in-memory store). `null` disables (tests only).
   */
  readonly searxngEngineUsage?: EngineUsageStore | null;
  /** Test seam: the passage reranker (default: chosen from `WEB_SEARCH_RERANKER`). */
  readonly reranker?: Reranker;
  /** Search page caches; defaults to fresh in-memory caches. `null` disables (tests and evaluation). */
  readonly caches?: SearchCaches | null;
  /** robots.txt policy re-checked on document cache hits (test seam; production: the shared policy). */
  readonly documentRobots?: RobotsGate;
  /** Tavily auto-reconciliation: `null` disables; otherwise test seams (fetch, base URL, timers). */
  readonly tavilyReconciler?: TavilyReconcilerOverrides | null;
}

export function createSearchServices(config: AppConfig, logger: Logger, overrides: SearchServiceOverrides = {}): SearchServices {
  const search = config.search;
  if (!search?.enabled) {
    return { enabled: false, ...(search && 'reason' in search && search.reason ? { disabledReason: search.reason } : {}), close() {} };
  }

  const outboundSecrets = collectSecrets(config);
  let engineUsage: EngineUsageStore | undefined;
  if (!overrides.provider && overrides.searxngEngineUsage !== null) {
    engineUsage = overrides.searxngEngineUsage ?? defaultEngineUsageStore();
    const health = engineUsage.health();
    if (!health.ok) {
      logger.error('SearXNG searches are refused: engine usage store not usable', { detail: health.detail });
    }
  }

  const searxngCache =
    overrides.provider || overrides.searxngCache === null
      ? undefined
      : (overrides.searxngCache ?? new TtlCache<SearchProviderResponse>(SEARXNG_CACHE_TTL_MS, SEARXNG_CACHE_MAX_ENTRIES, overrides.now));
  const provider =
    overrides.provider ??
    createSearxngProvider({
      baseUrl: search.baseUrl,
      userAgent: `web-fetch-mcp/${config.serverVersion}`,
      fetchFn: overrides.fetchFn,
      now: overrides.now,
      outboundSecrets,
      ...(overrides.searxngPacer === null ? {} : { pacer: overrides.searxngPacer ?? SEARXNG_PACER }),
      ...(searxngCache ? { cache: searxngCache } : {}),
      ...(engineUsage ? { engineUsage } : {})
    });
  const readiness = createReadiness({ provider, logger, now: overrides.now });
  const limits = overrides.limits ?? createSearchLimits({ rateLimitWindowMs: config.rateLimitWindowMs, rateLimitMax: search.rateLimitMax });

  // Metered providers: built only when at least one is enabled by configuration. Only then is the
  // ledger opened (never created).
  const keys: Partial<Record<MeteredProviderName, string>> = {};
  for (const name of METERED_PROVIDERS) {
    const entry = search.metered[name];
    if (entry.enabled && entry.apiKey) keys[name] = entry.apiKey;
  }

  let meter: Meter | undefined;
  let tavilyReconciler: TavilyReconciler | undefined;
  const metered: Partial<Record<MeteredProviderName, SearchProvider>> = {};
  if (Object.keys(keys).length > 0) {
    const ledger = overrides.ledger ?? openLedger();
    const health = ledger.health();
    if (health.state !== 'healthy') {
      logger.warn('Metered search providers are disabled: usage ledger not usable', { state: health.state, detail: health.detail });
    }

    const pricing = overrides.pricing ?? loadPricing();
    if (!pricing.ok) {
      logger.error('Metered search providers are disabled: pricing file invalid', { detail: pricing.detail });
    }

    meter = createMeter({
      ledger,
      pricing,
      keys,
      allowances: {
        brave: search.metered.brave.allowance,
        exa: search.metered.exa.allowance,
        tavily: search.metered.tavily.allowance
      },
      dailyFraction: search.meteredDailyFraction,
      logger,
      ...(overrides.meterFetchFn ? { fetchFn: overrides.meterFetchFn } : {}),
      ...(overrides.meterBaseUrls ? { baseUrls: overrides.meterBaseUrls } : {}),
      ...(overrides.now ? { now: overrides.now } : {}),
      outboundSecrets
    });
    if (keys.brave) metered.brave = withMeteredSlot('brave', createBraveProvider({ meter, now: overrides.now }), limits.provider);
    if (keys.exa) metered.exa = withMeteredSlot('exa', createExaProvider({ meter, logger, now: overrides.now }), limits.provider);
    if (keys.tavily) metered.tavily = withMeteredSlot('tavily', createTavilyProvider({ meter, now: overrides.now }), limits.provider);

    // Tavily's PayGo confirmation expires after 24 h: re-confirm it automatically (owner-approved
    // 2026-12-20). Only for an enabled Tavily; each run also needs a healthy ledger and an attestation.
    // Under the test runner it starts only when a test asks for it, so no test can reach Tavily.
    if (keys.tavily && overrides.tavilyReconciler !== null) {
      const seams = overrides.tavilyReconciler ?? {};
      tavilyReconciler = createTavilyReconciler({
        ledger,
        apiKey: keys.tavily,
        logger,
        ...(overrides.now ? { now: overrides.now } : {}),
        ...(overrides.meterFetchFn ? { fetchFn: overrides.meterFetchFn } : {}),
        ...(overrides.meterBaseUrls?.tavily ? { baseUrl: overrides.meterBaseUrls.tavily } : {}),
        ...seams
      });
      if (!process.env.NODE_TEST_CONTEXT || overrides.tavilyReconciler) tavilyReconciler.start();
    }
  }

  // WEB_SEARCH_RERANKER=neural → the cross-encoder with lexical fallback; otherwise lexical, and the
  // optional packages are never imported. Nothing is loaded until the first rerank.
  const reranker = overrides.reranker ?? createConfiguredReranker(search, logger);
  const availability = routedAvailability(readiness, meter);
  const executor = createRoutedExecutor({
    generalOrder: search.generalProviders,
    generalRouting: search.generalRouting,
    specialisedEscalation: search.specialisedEscalation,
    searxng: createSearxngExecutor(withSearxngSlot(provider, limits.provider), readiness),
    readiness,
    meter,
    metered,
    candidatePolicy: overrides.candidatePolicy,
    now: overrides.now
  });
  const documentService = overrides.documentService ?? createDocumentService(config, logger);
  const caches =
    overrides.caches === null
      ? undefined
      : (overrides.caches ??
        createSearchCaches(documentService, {
          ...(overrides.now ? { now: overrides.now } : {}),
          ...(overrides.candidatePolicy ? { policy: overrides.candidatePolicy } : {}),
          // Re-checked on every cache hit, through the same robots.txt policy as the fetch path.
          ...(config.respectRobotsTxt === false
            ? {}
            : { robots: overrides.documentRobots ?? (overrides.documentService ? undefined : sharedRobotsPolicy(config.userAgent)) })
        }));
  const metrics = createSearchMetrics();
  const webSearch = createWebSearchService({
    config: search,
    executor,
    availability,
    logger,
    now: overrides.now,
    candidatePolicy: overrides.candidatePolicy,
    outboundSecrets,
    limits,
    ...(overrides.modeProfile ? { modeProfile: overrides.modeProfile } : {}),
    reranker,
    // Production: the guarded document service, private hosts refused. Only a test may replace it.
    documents: {
      service: documentService,
      requestTimeoutMs: config.requestTimeoutMs,
      maxFetchBytes: config.maxFetchBytes
    },
    ...(caches ? { caches } : {}),
    metrics
  });

  return {
    enabled: true,
    readiness,
    provider,
    webSearch,
    availability,
    limits,
    reranker,
    metrics,
    ...(caches ? { caches } : {}),
    ...(searxngCache ? { searxngCache } : {}),
    ...(meter ? { meter } : {}),
    ...(engineUsage ? { engineUsage } : {}),
    ...(tavilyReconciler ? { tavilyReconciler } : {}),
    close() {
      tavilyReconciler?.stop();
    }
  };
}

/**
 * Every provider search holds a process-wide provider slot (2 in flight across all searches and
 * routes). Only `search` is limited; the readiness probe and `describe` are not provider requests.
 * The wait is bounded by `onWaitTimeout`'s budget; an abort while waiting rethrows the abort.
 */
function withProviderSlot(
  provider: SearchProvider,
  slots: Semaphore,
  waitBudgetMs: (deadline: number) => number,
  onWaitTimeout: () => Error
): SearchProvider {
  return {
    name: provider.name,
    probe: (signal) => provider.probe(signal),
    describe: (signal) => provider.describe(signal),
    async search(request, options) {
      let release: () => void;
      try {
        release = await slots.acquire({ signal: options.signal, timeoutMs: Math.max(0, waitBudgetMs(options.deadline)) });
      } catch (error) {
        if (error instanceof LimitBusyError) throw onWaitTimeout();
        throw error;
      }

      try {
        return await provider.search(request, options);
      } finally {
        release();
      }
    }
  };
}

/** SearXNG waits until the deadline; running out maps to the existing provider timeout error. */
function withSearxngSlot(provider: SearchProvider, slots: Semaphore): SearchProvider {
  return withProviderSlot(
    provider,
    slots,
    (deadline) => deadline - Date.now(),
    () => new SearchProviderError('timeout', 'No provider slot became free before the deadline.')
  );
}

/**
 * A metered provider waits only while the deadline still covers its timeout plus the router's margin,
 * so a request is never dispatched (and billed) with too little time left. Timing out in the queue is
 * reported as not dispatched: nothing reached the provider and nothing was reserved.
 */
function withMeteredSlot(name: MeteredProviderName, provider: SearchProvider, slots: Semaphore): SearchProvider {
  return withProviderSlot(
    provider,
    slots,
    (deadline) => deadline - Date.now() - PROVIDER_TIMEOUT_MS[name] - DEADLINE_MARGIN_MS,
    () => new MeteredProviderError(name, 'timeout', 'provider_busy', false)
  );
}

/** Every configured secret value; used by the privacy guard so no key can leave in a query. */
export function collectSecrets(config: AppConfig): string[] {
  const values: Array<string | undefined> = [config.apiKey, config.hfToken];
  if (config.search?.enabled) {
    values.push(...config.search.outboundSecrets);
  }

  return values.filter((value): value is string => typeof value === 'string' && value.length >= 8);
}
