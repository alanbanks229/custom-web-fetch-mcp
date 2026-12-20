import { rankCandidates, type CandidatePolicy } from './candidates.js';
import type { GeneralProviderName, MeteredProviderName } from './config.js';
import type { ProviderDiagnosticsOutput } from './contract.js';
import { assessEvidenceQuality, type ProviderKind } from './evidence-quality.js';
import { classifyIntent, type IntentResult } from './intent.js';
import { MeteredProviderError, PROVIDER_TIMEOUT_MS, type Meter } from './meter.js';
import { NOTES } from './notes.js';
import type { Readiness } from './readiness.js';
import type { SearchCandidate, SearchCategory, SearchProvider } from './types.js';
import { SearchToolError, unavailableError, type Availability, type ProviderRun, type SearchExecutor } from './web-search.js';

/**
 * Deterministic, sequential provider routing (docs/web-search/10-metered-providers.md#routing, with
 * the M6 routing amendment, owner-approved 2026-12-20).
 *
 * - Category chains: it/science → SearXNG, then (escalation) one metered request when SearXNG's
 *   evidence looks weak or SearXNG is unusable; news → Brave, Tavily, Exa, SearXNG; general → the
 *   query intent's order (`auto`), or WEB_SEARCH_GENERAL_PROVIDERS as given (`explicit`).
 * - Never fan out: stop at the first provider whose own results are sufficient by the
 *   evidence-quality heuristic (relevance, authority, coverage, diversity), not by count alone.
 * - No indiscriminate fusion: the sufficient provider's results lead; results of earlier, insufficient
 *   providers follow as a down-weighted tail, and only for URLs the leading provider did not return.
 * - At most MAX_METERED_ATTEMPTS_PER_CALL dispatched metered requests per tool call; skipping a
 *   provider that is blocked, unverified, disabled or out of budget costs nothing. An it/science
 *   escalation dispatches at most one.
 * - A metered provider is tried only if the remaining deadline covers its timeout plus 0.5 s.
 * - Alternates are never sent as separate metered requests.
 */

export const MAX_METERED_ATTEMPTS_PER_CALL = 2;
/** it/science escalation: metered requests at most (SearXNG weak or unusable). */
export const MAX_ESCALATION_ATTEMPTS = 1;
export const MIN_SUFFICIENT = 3;
export const MIN_SUFFICIENT_WITH_INCLUDE = 1;
export const DEADLINE_MARGIN_MS = 500;
/** RRF weight of the tail (results of providers that were not sufficient on their own). */
export const TAIL_WEIGHT = 0.5;

/** `general` orders under `auto` routing. Exa first: measured source recall 86% vs SearXNG 30% (G4-H). */
export const AUTO_GENERAL_ORDER: readonly GeneralProviderName[] = ['exa', 'brave', 'tavily', 'searxng'];
/** Time-sensitive queries: Brave and Tavily filter by date natively and index news. */
export const AUTO_FRESH_ORDER: readonly GeneralProviderName[] = ['brave', 'tavily', 'exa', 'searxng'];

export function chainFor(
  category: SearchCategory,
  generalOrder: readonly GeneralProviderName[],
  routing: { readonly mode: 'auto' | 'explicit'; readonly intent?: IntentResult } = { mode: 'explicit' }
): GeneralProviderName[] {
  switch (category) {
    case 'it':
    case 'science':
      return ['searxng', 'exa', 'brave', 'tavily'];
    case 'news':
      return ['brave', 'tavily', 'exa', 'searxng'];
    default:
      if (routing.mode === 'explicit') return [...generalOrder];
      return [...(routing.intent?.intent === 'fresh' ? AUTO_FRESH_ORDER : AUTO_GENERAL_ORDER)];
  }
}

export interface RouterDeps {
  readonly generalOrder: readonly GeneralProviderName[];
  /** Default `explicit` (the order is used as given). */
  readonly generalRouting?: 'auto' | 'explicit';
  /** it/science: one metered request when SearXNG's results look weak. Default false. */
  readonly specialisedEscalation?: boolean;
  readonly searxng: SearchExecutor;
  readonly readiness: Readiness;
  readonly meter?: Meter;
  readonly metered: Partial<Record<MeteredProviderName, SearchProvider>>;
  readonly candidatePolicy?: CandidatePolicy;
  readonly now?: () => number;
}

export interface ProviderResult {
  readonly name: GeneralProviderName;
  readonly responses: SearchCandidate[][];
  readonly sufficient: boolean;
}

