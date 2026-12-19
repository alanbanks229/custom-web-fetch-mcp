import { randomUUID } from 'node:crypto';

import type { AppConfig } from '../config.js';
import { WebFetchError, type WebFetchErrorType } from '../services/errors.js';
import { createDocumentService, type DocumentService, type RetrievedDocument } from '../services/document.js';
import { tokenizeMarkdownBlocks } from '../services/web-fetch.js';
import type { Logger } from '../utils/logger.js';
import { estimateTokens, resolveBudget, type SearchMode } from './budget.js';
import { createSelector, queryTerms, rankCandidates, type CandidatePolicy, type RankedCandidate, type Selector } from './candidates.js';
import type { EnabledSearchConfig } from './config.js';
import type { ProviderDiagnosticsOutput, WebSearchInput, WebSearchResult, WebSearchSource } from './contract.js';
import { cut } from './http.js';
import { NOTES } from './notes.js';
import { checkOutboundQuery, OUTBOUND_REFUSAL_MESSAGE } from './privacy.js';
import { normaliseDomains, planQueries, withSiteFilter } from './query.js';
import {
  createDeadline,
  createSearchLimits,
  LimitBusyError,
  PAGE_BODY_MAX_BYTES,
  PROCESS_RATE_KEY,
  PROVIDER_REQUESTS_IN_FLIGHT,
  resolveModeProfiles,
  SEARCH_SLOT_WAIT_MS,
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
  type SearchRequest
} from './types.js';

/**
 * Orchestrator (docs/web-search/02-architecture.md#orchestrator-srcsearchweb-searchts).
 * Until M3-T4 every mode runs the discovery path: ranked links and snippets, no pages read.
 */

const MAX_UNRESPONSIVE_LISTED = 8;
const SOURCE_SNIPPET_CHARS = 300;
const DEFAULT_MAX_RESULTS = 10;
const ENVELOPE_SHARE = 0.4;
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
}

export interface ProviderRun {
  readonly responses: SearchCandidate[][]; // per query index
  readonly unresponsive: { engine: string; reason: EngineFailureReason }[];
  readonly timeRangeApplied: boolean;
  readonly queriesSent: readonly string[];
  readonly notes: readonly string[];
  readonly provider?: ProviderDiagnosticsOutput;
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
    checkRate(limits, context.clientIp);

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

    const ignoredOptions: string[] = [];
    if (mode === 'discovery' && input.maxPages !== undefined) ignoredOptions.push('maxPages');
    if (planned.ignoredAlternates > 0) ignoredOptions.push('alternateQueries');

    const budget = resolveBudget(input, mode, deps.config.maxTokenBudget);
    // The deadline starts when the handler accepts the call, so readiness and queue wait count.
    // Deadlines are wall-clock (the injectable `now` is for reporting and ledger timestamps).
    const deadline = createDeadline(Math.min(profile.deadlineMs, deps.config.deadlineMs), context.signal);
    try {
      // 2. Readiness: an unavailable backend is reported without queueing.
      const availability = await deps.availability.check({ forceProbe: true });
      if (!availability.available) {
        throw unavailableError(availability.state, availability.reason);
      }

      // 3. A search slot, waiting at most 3 s (and never past the deadline).
      const release = await acquireSearchSlot(limits.searches, context.signal, Math.min(SEARCH_SLOT_WAIT_MS, deadline.remaining()));
      try {
        return await runSearch(deps, now, {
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
      } finally {
        release();
      }
    } finally {
      deadline.dispose();
    }
  };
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

  const plan: SearchPlan = {
    queries: planned.queries,
    category: input.category,
    language: input.language,
    freshness: input.freshness,
    includeDomains,
    excludeDomains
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

  const { ranked, counts } = rankCandidates(run.responses, {
    includeDomains,
    excludeDomains,
    policy: deps.candidatePolicy
  });
  // Stage timings, kept for later logging (M3-T4).
  const trace = { providerMs: Date.now() - providerStarted, fetchMs: 0, convertMs: 0, retrievalMs: 0 };

  // Balanced and deep: read pages (05 — Page selection, Page retrieval).
  let reading: Reading | undefined;
  if (mode !== 'discovery') {
    const pagesWanted = input.maxPages ?? call.profile.pages;
    const selector = createSelector(ranked, {
      diversity: includeDomains.length === 0,
      queryTerms: queryTerms(planned.queries[0]),
      ...(mode === 'balanced' ? { excerptAware: { freshness: Boolean(input.freshness) } } : {})
    });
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
        document: deps.documents.service
      });
      trace.fetchMs = retrieval.trace.fetchMs;
      trace.convertMs = retrieval.trace.convertMs;
      trace.retrievalMs = retrieval.trace.elapsedMs;
    }

