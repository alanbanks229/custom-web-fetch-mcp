import test from 'node:test';
import assert from 'node:assert/strict';

import { estimateTokens, resolveBudget } from '../src/search/budget.js';
import { loadSearchConfig, type EnabledSearchConfig } from '../src/search/config.js';
import { webSearchInputSchema, type WebSearchResult } from '../src/search/contract.js';
import type { Availability, ProviderRun, SearchExecutor } from '../src/search/web-search.js';
import { createWebSearchService } from '../src/search/web-search.js';
import type { SearchCandidate } from '../src/search/types.js';
import { silentLogger } from './search-helpers.js';

const CONFIG = loadSearchConfig({ HOST: '127.0.0.1', WEB_SEARCH_ENABLED: 'true' }) as EnabledSearchConfig;
const READY: Availability = { check: async () => ({ available: true, state: 'ready' }) };

function executorReturning(run: Partial<ProviderRun>): SearchExecutor {
  return async (plan) => ({
    responses: [],
    unresponsive: [],
    timeRangeApplied: false,
    queriesSent: plan.queries,
    notes: [],
    ...run
  });
}

function candidates(count: number, hosts: readonly string[] = ['example.com']): SearchCandidate[] {
  return Array.from({ length: count }, (_, i) => ({
    url: `https://${hosts[i % hosts.length]}/page/${i}/${'p'.repeat(200)}`,
    title: `Title ${i} ${'t'.repeat(290)}`,
    snippet: `Snippet ${i} ${'s'.repeat(490)}`,
    engines: ['duckduckgo', 'mwmbl'],
    positions: [i + 1, i + 2],
    publishedAt: '2026-01-01T00:00:00.000Z',
    category: 'general',
    queryIndex: 0
  }));
}

const tokensOf = (result: WebSearchResult) => estimateTokens(JSON.stringify(result));
const ctx = () => ({ signal: new AbortController().signal, clientIp: '127.0.0.1' });

test('budget: resolution rules and clamps', () => {
  assert.deepEqual(resolveBudget({}, 'discovery', 12_000), { limit: 1_500, basis: 'mode_default', notes: [] });
  assert.deepEqual(resolveBudget({}, 'balanced', 12_000), { limit: 2_500, basis: 'mode_default', notes: [] });
  assert.deepEqual(resolveBudget({}, 'deep', 12_000), { limit: 6_000, basis: 'mode_default', notes: [] });
  assert.deepEqual(resolveBudget({ tokenBudget: 3_000 }, 'deep', 12_000), { limit: 3_000, basis: 'caller', notes: [] });
  assert.equal(resolveBudget({ contextWindow: 16_000 }, 'deep', 12_000).limit, 2_400);
  assert.equal(resolveBudget({ contextWindow: 32_768 }, 'discovery', 12_000).limit, 4_915);
  assert.equal(resolveBudget({ contextWindow: 4_000 }, 'deep', 12_000).limit, 800);
  assert.equal(resolveBudget({ contextWindow: 16_000 }, 'deep', 12_000).basis, 'context_window');

  const clamped = resolveBudget({ tokenBudget: 50_000 }, 'balanced', 12_000);
  assert.equal(clamped.limit, 12_000);
  assert.deepEqual(clamped.notes, ['tokenBudget was reduced to the server maximum of 12000.']);

  const quarter = resolveBudget({ tokenBudget: 10_000, contextWindow: 16_000 }, 'balanced', 12_000);
  assert.equal(quarter.limit, 4_000);
  assert.deepEqual(quarter.notes, ['tokenBudget was reduced to 25% of contextWindow.']);
  assert.equal(resolveBudget({ tokenBudget: 5_000, contextWindow: 20_000 }, 'balanced', 12_000).notes.length, 0);
});

test('budget: estimateTokens is ceil(utf8 bytes / 3)', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 2);
  assert.equal(estimateTokens('€'), 1);
});

