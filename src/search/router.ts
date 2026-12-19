import { rankCandidates, type CandidatePolicy } from './candidates.js';
import type { GeneralProviderName, MeteredProviderName } from './config.js';
import type { ProviderDiagnosticsOutput } from './contract.js';
import { MeteredProviderError, PROVIDER_TIMEOUT_MS, type Meter } from './meter.js';
import { NOTES } from './notes.js';
import type { Readiness } from './readiness.js';
import type { SearchCandidate, SearchCategory, SearchProvider } from './types.js';
import { SearchToolError, unavailableError, type Availability, type ProviderRun, type SearchExecutor } from './web-search.js';

/**
 * Deterministic, sequential provider routing (docs/web-search/10-metered-providers.md#routing).
 *
 * - Category chains: it/science → SearXNG, and metered providers only when SearXNG is unusable;
 *   general → WEB_SEARCH_GENERAL_PROVIDERS; news → Brave, Tavily, Exa, SearXNG.
 * - Never fan out: stop at the first sufficient result.
 * - At most MAX_METERED_ATTEMPTS_PER_CALL dispatched metered requests per tool call; skipping a
 *   provider that is blocked, unverified, disabled or out of budget costs nothing.
 * - Sufficiency is a count (≥ 3 candidates after URL policy and filters; ≥ 1 with includeDomains),
 *   never lexical overlap: semantic engines return relevant results with little word overlap.
 * - A metered provider is tried only if the remaining deadline covers its timeout plus 0.5 s.
 * - Alternates are never sent as separate metered requests.
 */

export const MAX_METERED_ATTEMPTS_PER_CALL = 2;
export const MIN_SUFFICIENT = 3;
export const MIN_SUFFICIENT_WITH_INCLUDE = 1;
export const DEADLINE_MARGIN_MS = 500;

export function chainFor(category: SearchCategory, generalOrder: readonly GeneralProviderName[]): GeneralProviderName[] {
  switch (category) {
    case 'it':
    case 'science':
      return ['searxng', 'exa', 'brave', 'tavily'];
    case 'news':
      return ['brave', 'tavily', 'exa', 'searxng'];
    default:
      return [...generalOrder];
  }
}

export interface RouterDeps {
  readonly generalOrder: readonly GeneralProviderName[];
  readonly searxng: SearchExecutor;
  readonly readiness: Readiness;
  readonly meter?: Meter;
  readonly metered: Partial<Record<MeteredProviderName, SearchProvider>>;
  readonly candidatePolicy?: CandidatePolicy;
  readonly now?: () => number;
}

export function createRoutedExecutor(deps: RouterDeps): SearchExecutor {
  return async (plan, context) => {
    const chain = chainFor(plan.category, deps.generalOrder);
    const fallbacks: { provider: string; reason: string }[] = [];
    const collected: SearchCandidate[][] = plan.queries.map(() => []);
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
    const threshold = plan.includeDomains.length > 0 ? MIN_SUFFICIENT_WITH_INCLUDE : MIN_SUFFICIENT;
    const specialised = plan.category === 'it' || plan.category === 'science';

    const sufficient = () =>
      rankCandidates(collected, {
        includeDomains: plan.includeDomains,
        excludeDomains: plan.excludeDomains,
        policy: deps.candidatePolicy
      }).ranked.length >= threshold;

    for (const name of chain) {
      if (context.signal.aborted) break;

      if (name === 'searxng') {
        if (deps.readiness.current().kind !== 'ready') {
          fallbacks.push({ provider: 'searxng', reason: deps.readiness.current().kind });
          continue;
        }

        try {
          const run = await deps.searxng(plan, context);
          run.responses.forEach((candidates, index) => collected[index].push(...candidates));
          unresponsive = run.unresponsive;
          timeRangeApplied = run.timeRangeApplied;
          queriesSent = run.queriesSent;
          notes.push(...run.notes);
          used = 'searxng';
          searxngSucceeded = true;
        } catch (error) {
          if (context.signal.aborted) throw error;
          lastFailure = error;
          fallbacks.push({ provider: 'searxng', reason: error instanceof SearchToolError ? String(error.info.reason ?? error.info.kind ?? error.type) : 'error' });
          continue;
        }

        // In it/science, SearXNG's answer is final while it is usable (no metered spend), even if thin.
        if (specialised || sufficient()) break;
        fallbacks.push({ provider: 'searxng', reason: 'insufficient' });
        continue;
      }

      // Metered provider.
      if (specialised && searxngSucceeded) break;
      const provider = deps.metered[name];
      if (!provider || !deps.meter) {
        continue; // not configured: silently absent
      }

      const state = deps.meter.usable(name);
      if (!state.usable) {
        fallbacks.push({ provider: name, reason: state.reason });
        continue;
      }

      if (attempts >= MAX_METERED_ATTEMPTS_PER_CALL) {
        fallbacks.push({ provider: name, reason: 'attempt_cap' });
        continue;
      }

      if (context.deadline - Date.now() < PROVIDER_TIMEOUT_MS[name] + DEADLINE_MARGIN_MS) {
        fallbacks.push({ provider: name, reason: 'deadline' });
        continue;
      }

      attempts += 1;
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
        collected[0].push(...response.candidates);
        timeRangeApplied ||= response.diagnostics.timeRangeApplied;
        if (!used || used === 'searxng') queriesSent = [plan.queries[0]];
        used = name;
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

      if (sufficient()) break;
      fallbacks.push({ provider: name, reason: 'insufficient' });
    }

    if (!used) {
      if (context.signal.aborted) throw context.signal.reason ?? new Error('aborted');
      throw failureFor(fallbacks, lastFailure, deps.readiness);
    }

    // Drop the trailing "insufficient" mark of the provider whose results are returned.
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
      responses: collected,
      unresponsive,
      timeRangeApplied,
      queriesSent: queriesSent.length ? queriesSent : [plan.queries[0]],
      notes,
      ...(provider ? { provider } : {})
    };
  };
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