    // The client has gone: no result is sent.
    if (context.signal.aborted) {
      throw new SearchToolError('ABORTED', 'The search was cancelled.', true);
    }

    reading = { selector, retrieval, target: Math.min(pagesWanted, selector.eligible) };
  }

  const notes = [...budget.notes, ...run.notes];
  if (input.freshness && !run.timeRangeApplied) notes.push(NOTES.freshnessNotFiltered());
  if (ranked.length === 0) {
    notes.push(run.unresponsive.length > 0 ? NOTES.noResultsEnginesFailed(run.unresponsive.length) : NOTES.noResultsGenuine());
  } else if (ranked.length < 3) {
    notes.push(NOTES.fewResults());
  }
  const pagesRead = reading?.retrieval?.pages.length ?? 0;
  if (reading && ranked.length > 0) {
    if (pagesRead > 0) notes.push(NOTES.passageRankingUnavailable());
    else if (reading.target > 0) notes.push(NOTES.noPageRead());
    if (reading.retrieval?.stoppedBy === 'window') notes.push(NOTES.retrievalCutShort());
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
      ...(input.language ? { language: input.language } : {}),
      ...(input.freshness ? { freshness: { requested: input.freshness, providerFilter: run.timeRangeApplied } } : {}),
      ...(includeDomains.length ? { includeDomains } : {}),
      ...(excludeDomains.length ? { excludeDomains } : {}),
      ...(ignoredOptions.length ? { ignoredOptions } : {})
    },
    sources: [],
    evidence: [],
    diagnostics: {
      ranking: 'none',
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
  const result = reading
    ? packReading(base, ranked, reading, maxResults, budget.limit)
    : packDiscovery(base, ranked, maxResults, budget.limit);

  deps.logger.info('Search completed', {
    requestId: toolCallId,
    mode,
    status: result.status,
    queryChars: input.query.length,
    ...(deps.config.logQueries ? { query: input.query } : {}),
    cache: 'miss',
    provider: run.provider?.used ?? 'searxng',
    counts: { received: counts.received, candidates: ranked.length, merged: counts.merged, sources: result.sources.length },
    ms: {
      total: result.diagnostics.elapsedMs,
      provider: trace.providerMs,
      ...(reading ? { fetch: trace.fetchMs, convert: trace.convertMs, retrieval: trace.retrievalMs } : {})
    },
    ...(reading?.retrieval
      ? { pages: { attempted: reading.retrieval.attempted, read: pagesRead, stoppedBy: reading.retrieval.stoppedBy } }
      : {}),
    budget: { limit: result.budget.limit, estimated: result.budget.estimated },
    enginesUnresponsive: result.diagnostics.engines.unresponsive
  });

  return result;
}

interface Reading {
  readonly selector: Selector;
  /** Absent when no document service is configured (unit tests) or there were no candidates. */
  readonly retrieval?: RetrievalResult;
  /** min(maxPages, fetchable candidates): the number of pages a complete read means. */
  readonly target: number;
}

type Evidence = WebSearchResult['evidence'][number];

interface PackEntry {
  readonly order: number;
  readonly source: WebSearchSource; // `id` is a temporary id until renumbering
  readonly evidence?: Evidence;
  /** Listed instead of `source` when its snippet evidence was left out: the source keeps its snippet. */
  readonly fallback?: WebSearchSource;
}

/** Share of the budget given to interim evidence (page openings), split equally between sources. */
const INTERIM_EVIDENCE_SHARE = 0.85;

/**
 * Balanced and deep output until passage ranking exists (M4): read pages give their opening blocks
 * as interim evidence; with no page read, search snippets are the evidence (04 — Partial success).
 * Packing follows 05 — Token budget and packing, steps 1–5.
 */
