import * as z from 'zod/v4';

import { clientKeyFor, type Meter, type TavilySpec } from './meter.js';
import { meteredProbe, meteredResponse, resultArray, toCandidates } from './metered-common.js';
import { SearchProviderError, type SearchProvider } from './types.js';

/**
 * Tavily Search adapter (docs/web-search/10-metered-providers.md#tavily). Always basic depth with
 * auto_parameters false, at most 10 results, no answer/raw content/images, include_usage true.
 * `content` becomes a provider excerpt; `score` and `answer` are ignored.
 */

const resultSchema = z.looseObject({
  url: z.string(),
  title: z.string().nullish(),
  content: z.string().nullish(),
  published_date: z.string().nullish()
});

const responseSchema = z.looseObject({ results: resultArray(resultSchema) });

export function createTavilyProvider(options: { meter: Meter; now?: () => number }): SearchProvider {
  const now = options.now ?? Date.now;
  return {
    name: 'tavily',
    async search(request, call) {
      const started = now();
      const spec: TavilySpec = {
        provider: 'tavily',
        query: request.query,
        searchDepth: 'basic',
        autoParameters: false,
        maxResults: 10,
        topic: request.category === 'news' ? 'news' : 'general',
        ...(request.freshness ? { timeRange: request.freshness } : {}),
        ...(request.includeDomains?.length ? { includeDomains: request.includeDomains } : {}),
        ...(request.excludeDomains?.length ? { excludeDomains: request.excludeDomains } : {})
      };
      const response = await options.meter.dispatch(spec, {
        signal: call.signal,
        deadline: call.deadline,
        toolCallId: call.toolCallId ?? 'unknown',
        clientKey: call.clientKey ?? clientKeyFor('unknown')
      });

      const parsed = responseSchema.safeParse(response.json);
      if (!parsed.success) {
        throw new SearchProviderError('invalid_response', 'Tavily returned an unexpected response shape');
      }

      const results = parsed.data.results.map((r) => ({
        url: r.url,
        title: r.title,
        excerpts: r.content ? [r.content] : [],
        publishedDate: r.published_date
      }));
      const candidates = toCandidates('tavily', results, request, now(), response.requestId);
      return meteredResponse('tavily', candidates, response, started, now(), request.freshness !== undefined);
    },
    probe: async () => meteredProbe(options.meter, 'tavily'),
    describe: async () => ({ engines: [{ name: 'tavily', categories: ['general', 'news'], timeRangeSupport: true }] })
  };
}

export interface TavilyUsage {
  readonly currentPlan?: string;
  readonly planUsage?: number;
  readonly planLimit?: number;
  readonly paygoUsage?: number;
  readonly paygoLimit?: number;
  readonly keyUsage?: number;
  readonly keyLimit?: number | null;
  /**
   * True only on one of two exact shapes (see `paygoBasis`), with a valid plan limit (integer 1–1,000) and
   * `paygo_usage` present and exactly 0. Anything else (missing fields, strings, positive values) is false.
   */
  readonly paygoConfirmedOff: boolean;
  /**
   * Which shape confirmed pay-as-you-go off:
   * - `zero_limit`: `paygo_limit` is the number 0.
   * - `null_limit_researcher`: `paygo_limit` is explicitly present and null, on the free "Researcher" plan
   *   (owner-approved amendment 2026-12-19). The CLI also requires an owner attestation in the ledger
   *   before it records this shape as confirmation.
   */
  readonly paygoBasis?: 'zero_limit' | 'null_limit_researcher';
}

/** The free plan name, as returned by GET /usage (`account.current_plan`); matched exactly. */
export const TAVILY_FREE_PLAN = 'Researcher';

/**
 * Parses GET https://api.tavily.com/usage. Accepts only present numeric fields; an absent pay-as-you-go
 * field is never read as "disabled", and an explicit null is accepted only on the free Researcher plan.
 */
export function parseTavilyUsage(json: unknown): TavilyUsage {
  const record = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
  const account = record.account && typeof record.account === 'object' ? (record.account as Record<string, unknown>) : {};
  const key = record.key && typeof record.key === 'object' ? (record.key as Record<string, unknown>) : {};
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const usage: Omit<TavilyUsage, 'paygoConfirmedOff'> = {
    ...(typeof account.current_plan === 'string' ? { currentPlan: account.current_plan.slice(0, 40) } : {}),
    ...(num(account.plan_usage) !== undefined ? { planUsage: num(account.plan_usage) } : {}),
    ...(num(account.plan_limit) !== undefined ? { planLimit: num(account.plan_limit) } : {}),
    ...(num(account.paygo_usage) !== undefined ? { paygoUsage: num(account.paygo_usage) } : {}),
    ...(num(account.paygo_limit) !== undefined ? { paygoLimit: num(account.paygo_limit) } : {}),
    ...(num(key.usage) !== undefined ? { keyUsage: num(key.usage) } : {}),
    ...(key.limit === null ? { keyLimit: null } : num(key.limit) !== undefined ? { keyLimit: num(key.limit) } : {})
  };
  const planLimitValid = Number.isInteger(usage.planLimit) && (usage.planLimit as number) >= 1 && (usage.planLimit as number) <= 1_000;
  const paygoUsageZero = usage.paygoUsage === 0;
  const paygoLimitExplicitNull = Object.prototype.hasOwnProperty.call(account, 'paygo_limit') && account.paygo_limit === null;
  const paygoBasis =
    !planLimitValid || !paygoUsageZero
      ? undefined
      : usage.paygoLimit === 0
        ? ('zero_limit' as const)
        : paygoLimitExplicitNull && account.current_plan === TAVILY_FREE_PLAN
          ? ('null_limit_researcher' as const)
          : undefined;
  return { ...usage, paygoConfirmedOff: paygoBasis !== undefined, ...(paygoBasis ? { paygoBasis } : {}) };
}