test('budget: discovery output fits 600, 1,500 and 12,000', async () => {
  const service = createWebSearchService({
    config: CONFIG,
    executor: executorReturning({ responses: [candidates(40)] }),
    availability: READY,
    logger: silentLogger
  });

  for (const tokenBudget of [600, 1_500, 12_000]) {
    const input = webSearchInputSchema.parse({ query: 'node fs readFile', mode: 'discovery', tokenBudget, maxResults: 20 });
    const result = await service(input, ctx());
    assert.ok(tokensOf(result) <= tokenBudget, `${tokenBudget}: ${tokensOf(result)}`);
    assert.equal(result.budget.limit, tokenBudget);
    assert.equal(result.budget.estimated, tokensOf(result), 'estimated is exact for the serialised result');
    assert.ok(result.sources.length >= 1);
    if (tokenBudget === 12_000) assert.equal(result.sources.length, 20);
  }
});

test('budget: schema-maximal input at 600 fits, and the fully shrunken envelope is at most 300 tokens', async () => {
  const domain = (prefix: string, i: number) => `${prefix}${i}${'a'.repeat(44)}.${'b'.repeat(50)}.com`.slice(-100);
  const includeDomains = Array.from({ length: 5 }, (_, i) => `${String.fromCharCode(97 + i)}${'a'.repeat(44)}.${'b'.repeat(50)}.com`);
  const excludeDomains = Array.from({ length: 10 }, (_, i) => domain('x', i));
  for (const d of [...includeDomains, ...excludeDomains]) assert.equal(d.length, 100);

  const unresponsive = Array.from({ length: 16 }, (_, i) => ({ engine: `engine-${i}-${'n'.repeat(40)}`, reason: 'captcha' as const }));
  const service = createWebSearchService({
    config: CONFIG,
    executor: executorReturning({
      responses: [candidates(40, includeDomains)],
      unresponsive,
      notes: ['An alternate query failed; results come from the other queries.']
    }),
    availability: READY,
    logger: silentLogger
  });

  const input = webSearchInputSchema.parse({
    query: 'q'.repeat(400),
    mode: 'deep',
    tokenBudget: 600,
    maxResults: 20,
    language: 'de-DE',
    freshness: 'week',
    includeDomains,
    excludeDomains,
    alternateQueries: ['a'.repeat(400), 'b'.repeat(400), 'c'.repeat(400)]
  });

  const result = await service(input, ctx());
  assert.ok(tokensOf(result) <= 600, `got ${tokensOf(result)}`);
  assert.ok(result.diagnostics.notes.includes('Echoed request fields were shortened to fit the budget.'));
  assert.ok(result.diagnostics.engines.unresponsive.length <= 3);
  assert.equal(result.applied.queries, undefined);
  assert.equal(result.applied.includeDomains, undefined);
  assert.ok(result.query.length <= 121);
  assert.ok(result.sources.length >= 1, 'at least one source still fits');

  const envelope = { ...result, sources: [], evidence: [] };
  assert.ok(estimateTokens(JSON.stringify(envelope)) <= 300, `envelope ${estimateTokens(JSON.stringify(envelope))}`);
});

test('budget: unresponsive engines are capped at 8 even with a large budget', async () => {
  const service = createWebSearchService({
    config: CONFIG,
    executor: executorReturning({
      responses: [[]],
      unresponsive: Array.from({ length: 16 }, (_, i) => ({ engine: `e${i}`, reason: 'timeout' as const }))
    }),
    availability: READY,
    logger: silentLogger
  });
  const result = await service(webSearchInputSchema.parse({ query: 'x', mode: 'discovery', tokenBudget: 12_000 }), ctx());
  assert.equal(result.diagnostics.engines.unresponsive.length, 8);
  assert.equal(result.status, 'no_results');
  assert.deepEqual(result.diagnostics.notes, [
    'No results. 16 search engines did not respond, so this may not mean nothing exists. Try alternateQueries or retry later.'
  ]);
});