export function packReading(
  base: WebSearchResult,
  ranked: readonly RankedCandidate[],
  reading: Reading,
  maxResults: number,
  limit: number
): WebSearchResult {
  const rankOf = new Map(ranked.map((candidate, index) => [candidate.key, index]));
  const byRank = <T extends { candidate: RankedCandidate }>(items: readonly T[]) =>
    [...items].sort((a, b) => (rankOf.get(a.candidate.key) ?? 0) - (rankOf.get(b.candidate.key) ?? 0));

  const retrieval = reading.retrieval;
  const read = byRank(retrieval?.pages ?? []);
  const duplicates = byRank(retrieval?.duplicates ?? []);
  const excerptOnly = reading.selector.excerptOnly.map((candidate) => ({ candidate }));
  const allFailures = [...(retrieval?.failures ?? []), ...reading.selector.cachedFailures];
  const failed = byRank(allFailures.filter((f) => f.failure !== 'not_attempted'));
  const notAttempted = byRank(allFailures.filter((f) => f.failure === 'not_attempted'));
  const listed = new Set([...read, ...duplicates, ...excerptOnly, ...failed, ...notAttempted].map((item) => item.candidate.key));
  const rest = ranked.filter((candidate) => !listed.has(candidate.key));

  // Temporary ids in final order: read pages, duplicates, provider excerpts, failures, never started, the rest.
  const tempId = new Map<string, string>();
  const ordered = [...read, ...duplicates, ...excerptOnly, ...failed, ...notAttempted].map((item) => item.candidate);
  [...ordered, ...rest].forEach((candidate, index) => tempId.set(candidate.key, `S${index + 1}`));
  const idOf = (candidate: RankedCandidate) => tempId.get(candidate.key) as string;

  const entries: PackEntry[] = [];
  const evidenceSources = read.length + excerptOnly.length;
  const shareTokens = evidenceSources > 0 ? Math.floor((INTERIM_EVIDENCE_SHARE * limit) / evidenceSources) : 0;
  let rank = 0;

  for (const { candidate, document } of read) {
    const opening = openingText(document.markdown, shareTokens);
    entries.push({
      order: entries.length,
      source: fetchedSource(candidate, document, idOf(candidate)),
      ...(opening.text
        ? {
            evidence: {
              source: idOf(candidate),
              id: `${idOf(candidate)}.p0`,
              kind: 'page_passage' as const,
              text: opening.text,
              rank: (rank += 1),
              ...(opening.truncated ? { truncated: true } : {})
            }
          }
        : {})
    });
  }

  for (const { candidate, document, of } of duplicates) {
    entries.push({ order: entries.length, source: { ...fetchedSource(candidate, document, idOf(candidate)), duplicateOf: idOf(of) } });
  }

  for (const { candidate } of excerptOnly) {
    const opening = openingText((candidate.excerpts ?? []).join('\n\n'), shareTokens);
    entries.push({
      order: entries.length,
      source: {
        id: idOf(candidate),
        title: candidate.title,
        url: candidate.url,
        retrieval: 'provider_excerpt',
        ...(candidate.retrievedAt ? { retrievedAt: candidate.retrievedAt } : {}),
        ...(candidate.publishedAt ? { publishedAt: candidate.publishedAt, publishedSource: 'search_engine' as const } : {}),
        engines: [...candidate.engines]
      },
      ...(opening.text
        ? {
            evidence: {
              source: idOf(candidate),
              id: `${idOf(candidate)}.e0`,
              kind: 'provider_excerpt' as const,
              text: opening.text,
              rank: (rank += 1),
              ...(opening.truncated ? { truncated: true } : {})
            }
          }
        : {})
    });
  }

  // With no page read, search snippets become the evidence (and are then not repeated on the source).
  const snippetEvidence = read.length === 0;
  const unread = [
    ...failed.map(({ candidate, failure }) => ({ candidate, retrieval: 'failed' as const, failure })),
    ...notAttempted.map(({ candidate }) => ({ candidate, retrieval: 'snippet_only' as const, failure: 'not_attempted' })),
    ...rest.map((candidate) => ({
      candidate,
      retrieval: 'snippet_only' as const,
      failure: candidate.fetchable ? undefined : 'unsupported_type'
    }))
  ];
  for (const { candidate, retrieval: state, failure } of unread) {
    const source = toSource(candidate, 0);
    const { snippet, ...withoutSnippet } = source;
    const asEvidence = snippetEvidence && Boolean(snippet);
    entries.push({
      order: entries.length,
      source: {
        ...(asEvidence ? withoutSnippet : source),
        id: idOf(candidate),
        retrieval: state,
        ...(failure ? { failure } : {})
      },
      ...(asEvidence && snippet
        ? {
            fallback: { ...source, id: idOf(candidate), retrieval: state, ...(failure ? { failure } : {}) },
            evidence: {
              source: idOf(candidate),
              id: `${idOf(candidate)}.snippet`,
              kind: 'search_snippet' as const,
              text: snippet,
              rank: (rank += 1)
            }
          }
        : {})
    });
  }

  const result: WebSearchResult = structuredClone(base);
  result.diagnostics.counts.pagesAttempted = retrieval?.attempted ?? 0;
  result.diagnostics.counts.pagesFetched = read.length;
  result.diagnostics.counts.passages = entries.filter((e) => e.evidence && e.evidence.kind !== 'search_snippet').length;
  result.budget.estimated = limit; // measured with the field's own digits from the start (step 5)
  shrinkEnvelope(result, limit); // step 1

  // Steps 2–3: evidence in rank order; each brings its source. A passage is never cut, except the first.
  const added: PackEntry[] = [];
  const addSource = (entry: PackEntry) => {
    result.sources.push(entry.source);
    added.push(entry);
  };
  const removeLast = () => {
    const entry = added.pop() as PackEntry;
    result.sources.splice(result.sources.indexOf(entry.source), 1);
  };
  let omitted = 0;
  for (const entry of entries.filter((e) => e.evidence).sort((a, b) => (a.evidence as Evidence).rank - (b.evidence as Evidence).rank)) {
    const evidence = entry.evidence as Evidence;
    addSource(entry);
    result.evidence.push(evidence);
    if (measure(result) <= limit) continue;

    result.evidence.pop();
    if (result.evidence.length === 0) {
      const shortened = shortenToFit(result, evidence, limit);
      if (shortened) {
        result.evidence.push(shortened);
        continue;
      }
    }
    removeLast();
    omitted += 1;
  }

  // Step 4: sources without evidence, in order, until the budget or maxResults is reached.
  for (const entry of entries) {
    if (added.includes(entry)) continue;
    if (result.sources.length >= maxResults) break;
    const listedSource = entry.fallback ?? entry.source;
    result.sources.push(listedSource);
    added.push({ ...entry, source: listedSource });
    if (measure(result) > limit) {
      removeLast();
      break;
    }
  }

  // As in discovery: a caller with a tiny budget still gets one link (without its snippet, then with a shorter title).
  if (result.sources.length === 0 && entries.length > 0) {
    const { snippet: _snippet, ...bare } = entries[0].source;
    result.sources.push(bare);
    if (measure(result) > limit) result.sources[0] = { ...bare, title: cut(bare.title, 80) };
  }

  renumber(result);
  result.budget.omittedPassages = omitted;

  // Step 5: exact estimate; drop the last-added item while over.
  while (true) {
    result.diagnostics.counts.sourcesWithEvidence = new Set(result.evidence.map((e) => e.source)).size;
    result.budget.estimated = limit;
    result.budget.estimated = measure(result);
    if (measure(result) <= limit || result.sources.length === 0) break;
    if (result.evidence.length > 0) {
      result.evidence.pop();
      result.budget.omittedPassages += 1;
    } else {
      result.sources.pop();
    }
    renumber(result);
  }

  return result;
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

/** The opening blocks of `markdown` that fit in `shareTokens`; the first block is cut only if it alone is too long. */
export function openingText(markdown: string, shareTokens: number): { text: string; truncated: boolean } {
  const fits = (text: string) => estimateTokens(JSON.stringify(text)) <= shareTokens;
  const blocks = tokenizeMarkdownBlocks(markdown)
    .map((block) => block.trim())
    .filter(Boolean);
  let text = '';
  for (const block of blocks) {
    const next = text ? `${text}\n\n${block}` : block;
    if (!fits(next)) break;
    text = next;
  }
  if (text || blocks.length === 0) return { text, truncated: false };

  const cutText = cutToFit(blocks[0], fits);
  return { text: cutText, truncated: cutText.length > 0 };
}

/** Longest prefix of `text` that fits: at a line boundary if possible, else at a character boundary. */
function cutToFit(text: string, fits: (text: string) => boolean): string {
  const lines = text.split('\n');
  let kept = '';
  for (const line of lines) {
    const next = kept ? `${kept}\n${line}` : line;
    if (!fits(next)) break;
    kept = next;
  }
  if (kept) return kept;

  const chars = [...lines[0]];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(chars.slice(0, mid).join(''))) low = mid;
    else high = mid - 1;
  }
  return chars.slice(0, low).join('');
}

