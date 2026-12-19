import * as z from 'zod/v4';

import type { Logger } from '../utils/logger.js';
import { clientKeyFor, EXA_HIGHLIGHT_CHARACTERS, type ExaSpec, type Meter } from './meter.js';
import { freshnessStart, meteredProbe, meteredResponse, resultArray, toCandidates } from './metered-common.js';
import { SearchProviderError, type SearchProvider } from './types.js';

/**
 * Exa Search adapter (docs/web-search/10-metered-providers.md#exa). Always `type: "lite"`, at most
 * 10 results, highlights only. Highlights become provider excerpts. `costDollars` is settled by the
 * meter; `resolvedSearchType` is ignored; warning codes are logged; `notices` are dropped (never passed
 * to the model).
 */

const resultSchema = z.looseObject({
  url: z.string(),
  title: z.string().nullish(),
  publishedDate: z.string().nullish(),
  highlights: z.array(z.string()).nullish()
});

const responseSchema = z.looseObject({
  results: resultArray(resultSchema),
  warnings: z.array(z.looseObject({ code: z.string().nullish() })).nullish()
});

export function createExaProvider(options: { meter: Meter; logger?: Logger; now?: () => number }): SearchProvider {
  const now = options.now ?? Date.now;
  return {
    name: 'exa',
    async search(request, call) {
      const started = now();
      const spec: ExaSpec = {
        provider: 'exa',
        query: request.query,
        type: 'lite',
        numResults: 10,
        highlightsMaxCharacters: EXA_HIGHLIGHT_CHARACTERS,
        ...(request.includeDomains?.length ? { includeDomains: request.includeDomains } : {}),
        ...(request.excludeDomains?.length ? { excludeDomains: request.excludeDomains } : {}),
        ...(request.freshness ? { startPublishedDate: freshnessStart(request.freshness, now()) } : {}),
        ...(request.category === 'news' ? { category: 'news' as const } : {})
      };
      const response = await options.meter.dispatch(spec, {
        signal: call.signal,
        deadline: call.deadline,
        toolCallId: call.toolCallId ?? 'unknown',
        clientKey: call.clientKey ?? clientKeyFor('unknown')
      });

      const parsed = responseSchema.safeParse(response.json);
      if (!parsed.success) {
        throw new SearchProviderError('invalid_response', 'Exa returned an unexpected response shape');
      }

      const codes = (parsed.data.warnings ?? []).map((w) => w.code).filter((c): c is string => typeof c === 'string');
      if (codes.length) {
        options.logger?.warn('Exa returned warnings', { codes: codes.slice(0, 5).map((c) => c.slice(0, 40)) });
      }

      const results = parsed.data.results.map((r) => ({
        url: r.url,
        title: r.title,
        excerpts: r.highlights ?? [],
        publishedDate: r.publishedDate
      }));
      const candidates = toCandidates('exa', results, request, now(), response.requestId);
      return meteredResponse('exa', candidates, response, started, now(), request.freshness !== undefined);
    },
    probe: async () => meteredProbe(options.meter, 'exa'),
    describe: async () => ({ engines: [{ name: 'exa', categories: ['general', 'news', 'it', 'science'], timeRangeSupport: true }] })
  };
}
