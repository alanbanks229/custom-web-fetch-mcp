import test from 'node:test';
import assert from 'node:assert/strict';

import { ENVELOPE_SHARE, estimateTokens, packResult, resolveBudget, shrinkEnvelope, type PackSource } from '../src/search/budget.js';
import { loadSearchConfig, type EnabledSearchConfig } from '../src/search/config.js';
import { webSearchInputSchema, webSearchOutputSchema, type WebSearchResult } from '../src/search/contract.js';
import type { Availability, ProviderRun, SearchExecutor } from '../src/search/web-search.js';
import { createWebSearchService } from '../src/search/web-search.js';
import type { SearchCandidate } from '../src/search/types.js';
import type { DocumentService, RetrievedDocument } from '../src/services/document.js';
import { recordingLogger, silentLogger } from './search-helpers.js';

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
      notes: ['An alternate query failed; results come from the other queries.'],
      // The provider filtered by date (M6-T1): otherwise the freshness post-filter drops these dated candidates.
      timeRangeApplied: true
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

// ── Packing (M4-T4) ───────────────────────────────────────────────────────────────────────────

function envelopeFor(limit: number): WebSearchResult {
  return {
    ok: true,
    query: 'q',
    status: 'ok',
    mode: 'balanced',
    contentTrust: 'untrusted_web_content',
    applied: { category: 'general' },
    sources: [],
    evidence: [],
    diagnostics: {
      ranking: 'lexical',
      engines: { unresponsive: [] },
      counts: { candidates: 2, pagesAttempted: 2, pagesFetched: 2, passages: 10, sourcesWithEvidence: 0 },
      notes: [],
      elapsedMs: 10
    },
    budget: { limit, estimated: 0, basis: 'caller', omittedPassages: 0 }
  };
}

function fetched(id: string): PackSource {
  const source = { id, title: `Page ${id}`, url: `https://${id.toLowerCase()}.example/`, retrieval: 'fetched' as const, engines: ['e'] };
  return { withEvidence: source, alone: source };
}

const passageItem = (source: string, index: number, rank: number, text: string) => ({
  evidence: { source, id: `${source}.p${index}`, kind: 'page_passage' as const, text, rank },
  order: index
});

test('packing: with a tight budget the last-selected passages are left out, not the lowest-ranked', () => {
  const text = (c: string) => c.repeat(900); // ~300 tokens each
  // Selection order differs from rank order: rank 3 (S2) was selected before rank 2 (S1).
  const items = [passageItem('S1', 0, 1, text('a')), passageItem('S2', 4, 3, text('b')), passageItem('S1', 7, 2, text('c'))];
  const sources = new Map([
    ['S1', fetched('S1')],
    ['S2', fetched('S2')]
  ]);
  const limit = 900;
  const result = packResult({ envelope: envelopeFor(limit), limit, maxResults: 10, sources, items, extras: ['S1', 'S2'] });
  assert.ok(estimateTokens(JSON.stringify(result)) <= limit);
  assert.deepEqual(result.evidence.map((e) => e.rank).sort(), [1, 3]);
  assert.equal(result.budget.omittedPassages, 1);
  // Sources numbered by best rank; evidence grouped by source, in document order.
  assert.deepEqual(result.sources.map((s) => s.url), ['https://s1.example/', 'https://s2.example/']);
  assert.deepEqual(result.evidence.map((e) => e.id), ['S1.p0', 'S2.p4']);
  assert.equal(result.diagnostics.counts.sourcesWithEvidence, 2);
  assert.equal(result.budget.estimated, estimateTokens(JSON.stringify(result)));
});

test('packing: a first passage larger than the whole budget is truncated at a block boundary', () => {
  const blocks = Array.from({ length: 10 }, (_, i) => `Block ${i} ${'word '.repeat(60).trim()}`);
  const limit = 600;
  const result = packResult({
    envelope: envelopeFor(limit),
    limit,
    maxResults: 10,
    sources: new Map([['S1', fetched('S1')]]),
    items: [passageItem('S1', 0, 1, blocks.join('\n\n'))],
    extras: ['S1']
  });
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0].truncated, true);
  const kept = result.evidence[0].text.split('\n\n');
  assert.ok(kept.length >= 1 && kept.length < blocks.length);
  assert.deepEqual(kept, blocks.slice(0, kept.length), 'whole blocks only');
  assert.equal(result.budget.omittedPassages, 0);
  assert.ok(estimateTokens(JSON.stringify(result)) <= limit);

  // A single unbreakable line falls back to a character cut.
  const line = packResult({
    envelope: envelopeFor(limit),
    limit,
    maxResults: 10,
    sources: new Map([['S1', fetched('S1')]]),
    items: [passageItem('S1', 0, 1, '日'.repeat(5_000))],
    extras: ['S1']
  });
  assert.equal(line.evidence[0].truncated, true);
  assert.ok(line.evidence[0].text.length > 0 && /^日+$/.test(line.evidence[0].text));
  assert.ok(estimateTokens(JSON.stringify(line)) <= limit);
});