/** Step 3's exception: the first passage is shortened to fit. Undefined if nothing useful fits. */
function shortenToFit(result: WebSearchResult, evidence: Evidence, limit: number): Evidence | undefined {
  const fits = (text: string) => {
    result.evidence.push({ ...evidence, text, truncated: true });
    const ok = measure(result) <= limit;
    result.evidence.pop();
    return ok;
  };
  const text = cutToFit(evidence.text, fits);
  return text ? { ...evidence, text, truncated: true } : undefined;
}

/** Sources in list order become S1, S2, …; evidence follows its source (grouped by source). */
function renumber(result: WebSearchResult): void {
  const mapping = new Map<string, string>();
  result.sources.forEach((source, index) => mapping.set(source.id, `S${index + 1}`));
  result.sources = result.sources.map((source) => {
    const { duplicateOf, ...rest } = source;
    const target = duplicateOf ? mapping.get(duplicateOf) : undefined;
    return { ...rest, id: mapping.get(source.id) as string, ...(target ? { duplicateOf: target } : {}) };
  });
  result.evidence = result.evidence
    .map((evidence) => {
      const id = mapping.get(evidence.source) as string;
      return { ...evidence, source: id, id: `${id}${evidence.id.slice(evidence.id.indexOf('.'))}` };
    })
    .sort((a, b) => Number(a.source.slice(1)) - Number(b.source.slice(1)) || a.rank - b.rank);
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
    result.budget.estimated = limit;
    const estimated = measure(result);
    result.budget.estimated = estimated;
    if (measure(result) <= limit || result.sources.length === 0) {
      break;
    }

    result.sources.pop();
  }

  return result;
}