export function createRoutedExecutor(deps: RouterDeps): SearchExecutor {
  return async (plan, context) => {
    const intent = plan.intent ?? classifyIntent({ query: plan.queries[0], category: plan.category, freshness: plan.freshness, includeDomains: plan.includeDomains });
    const chain = chainFor(plan.category, deps.generalOrder, { mode: deps.generalRouting ?? 'explicit', intent });
    const fallbacks: { provider: string; reason: string }[] = [];
    const results: ProviderResult[] = [];
    const notes: string[] = [];
    let unresponsive: ProviderRun['unresponsive'] = [];
    let timeRangeApplied = false;
    let queriesSent: readonly string[] = [];
    let used: string | undefined;
    let usage: ProviderDiagnosticsOutput['usage'];
    let requestId: string | undefined;
    let attempts = 0;
    let lastFailure: unknown;
    let searxngSucceeded = false;
    let searxngWeak = false;
    let escalated = false;
    let cached = false;
    const specialised = plan.category === 'it' || plan.category === 'science';
    const escalation = specialised && (deps.specialisedEscalation ?? false);

    const judge = (responses: readonly (readonly SearchCandidate[])[], kind: ProviderKind) =>
      assessEvidenceQuality({
        candidates: rankCandidates(responses, {
          includeDomains: plan.includeDomains,
          excludeDomains: plan.excludeDomains,
          policy: deps.candidatePolicy
        }).ranked,
        query: plan.queries[0],
        kind,
        intent,
        includeDomains: plan.includeDomains
      });

    for (const name of chain) {
      if (context.signal.aborted) break;

      if (name === 'searxng') {
        if (deps.readiness.current().kind !== 'ready') {
          fallbacks.push({ provider: 'searxng', reason: deps.readiness.current().kind });
          continue;
        }

        let run: ProviderRun;
        try {
          run = await deps.searxng(plan, context);
        } catch (error) {
          if (context.signal.aborted) throw error;
          lastFailure = error;
          fallbacks.push({ provider: 'searxng', reason: error instanceof SearchToolError ? String(error.info.reason ?? error.info.kind ?? error.type) : 'error' });
          continue;
        }

        const responses = run.responses.map((list) => [...list]);
        unresponsive = run.unresponsive;
        timeRangeApplied = run.timeRangeApplied;
        queriesSent = run.queriesSent;
        cached = run.cached ?? false;
        notes.push(...run.notes);
        used = 'searxng';
        searxngSucceeded = true;
        const quality = judge(responses, 'keyword');
        results.push({ name, responses, sufficient: quality.sufficient });
        if (quality.sufficient) break;

        if (specialised) {
          // Without escalation SearXNG's answer is final in it/science while it is usable, even if thin.
          if (!escalation) break;
          searxngWeak = true;
        }
        fallbacks.push({ provider: 'searxng', reason: 'insufficient' });
        continue;
      }

      // Metered provider.
      if (specialised && searxngSucceeded && !searxngWeak) break;
      const provider = deps.metered[name];
      if (!provider || !deps.meter) {
        continue; // not configured: silently absent
      }

      const state = deps.meter.usable(name);
      if (!state.usable) {
        fallbacks.push({ provider: name, reason: state.reason });
        continue;
      }

      const cap = specialised ? MAX_ESCALATION_ATTEMPTS : MAX_METERED_ATTEMPTS_PER_CALL;
      if (attempts >= cap) {
        fallbacks.push({ provider: name, reason: 'attempt_cap' });
        continue;
      }

      if (context.deadline - Date.now() < PROVIDER_TIMEOUT_MS[name] + DEADLINE_MARGIN_MS) {
        fallbacks.push({ provider: name, reason: 'deadline' });
        continue;
      }

      attempts += 1;
      let candidates: SearchCandidate[];
      try {
        const response = await provider.search(
          {
            query: plan.queries[0],
            category: plan.category,
            ...(plan.language ? { language: plan.language } : {}),
            ...(plan.freshness ? { freshness: plan.freshness } : {}),
            queryIndex: 0,
            includeDomains: plan.includeDomains,
            excludeDomains: plan.excludeDomains
          },
          { signal: context.signal, deadline: context.deadline, toolCallId: context.toolCallId, clientKey: context.clientKey }
        );
        candidates = [...response.candidates];
        timeRangeApplied ||= response.diagnostics.timeRangeApplied;
        if (!used || used === 'searxng') queriesSent = [plan.queries[0]];
        used = name;
        escalated ||= searxngWeak;
        usage = response.usage
          ? { unit: response.usage.unit, amount: response.usage.charged, remaining: response.usage.remaining, basis: 'estimated' }
          : undefined;
        requestId = response.diagnostics.requestId;
        if (plan.queries.length > 1 && !notes.includes(NOTES.alternatesNotSentToMetered())) {
          notes.push(NOTES.alternatesNotSentToMetered());
        }
      } catch (error) {
        if (context.signal.aborted) throw error;
        lastFailure = error;
        if (error instanceof MeteredProviderError) {
          if (!error.dispatched) attempts -= 1;
          fallbacks.push({ provider: name, reason: error.kind === 'not_usable' && error.reason ? error.reason : error.kind });
        } else {
          fallbacks.push({ provider: name, reason: 'invalid_response' });
        }
        continue;
      }

      const responses: SearchCandidate[][] = plan.queries.map((_, index) => (index === 0 ? candidates : []));
      const quality = judge(responses, 'semantic');
      results.push({ name, responses, sufficient: quality.sufficient });
      if (quality.sufficient) break;
      // An escalation is one request: its result is used whatever its quality.
      if (specialised) break;
      fallbacks.push({ provider: name, reason: 'insufficient' });
    }

    if (!used) {
      if (context.signal.aborted) throw context.signal.reason ?? new Error('aborted');
      throw failureFor(fallbacks, lastFailure, deps.readiness);
    }

    if (searxngWeak && !escalated) notes.push(NOTES.weakResultsNotEscalated());

    // Drop the trailing "insufficient" mark of the provider whose results lead.
    const lead = results.find((entry) => entry.sufficient);
    if (lead) used = lead.name;
    const reported = fallbacks.filter((f) => !(f.provider === used && f.reason === 'insufficient'));
    if (reported.some((f) => f.reason !== 'disabled' && f.provider !== 'searxng') || (used !== 'searxng' && reported.length > 0)) {
      if (!notes.includes(NOTES.meteredFallback())) notes.push(NOTES.meteredFallback());
    }

    const meteredInvolved = used !== 'searxng' || reported.some((f) => f.provider !== 'searxng');
    const provider: ProviderDiagnosticsOutput | undefined = meteredInvolved
      ? {
          used,
          fallbacks: reported.filter((f) => f.reason !== 'disabled').slice(0, 6),
          ...(requestId && used !== 'searxng' ? { requestId } : {}),
          ...(usage && used !== 'searxng' ? { usage } : {})
        }
      : undefined;

    return {
      responses: combine(results, lead, plan.queries.length, deps.candidatePolicy),
      unresponsive,
      timeRangeApplied,
      queriesSent: queriesSent.length ? queriesSent : [plan.queries[0]],
      notes,
      ...(provider ? { provider } : {}),
      ...(cached ? { cached } : {}),
      routing: { intent: intent.intent, narrow: intent.narrow, meteredDispatched: attempts, escalated }
    };
  };
}

