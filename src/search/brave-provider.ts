import * as z from 'zod/v4';

import { clientKeyFor, type BraveSpec, type Meter } from './meter.js';
import { meteredProbe, meteredResponse, resultArray, toCandidates } from './metered-common.js';
import { withSiteFilter } from './query.js';
import { SearchProviderError, type SearchProvider } from './types.js';

/**
 * Brave Search API adapter (docs/web-search/10-metered-providers.md#brave-search). Builds the request
 * spec and parses the response; the meter sends it. Primary query only, one page of up to 20 results,
 * no extra snippets, no paging.
 */

const FRESHNESS = { day: 'pd', week: 'pw', month: 'pm', year: 'py' } as const;

const resultSchema = z.looseObject({
  url: z.string(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  page_age: z.string().nullish()
});

const responseSchema = z.looseObject({
  web: z.looseObject({ results: resultArray(resultSchema) }).nullish()
});

export function createBraveProvider(options: { meter: Meter; now?: () => number }): SearchProvider {
  const now = options.now ?? Date.now;
  return {
    name: 'brave',
    async search(request, call) {
      const started = now();
      const spec: BraveSpec = {
        provider: 'brave',
        query: withSiteFilter(request.query, request.includeDomains ?? [], 'general'),
        count: 20,
        offset: 0,
        ...(request.freshness ? { freshness: FRESHNESS[request.freshness] } : {}),
        ...(request.language ? { searchLang: request.language.split('-')[0].toLowerCase() } : {})
      };
      const response = await options.meter.dispatch(spec, {
        signal: call.signal,
        deadline: call.deadline,
        toolCallId: call.toolCallId ?? 'unknown',
        clientKey: call.clientKey ?? clientKeyFor('unknown')
      });

      const parsed = responseSchema.safeParse(response.json);
      if (!parsed.success) {
        throw new SearchProviderError('invalid_response', 'Brave returned an unexpected response shape');
      }

      const results = (parsed.data.web?.results ?? []).map((r) => ({
        url: r.url,
        title: r.title,
        snippet: r.description,
        publishedDate: r.page_age
      }));
      const candidates = toCandidates('brave', results, request, now());
      return meteredResponse('brave', candidates, response, started, now(), request.freshness !== undefined);
    },
    probe: async () => meteredProbe(options.meter, 'brave'),
    describe: async () => ({ engines: [{ name: 'brave', categories: ['general', 'news'], timeRangeSupport: true }] })
  };
}