function measure(result: WebSearchResult): number {
  return estimateTokens(JSON.stringify(result));
}

function shrinkEnvelope(result: WebSearchResult, limit: number): void {
  const fits = () => measure(result) <= ENVELOPE_SHARE * limit;
  if (fits()) {
    return;
  }

  const steps: Array<() => void> = [
    () => delete result.applied.excludeDomains,
    () => delete result.applied.includeDomains,
    () => delete result.applied.queries,
    () => {
      result.diagnostics.engines.unresponsive = result.diagnostics.engines.unresponsive.slice(0, 3);
    },
    () => {
      result.diagnostics.notes = result.diagnostics.notes.slice(0, 3);
    },
    () => {
      if (result.query.length > 120) result.query = `${result.query.slice(0, 120)}…`;
    },
    // Beyond the plan's list, so that the envelope stays small for any valid input:
    () => {
      result.diagnostics.engines.unresponsive = result.diagnostics.engines.unresponsive.slice(0, 1);
    },
    () => {
      result.diagnostics.notes = result.diagnostics.notes.slice(0, 2);
    },
    () => {
      if (result.query.length > 61) result.query = `${result.query.slice(0, 60)}…`;
    }
  ];

  for (const step of steps) {
    step();
    if (fits()) break;
  }

  result.diagnostics.notes.push(NOTES.envelopeShortened());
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
    const unresponsive = new Map<string, EngineFailureReason>();
    let timeRangeApplied = false;
    for (const s of settled) {
      if (s.status !== 'fulfilled') continue;
      timeRangeApplied ||= s.value.diagnostics.timeRangeApplied;
      for (const entry of s.value.diagnostics.enginesUnresponsive) {
        if (!unresponsive.has(entry.engine)) unresponsive.set(entry.engine, entry.reason);
      }
    }

    return {
      responses,
      unresponsive: [...unresponsive].map(([engine, reason]) => ({ engine, reason })),
      timeRangeApplied,
      queriesSent: requests.map((r) => r.query),
      notes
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
    searxng: { state: state.kind, ...('reason' in state ? { reason: state.reason } : {}) },
    lastProbeAt: current.checkedAt !== undefined ? new Date(current.checkedAt).toISOString() : null,
    ...(provider ? { provider } : {}),
    ...(providers.length ? { providers } : {}),
    reranker: { configured: config.search?.enabled ? config.search.reranker : 'lexical' },
    rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024))
  };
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
}

export function createSearchServices(config: AppConfig, logger: Logger, overrides: SearchServiceOverrides = {}): SearchServices {
  const search = config.search;
  if (!search?.enabled) {
    return { enabled: false, ...(search && 'reason' in search && search.reason ? { disabledReason: search.reason } : {}) };
  }

  const outboundSecrets = collectSecrets(config);
  const provider =
    overrides.provider ??
    createSearxngProvider({
      baseUrl: search.baseUrl,
      userAgent: `web-fetch-mcp/${config.serverVersion}`,
      fetchFn: overrides.fetchFn,
      now: overrides.now,
      outboundSecrets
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
  }

  const availability = routedAvailability(readiness, meter);
  const executor = createRoutedExecutor({
    generalOrder: search.generalProviders,
    searxng: createSearxngExecutor(withSearxngSlot(provider, limits.provider), readiness),
    readiness,
    meter,
    metered,
    candidatePolicy: overrides.candidatePolicy,
    now: overrides.now
  });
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
    // Production: the guarded document service, private hosts refused. Only a test may replace it.
    documents: {
      service: overrides.documentService ?? createDocumentService(config, logger),
      requestTimeoutMs: config.requestTimeoutMs,
      maxFetchBytes: config.maxFetchBytes
    }
  });

  return { enabled: true, readiness, provider, webSearch, availability, limits, ...(meter ? { meter } : {}) };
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