test('packing: the shrink note is added only when an echoed field was actually shortened', () => {
  // Over 40% of 600 with nothing that can be shortened: no domains or queries, a short query, two
  // notes, one unresponsive engine, and fields the shrinker never touches (language, freshness).
  const bare = envelopeFor(600);
  bare.applied = { category: 'general', language: 'de-DE', freshness: { requested: 'week', providerFilter: false }, ignoredOptions: ['maxPages', 'alternateQueries'] };
  bare.diagnostics.engines.unresponsive = [{ engine: 'a-search-engine-with-a-long-name', reason: 'timeout' }];
  bare.diagnostics.notes = [
    'No results. 16 search engines did not respond, so this may not mean nothing exists. Try alternateQueries or retry later.',
    'Results were not filtered by date (not supported for this category).'
  ];
  bare.budget.estimated = 600;
  assert.ok(estimateTokens(JSON.stringify(bare)) > ENVELOPE_SHARE * 600);
  const before = JSON.stringify(bare);
  shrinkEnvelope(bare, 600);
  assert.equal(JSON.stringify(bare), before, 'unchanged, and no note');

  const withDomains: WebSearchResult = JSON.parse(before);
  withDomains.applied.excludeDomains = ['a.example.com'];
  shrinkEnvelope(withDomains, 600);
  assert.equal(withDomains.applied.excludeDomains, undefined);
  assert.equal(withDomains.diagnostics.notes.at(-1), 'Echoed request fields were shortened to fit the budget.');
});

// Property test (G4 component): 200 seeded cases through the real service with a fake document
// service, varying content, budget and request.
function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const VOCABULARY = [
  'readiness', 'probe', 'liveness', 'container', 'traffic', 'kubernetes', 'buffer', 'encoding', 'returns', 'the', 'of',
  'and', 'fs.readFile', '"quoted"', 'back\\slash', 'emoji😀', '日本語のテスト', 'ünïcödé', 'C++', 'v24.14.0', 'line', 'x'
];

