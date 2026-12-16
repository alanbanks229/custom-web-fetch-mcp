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
  /** True only when both pay-as-you-go fields are present numbers equal to 0 and the plan limit is ≤ 1,000. */
  readonly paygoConfirmedOff: boolean;
}

/**
 * Parses GET https://api.tavily.com/usage. Accepts only present numeric fields; an absent or ambiguous
 * pay-as-you-go field is never read as "disabled".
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
  const paygoConfirmedOff =
    usage.paygoLimit === 0 && usage.paygoUsage === 0 && usage.planLimit !== undefined && usage.planLimit <= 1_000;
  return { ...usage, paygoConfirmedOff };
}