/**
 * The leading provider's results as they are; every other provider's results only for URLs the lead
 * did not return, with their RRF contribution scaled by TAIL_WEIGHT. With no lead (nothing was
 * sufficient on its own), all results are fused with equal weight, as before.
 */
export function combine(
  results: readonly ProviderResult[],
  lead: ProviderResult | undefined,
  queries: number,
  policy?: CandidatePolicy
): SearchCandidate[][] {
  const out: SearchCandidate[][] = Array.from({ length: queries }, () => []);
  if (!lead) {
    for (const entry of results) entry.responses.forEach((list, index) => out[index].push(...list));
    return out;
  }

  lead.responses.forEach((list, index) => out[index].push(...list));
  const leadKeys = new Set(rankCandidates(lead.responses, { includeDomains: [], excludeDomains: [], policy }).ranked.map((c) => c.key));
  for (const entry of results) {
    if (entry === lead) continue;
    entry.responses.forEach((list, index) => {
      for (const candidate of list) {
        let key: string | undefined;
        try {
          key = rankCandidates([[candidate]], { includeDomains: [], excludeDomains: [], policy }).ranked[0]?.key;
        } catch {
          key = undefined;
        }
        if (key === undefined || leadKeys.has(key)) continue;
        out[index].push({ ...candidate, rankWeight: (candidate.rankWeight ?? 1) * TAIL_WEIGHT });
      }
    });
  }
  return out;
}

const BUDGET_REASONS = new Set(['budget_exhausted', 'daily_cap', 'client_cap', 'account_cap', 'quota_exhausted', 'attempt_cap']);

function failureFor(fallbacks: { provider: string; reason: string }[], lastFailure: unknown, readiness: Readiness): SearchToolError {
  const metered = fallbacks.filter((f) => f.provider !== 'searxng' && f.reason !== 'disabled');
  if (metered.length > 0 && metered.every((f) => BUDGET_REASONS.has(f.reason)) && !(lastFailure instanceof SearchToolError)) {
    return unavailableError('unavailable', 'budget_exhausted');
  }

  if (lastFailure instanceof SearchToolError) {
    return lastFailure;
  }

  if (lastFailure instanceof MeteredProviderError) {
    return new SearchToolError('SEARCH_PROVIDER_ERROR', 'Every search provider failed for this query.', true, { kind: lastFailure.kind });
  }

  const state = readiness.current();
  return unavailableError(state.kind === 'starting' ? 'unavailable' : state.kind, 'reason' in state ? state.reason : 'unreachable');
}

/** Available when SearXNG is ready or a metered provider is usable. Never makes an external call. */
export function routedAvailability(readiness: Readiness, meter: Meter | undefined): Availability {
  return {
    async check({ forceProbe }) {
      const state = forceProbe ? await readiness.ensureReady() : await readiness.refreshIfStale();
      if (state.kind === 'ready') {
        return { available: true, state: 'ready' };
      }

      if (meter) {
        const reasons = meter.enabledProviders().map((name) => meter.usable(name));
        if (reasons.some((r) => r.usable)) {
          return { available: true, state: 'ready' };
        }

        const budget = reasons.filter((r): r is { usable: false; reason: string } => !r.usable).map((r) => r.reason);
        if (budget.length > 0 && budget.every((reason) => BUDGET_REASONS.has(reason))) {
          return { available: false, state: 'unavailable', reason: 'budget_exhausted' };
        }
      }

      return { available: false, state: state.kind, ...('reason' in state ? { reason: state.reason } : {}) };
    }
  };
}