test('budget property: 200 seeded cases always fit, keep evidence, count omissions and note shrinking exactly', async () => {
  const started = performance.now();
  const seen = { shrunk: 0, omitted: 0, truncated: 0, corroborated: 0, multiSource: 0, overMaxPassage: 0 };
  for (let seed = 1; seed <= 200; seed += 1) {
    const random = seeded(seed * 7_919);
    const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
    const choose = <T>(items: readonly T[]) => items[int(0, items.length - 1)];
    const words = (chars: number) => {
      let text = '';
      while (text.length < chars) text += `${random() < 0.5 ? choose(VOCABULARY) : `t${int(0, 99_999)}`}${random() < 0.08 ? '\n' : ' '}`;
      return text.slice(0, chars).trim() || 'x';
    };

    const includeDomains = Array.from({ length: int(0, 5) }, (_, i) => (random() < 0.5 ? `inc${i}.example.com` : `${'i'.repeat(int(10, 60))}${i}.example.com`));
    const excludeDomains = Array.from({ length: int(0, 10) }, (_, i) => (random() < 0.5 ? `exc${i}.example.net` : `${'e'.repeat(int(10, 60))}${i}.example.net`));
    const hosts = includeDomains.length ? includeDomains : Array.from({ length: 8 }, (_, i) => `h${i}.example.org`);
    const sourceCount = int(1, 8);
    const candidateCount = sourceCount + int(0, 8);
    let blocksLeft = int(1, 400);
    const pages = new Map<string, { title: string; markdown: string }>();
    const allBlocks: string[] = [];
    const found: SearchCandidate[] = [];
    for (let i = 0; i < candidateCount; i += 1) {
      const url = `https://${hosts[i % hosts.length]}/doc/${seed}/${i}`;
      const title = random() < 0.3 ? '題'.repeat(int(50, 300)) : words(int(5, 300));
      const share = i < sourceCount ? Math.max(1, Math.ceil(blocksLeft / (sourceCount - i))) : 2;
      blocksLeft = Math.max(1, blocksLeft - share);
      const blocks = Array.from({ length: share }, () => {
        const kind = random();
        if (kind < 0.1) return `## ${words(int(3, 60)).replace(/\n/g, ' ')}`;
        if (kind < 0.18) return `\`\`\`js\n${words(int(50, 1_200))}\n\`\`\``;
        if (kind < 0.25 && allBlocks.length > 0) return choose(allBlocks); // copied text: near-duplicates
        return words(int(50, 1_200)).replace(/^#+/, '');
      });
      allBlocks.push(...blocks.filter((block) => !block.startsWith('#')));
      pages.set(url, { title, markdown: blocks.join('\n\n') });
      found.push({
        url,
        title: title.slice(0, 300),
        snippet: words(int(0, 500)),
        engines: ['duckduckgo', `engine-${'n'.repeat(int(0, 20))}`],
        positions: [i + 1],
        category: 'general',
        queryIndex: 0
      });
    }

    const documents: DocumentService = async (request) => {
      const page = pages.get(request.url) as { title: string; markdown: string };
      return {
        requestedUrl: request.url,
        finalUrl: request.url,
        title: page.title,
        markdown: page.markdown,
        contentType: 'text/html',
        contentKind: 'html',
        statusCode: 200,
        fetchedAt: '2026-12-19T00:00:00.000Z',
        contentBytes: page.markdown.length,
        metadata: {},
        truncated: false,
        quality: { chars: page.markdown.length, thin: false },
        timings: { fetchMs: 0, convertMs: 0 }
      } satisfies RetrievedDocument;
    };

    const unresponsive = Array.from({ length: int(0, 16) }, (_, i) => ({ engine: `engine-${i}-${'u'.repeat(int(0, 40))}`, reason: 'timeout' as const }));
    const query = words(int(1, 400)).slice(0, 400);
    const alternateQueries = Array.from({ length: int(0, 3) }, () => words(int(1, 400)).slice(0, 400));
    const mode = random() < 0.5 ? 'balanced' : 'deep';
    const tokenBudget = int(600, 12_000);
    const run = async (budget: number) => {
      const { lines, logger } = recordingLogger();
      const service = createWebSearchService({
        config: CONFIG,
        executor: executorReturning({ responses: [found], unresponsive }),
        availability: READY,
        logger,
        documents: { service: documents, requestTimeoutMs: 10_000, maxFetchBytes: 3 * 1024 * 1024 }
      });
      const input = webSearchInputSchema.parse({
        query,
        mode,
        tokenBudget: budget,
        maxResults: int(1, 20),
        ...(alternateQueries.length ? { alternateQueries } : {}),
        ...(includeDomains.length ? { includeDomains } : {}),
        ...(excludeDomains.length ? { excludeDomains } : {})
      });
      const result = await service(input, ctx());
      const meta = lines.find((line) => line.message === 'Search completed')?.meta as { selected?: number };
      return { result, selected: meta?.selected ?? 0 };
    };

    const label = `seed ${seed}, budget ${tokenBudget}, ${mode}`;
    const { result, selected } = await run(tokenBudget);
    const tokens = tokensOf(result);
    assert.ok(tokens <= tokenBudget, `${label}: ${tokens} > ${tokenBudget}`);
    assert.equal(result.budget.estimated, tokens, label);
    assert.ok(webSearchOutputSchema.safeParse(result).success, label);

    // Evidence whenever an eligible passage exists (every passage, or the lead passages, is eligible
    // here because the fake pages always contain text).
    if (result.diagnostics.counts.passages > 0) {
      assert.ok(result.evidence.length > 0, `${label}: no evidence for ${result.diagnostics.counts.passages} passages`);
      assert.equal(result.evidence.length + result.budget.omittedPassages, selected, `${label}: omitted is inconsistent`);
    }

    // Ids and references are consistent.
    const ids = result.sources.map((source) => source.id);
    assert.deepEqual(ids, ids.map((_, i) => `S${i + 1}`), label);
    for (const evidence of result.evidence) {
      assert.ok(ids.includes(evidence.source), label);
      assert.ok(evidence.id.startsWith(`${evidence.source}.`), label);
      for (const other of evidence.corroboratedBy ?? []) assert.ok(ids.includes(other), label);
    }
    assert.equal(new Set(result.evidence.map((e) => e.id)).size, result.evidence.length, `${label}: duplicate evidence ids`);

    // The shrink note appears exactly when echoed fields were shortened (compared with a run whose
    // budget leaves the envelope untouched).
    const reference = (await run(12_000)).result;
    const note = 'Echoed request fields were shortened to fit the budget.';
    assert.ok(!reference.diagnostics.notes.includes(note), `${label}: reference was shortened`);
    const echoed = (r: WebSearchResult) =>
      JSON.stringify([r.query, r.applied, r.diagnostics.engines.unresponsive, r.diagnostics.notes.filter((n) => n !== note)]);
    assert.equal(result.diagnostics.notes.includes(note), echoed(result) !== echoed(reference), `${label}: shrink note`);

    if (result.diagnostics.notes.includes(note)) seen.shrunk += 1;
    if (result.budget.omittedPassages > 0) seen.omitted += 1;
    if (result.evidence.some((e) => e.truncated)) seen.truncated += 1;
    if (result.evidence.some((e) => e.corroboratedBy)) seen.corroborated += 1;
    if (result.diagnostics.counts.sourcesWithEvidence > 1) seen.multiSource += 1;
    if (result.evidence.some((e) => e.text.length > 1_200)) seen.overMaxPassage += 1;
  }

  // The generator reaches every path this test is meant to cover.
  for (const [path, count] of Object.entries(seen)) assert.ok(count > 0, `no case exercised ${path}: ${JSON.stringify(seen)}`);
  console.log(`budget property coverage: ${JSON.stringify(seen)}`);

  const elapsed = performance.now() - started;
  assert.ok(elapsed < 60_000, `${elapsed.toFixed(0)} ms`);
});
