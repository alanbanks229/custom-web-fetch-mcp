import test from 'node:test';
import assert from 'node:assert/strict';

import { WebFetchError } from '../src/services/errors.js';
import type { DocumentService } from '../src/services/document.js';
import { createSelector, excerptsSufficient, queryTerms, rankCandidates, type RankedCandidate } from '../src/search/candidates.js';
import { loadSearchConfig, type EnabledSearchConfig } from '../src/search/config.js';
import { webSearchInputSchema, type WebSearchResult } from '../src/search/contract.js';
import { estimateTokens } from '../src/search/budget.js';
import { createDeadline, createSearchLimits, KeyedSemaphore, type SearchLimits } from '../src/search/limits.js';
import { classifyFetchError, retrievePages, type RetrievalArgs } from '../src/search/retrieval.js';
import { createSearchServices, createWebSearchService, toSearchToolError, type Availability, type SearchExecutor } from '../src/search/web-search.js';
import type { SearchCandidate } from '../src/search/types.js';
import { callTool, searchTestConfig, startSearchApp } from './search-app-helpers.js';
import { fakeClock, sendJson, silentLogger, startFixtureSite, startMockSearxng, type FixtureSite } from './search-helpers.js';

const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;

function candidate(url: string, i: number, extra: Partial<SearchCandidate> = {}): SearchCandidate {
  return {
    url,
    title: `Readiness probe page ${i}`,
    snippet: `Snippet ${i}: readiness probe vs liveness probe in Kubernetes.`,
    engines: ['duckduckgo'],
    positions: [i + 1],
    category: 'general',
    queryIndex: 0,
    ...extra
  };
}

function rank(urls: readonly string[]): RankedCandidate[] {
  return rankCandidates([urls.map((url, i) => candidate(url, i))], { includeDomains: [], excludeDomains: [] }).ranked;
}

async function withSite(fn: (site: FixtureSite) => Promise<void>): Promise<void> {
  const site = await startFixtureSite();
  try {
    await fn(site);
  } finally {
    await site.close();
  }
}

function args(site: FixtureSite, ranked: RankedCandidate[], overrides: Partial<RetrievalArgs> & { deadlineMs?: number } = {}) {
  const deadline = createDeadline(overrides.deadlineMs ?? 10_000);
  const fetchPerHost = overrides.fetchPerHost ?? new KeyedSemaphore(2);
  return {
    deadline,
    fetchPerHost,
    run: () =>
      retrievePages({
        selector: createSelector(ranked, { diversity: true, queryTerms: queryTerms('readiness probe') }),
        pages: 5,
        replacements: 3,
        pageTimeoutMs: 5_000,
        pageCap: 3 * 1024 * 1024,
        signal: deadline.signal,
        document: site.documentService(),
        reserveMs: 0,
        ...overrides,
        deadline,
        fetchPerHost
      }).finally(() => deadline.dispose())
  };
}

// ── retrievePages ─────────────────────────────────────────────────────────────────────────────

test('retrieval: 5 ok → 5 read, no replacements', async () => {
  await withSite(async (site) => {
    const urls = Array.from({ length: 8 }, (_, i) => site.set(`h${i}.fixture.example`, '/ok', { kind: 'ok' }));
    const result = await args(site, rank(urls)).run();
    assert.equal(result.stoppedBy, 'enough');
    assert.equal(result.pages.length, 5);
    assert.equal(result.attempted, 5);
    assert.deepEqual(result.failures, []);
    assert.equal(site.hits.length, 5);
    assert.ok(result.trace.starts.every((s) => s.active <= 4), 'at most 4 fetches per search');
    const document = result.pages[0].document;
    assert.ok(document.quality.chars >= 400);
    assert.doesNotMatch(document.markdown, /\]\(http/, 'includeLinks: false');
  });
});

test('retrieval: 2 of 5 fail → replacements start while the others still run', async () => {
  await withSite(async (site) => {
    const urls = [
      site.set('a.fixture.example', '/403', { kind: 'status', status: 403, delayMs: 20 }),
      site.set('b.fixture.example', '/500', { kind: 'status', status: 500, delayMs: 20 }),
      site.set('c.fixture.example', '/slow', { kind: 'slow', delayMs: 400 }),
      site.set('d.fixture.example', '/slow', { kind: 'slow', delayMs: 400 }),
      site.set('e.fixture.example', '/slow', { kind: 'slow', delayMs: 400 }),
      site.set('f.fixture.example', '/slow', { kind: 'slow', delayMs: 400 }),
      site.set('g.fixture.example', '/slow', { kind: 'slow', delayMs: 100 })
    ];
    const result = await args(site, rank(urls)).run();
    assert.equal(result.stoppedBy, 'enough');
    assert.equal(result.pages.length, 5);
    assert.equal(result.attempted, 7);
    assert.deepEqual(
      result.failures.map((f) => f.failure).sort(),
      ['http_403', 'http_500']
    );
    const hit = (host: string) => site.hits.find((h) => h.host === host) as { start: number; end?: number };
    const cEnd = hit('c.fixture.example').end as number;
    assert.ok(hit('e.fixture.example').start < cEnd, 'the fifth slate page started while c was still running');
    assert.ok(hit('f.fixture.example').start < cEnd, 'the first replacement started while c was still running');
  });
});

test('retrieval: redirect to a private address → unsafe_url; the target is never contacted', async () => {
  await withSite(async (site) => {
    const urls = [
      site.set('a.fixture.example', '/to-loopback', { kind: 'redirect', location: `${site.origin}/secret` }),
      site.set('b.fixture.example', '/to-private', { kind: 'redirect', location: 'https://private.fixture.example/secret' }),
      site.set('c.fixture.example', '/ok', { kind: 'ok' })
    ];
    const result = await args(site, rank(urls), { pages: 3, replacements: 0 }).run();
    assert.deepEqual(result.failures.map((f) => f.failure), ['unsafe_url', 'unsafe_url']);
    assert.equal(result.pages.length, 1);
    assert.ok(site.hits.every((h) => h.path !== '/secret' && h.host !== 'private.fixture.example'));
  });
});

test('retrieval: a hanging page → returns when the window closes with what arrived', async () => {
  await withSite(async (site) => {
    const urls = [
      site.set('a.fixture.example', '/ok', { kind: 'ok' }),
      site.set('b.fixture.example', '/hang', { kind: 'hang' }),
      site.set('c.fixture.example', '/ok', { kind: 'ok' })
    ];
    const before = timers();
    const started = Date.now();
    const result = await args(site, rank(urls), { pages: 3, replacements: 0, deadlineMs: 1_500, reserveMs: 500 }).run();
    const elapsed = Date.now() - started;
    assert.equal(result.stoppedBy, 'window');
    assert.ok(elapsed >= 950 && elapsed < 1_400, `elapsed ${elapsed}`);
    assert.equal(result.pages.length, 2);
    assert.deepEqual(result.failures.map((f) => [f.candidate.host, f.failure]), [['b.fixture.example', 'timeout']]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(site.hits.find((h) => h.host === 'b.fixture.example')?.aborted, true, 'the hanging socket was aborted');
    assert.equal(timers(), before, 'no timer left behind');
  });
});

test('retrieval: soft stop after min(3, pages) successes and 60% of the deadline', async () => {
  await withSite(async (site) => {
    const urls = [
      ...['a', 'b', 'c'].map((h) => site.set(`${h}.fixture.example`, '/ok', { kind: 'ok' })),
      ...['d', 'e'].map((h) => site.set(`${h}.fixture.example`, '/slow', { kind: 'slow', delayMs: 5_000 }))
    ];
    const started = Date.now();
    const result = await args(site, rank(urls), { deadlineMs: 2_000 }).run();
    const elapsed = Date.now() - started;
    assert.equal(result.stoppedBy, 'soft_stop');
    assert.ok(elapsed >= 1_150 && elapsed < 1_700, `elapsed ${elapsed}`);
    assert.equal(result.pages.length, 3);
    assert.deepEqual(result.failures.map((f) => f.failure), ['timeout', 'timeout']);
  });
});

test('retrieval: the per-host cap holds across concurrent searches', async () => {
  await withSite(async (site) => {
    const urls = Array.from({ length: 6 }, (_, i) => site.set('one.fixture.example', `/p${i}`, { kind: 'slow', delayMs: 150 }));
    const shared = new KeyedSemaphore(2);
    const [a, b] = await Promise.all([
      args(site, rank(urls), { fetchPerHost: shared }).run(),
      args(site, rank(urls), { fetchPerHost: shared }).run()
    ]);
    assert.equal(a.pages.length + b.pages.length, 10);
    assert.equal(site.maxConcurrent('one.fixture.example'), 2, 'never more than 2 fetches to one host');
    assert.equal(shared.size, 0, 'per-host slots all released');
  });
});

test('retrieval: byte rule — no fetch starts once bytes + (active + 1) × pageCap would pass the budget', async () => {
  await withSite(async (site) => {
    const urls = Array.from({ length: 8 }, (_, i) => site.set(`h${i}.fixture.example`, '/huge', { kind: 'huge', bytes: 250_000, delayMs: 30 * i }));
    const pageCap = 300_000;
    const byteBudget = 1_000_000;
    const result = await args(site, rank(urls), { pageCap, byteBudget }).run();
    for (const start of result.trace.starts) {
      assert.ok(start.bytes + start.active * pageCap <= byteBudget, JSON.stringify(start));
    }
    assert.equal(result.stoppedBy, 'bytes');
    assert.equal(result.attempted, 3);
    assert.equal(site.hits.length, 3);
    assert.ok(result.bytes > 700_000 && result.bytes <= byteBudget);
  });
});

test('retrieval: hard cap of 12 attempts', async () => {
  await withSite(async (site) => {
    const urls = Array.from({ length: 20 }, (_, i) => site.set(`h${i}.fixture.example`, '/403', { kind: 'status', status: 403 }));
    const result = await args(site, rank(urls), { pages: 8, replacements: 10 }).run();
    assert.equal(result.attempted, 12);
    assert.equal(site.hits.length, 12);
    assert.equal(result.stoppedBy, 'exhausted');
  });
});

test('retrieval: a page whose final URL duplicates a kept page is dropped and replaced', async () => {
  await withSite(async (site) => {
    const urls = [
      site.set('a.fixture.example', '/doc', { kind: 'ok' }),
      site.set('b.fixture.example', '/alias', { kind: 'redirect', location: 'https://a.fixture.example/doc', delayMs: 100 }),
      site.set('c.fixture.example', '/ok', { kind: 'ok' }),
      site.set('d.fixture.example', '/ok', { kind: 'ok', delayMs: 150 })
    ];
    const result = await args(site, rank(urls), { pages: 3, replacements: 2 }).run();
    assert.deepEqual(result.pages.map((p) => p.candidate.url).sort(), [urls[0], urls[2], urls[3]].sort());
    assert.equal(result.duplicates.length, 1);
    assert.equal(result.duplicates[0].candidate.url, urls[1]);
    assert.equal(result.duplicates[0].of.url, urls[0]);
  });
});

test('retrieval: a fetch that ignores its signal (slow DNS) still gives up its slot at the page timeout', async () => {
  await withSite(async (site) => {
    // Real document service; the lookup seam stalls one host the way an unbounded DNS lookup would.
    let releaseLookup: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const slowLookup = ((hostname: string, options: unknown, callback: unknown) => {
      if (hostname === 'slowdns.fixture.example') {
        void stalled.then(() => (site.lookup as any)(hostname, options, callback));
        return;
      }
      (site.lookup as any)(hostname, options, callback);
    }) as typeof site.lookup;
    const { createDocumentService } = await import('../src/services/document.js');
    const document = createDocumentService(
      { requestTimeoutMs: 10_000, maxFetchBytes: 3 * 1024 * 1024, maxRedirects: 3, userAgent: 'test-agent' },
      silentLogger,
      { fetchFn: site.fetchFn, lookup: slowLookup }
    );
    const urls = [site.set('slowdns.fixture.example', '/ok', { kind: 'ok' }), site.set('b.fixture.example', '/ok', { kind: 'ok' })];
    const fetchPerHost = new KeyedSemaphore(2);
    const started = Date.now();
    const result = await args(site, rank(urls), { pages: 2, replacements: 0, pageTimeoutMs: 300, document, fetchPerHost }).run();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1_000, `elapsed ${elapsed}`);
    assert.deepEqual(result.failures.map((f) => [f.candidate.host, f.failure]), [['slowdns.fixture.example', 'timeout']]);
    assert.equal(fetchPerHost.size, 0, 'the host slot was released at the page timeout');

    // When the lookup finally answers, the aborted fetch must not connect.
    releaseLookup();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(site.hits.every((h) => h.host !== 'slowdns.fixture.example'));
  });
});

test('retrieval: a document service that never settles cannot hold the search past the window', async () => {
  const never: DocumentService = () => new Promise(() => undefined);
  const ranked = rank(['https://a.fixture.example/x', 'https://b.fixture.example/y']);
  const deadline = createDeadline(1_000);
  const fetchPerHost = new KeyedSemaphore(2);
  const started = Date.now();
  const result = await retrievePages({
    selector: createSelector(ranked, { diversity: true }),
    pages: 2,
    replacements: 0,
    pageTimeoutMs: 5_000,
    pageCap: 1_000_000,
    deadline,
    signal: deadline.signal,
    fetchPerHost,
    document: never,
    reserveMs: 500
  });
  deadline.dispose();
  assert.equal(result.stoppedBy, 'window');
  assert.ok(Date.now() - started < 900);
  assert.equal(fetchPerHost.size, 0);
});

test('retrieval: classification — any error that is not a WebFetchError is network', () => {
  assert.equal(classifyFetchError(new Error('Request timed out while fetching URL')), 'network');
  assert.equal(classifyFetchError(new WebFetchError('HTTP_ERROR', 'x', { statusCode: 429 })), 'http_429');
  assert.equal(classifyFetchError(new WebFetchError('TIMEOUT', 'x')), 'timeout');
  assert.equal(classifyFetchError(new WebFetchError('UNSAFE_URL', 'x')), 'unsafe_url');
  assert.equal(classifyFetchError(new WebFetchError('SIZE_LIMIT', 'x')), 'too_large');
  assert.equal(classifyFetchError(new WebFetchError('UNSUPPORTED_CONTENT', 'x')), 'unsupported_type');
  for (const type of ['NETWORK', 'INVALID_URL', 'PARSE_ERROR'] as const) {
    assert.equal(classifyFetchError(new WebFetchError(type, 'x')), 'network');
  }
});

// ── Selection ─────────────────────────────────────────────────────────────────────────────────

test('selection: host diversity, includeDomains and the excerpt-aware rule', () => {
  const ranked = rank([
    'https://a.example.com/1',
    'https://a.example.com/2',
    'https://a.example.com/3',
    'https://b.example.org/1',
    'https://c.example.net/1'
  ]);
  const diverse = createSelector(ranked, { diversity: true });
  const order = Array.from({ length: 5 }, () => diverse.next()?.url);
  assert.equal(order[0], 'https://a.example.com/1');
  assert.ok(order.indexOf('https://b.example.org/1') < order.indexOf('https://a.example.com/3'), 'a second host comes before a third page from one host');
  const plain = createSelector(ranked, { diversity: false });
  assert.deepEqual(Array.from({ length: 5 }, () => plain.next()?.url), ranked.map((c) => c.url));

  const long = 'Readiness probes gate traffic to a pod; liveness probes restart it. '.repeat(8);
  const withExcerpts = rankCandidates(
    [
      [
        candidate('https://top.example.com/', 0, { excerpts: [long] }),
        candidate('https://dated.example.com/', 1, { excerpts: [long], publishedAt: '2026-12-01T00:00:00.000Z' }),
        candidate('https://undated.example.com/', 2, { excerpts: [long] }),
        candidate('https://short.example.com/', 3, { excerpts: ['readiness probe'] })
      ]
    ],
    { includeDomains: [], excludeDomains: [] }
  ).ranked;
  const terms = queryTerms('readiness probe vs liveness probe');
  assert.equal(excerptsSufficient(withExcerpts[1], terms), true);
  assert.equal(excerptsSufficient(withExcerpts[3], terms), false);

  const balanced = createSelector(withExcerpts, { diversity: true, queryTerms: terms, excerptAware: { freshness: false } });
  assert.deepEqual(balanced.excerptOnly.map((c) => c.url), ['https://dated.example.com/', 'https://undated.example.com/']);
  assert.equal(balanced.eligible, 2, 'the top-ranked source is always fetched');
  const fresh = createSelector(withExcerpts, { diversity: true, queryTerms: terms, excerptAware: { freshness: true } });
  assert.deepEqual(fresh.excerptOnly.map((c) => c.url), ['https://dated.example.com/'], 'with freshness, undated candidates are fetched');
  const deep = createSelector(withExcerpts, { diversity: true, queryTerms: terms });
  assert.equal(deep.excerptOnly.length, 0);
  assert.equal(deep.eligible, 4);
});

// ── The orchestrator ──────────────────────────────────────────────────────────────────────────

const CONFIG = loadSearchConfig({ HOST: '127.0.0.1', WEB_SEARCH_ENABLED: 'true' }) as EnabledSearchConfig;
const READY: Availability = { check: async () => ({ available: true, state: 'ready' }) };

function serviceFor(site: FixtureSite, candidates: SearchCandidate[], options: { limits?: SearchLimits } = {}) {
  const executor: SearchExecutor = async (plan) => ({
    responses: [candidates],
    unresponsive: [],
    timeRangeApplied: false,
    queriesSent: plan.queries,
    notes: []
  });
  return createWebSearchService({
    config: CONFIG,
    executor,
    availability: READY,
    logger: silentLogger,
    limits: options.limits,
    documents: { service: site.documentService(), requestTimeoutMs: 10_000, maxFetchBytes: 3 * 1024 * 1024 }
  });
}

const QUERY = 'kubernetes readiness probe vs liveness probe';
const ctx = (signal = new AbortController().signal) => ({ signal, clientIp: '127.0.0.1' });
const tokens = (result: WebSearchResult) => estimateTokens(JSON.stringify(result));

test('search: 2 failed then replaced out of 5 → status ok, failures listed, ranked evidence', async () => {
  await withSite(async (site) => {
    const urls = [
      site.set('a.fixture.example', '/ok', { kind: 'ok', publishedAt: '2026-11-02T10:00:00Z' }),
      site.set('b.fixture.example', '/403', { kind: 'status', status: 403 }),
      site.set('c.fixture.example', '/thin', { kind: 'thin' }),
      site.set('d.fixture.example', '/moved', { kind: 'redirect', location: 'https://d.fixture.example/final' }),
      site.set('e.fixture.example', '/ok', { kind: 'ok' }),
      site.set('f.fixture.example', '/ok', { kind: 'ok' }),
      site.set('g.fixture.example', '/ok', { kind: 'ok' }),
      site.set('h.fixture.example', '/ok', { kind: 'ok' })
    ];
    site.set('d.fixture.example', '/final', { kind: 'ok' });
    const result = await serviceFor(site, urls.map((url, i) => candidate(url, i)))(webSearchInputSchema.parse({ query: QUERY }), ctx());

    assert.equal(result.status, 'ok');
    assert.equal(result.diagnostics.counts.pagesFetched, 5);
    assert.equal(result.diagnostics.counts.pagesAttempted, 7);
    assert.equal(result.diagnostics.ranking, 'lexical');
    assert.deepEqual(result.diagnostics.notes, [], 'no interim or fallback note');
    assert.ok(!result.diagnostics.notes.some((n) => /Page reading is not available/.test(n)));

    const fetched = result.sources.filter((s) => s.retrieval === 'fetched');
    assert.equal(fetched.length, 5);
    assert.deepEqual(fetched.map((s) => s.id), ['S1', 'S2', 'S3', 'S4', 'S5'], 'read pages come first');
    assert.ok(fetched.every((s) => s.fetchedAt && !s.snippet));
    assert.equal(fetched[0].publishedAt, '2026-11-02T10:00:00.000Z');
    assert.equal(fetched[0].publishedSource, 'page_metadata');
    const moved = fetched.find((s) => s.url === 'https://d.fixture.example/final');
    assert.equal(moved?.requestedUrl, 'https://d.fixture.example/moved', 'requestedUrl when the final URL differs');
    assert.ok(fetched.filter((s) => s !== moved).every((s) => s.requestedUrl === undefined), 'and only then');

    const failed = result.sources.filter((s) => s.retrieval === 'failed');
    assert.deepEqual(failed.map((s) => s.failure), ['http_403', 'thin_content']);
    assert.ok(failed.every((s) => s.snippet));

    // The five fixture pages are near-identical: one passage is kept, the others corroborate it.
    assert.equal(result.diagnostics.counts.passages, 5);
    assert.deepEqual(
      result.evidence.map((e) => [e.id, e.kind, e.rank, e.corroboratedBy]),
      [['S1.p0', 'page_passage', 1, ['S2', 'S3', 'S4', 'S5']]]
    );
    assert.equal(result.diagnostics.counts.sourcesWithEvidence, 1);
    assert.ok(tokens(result) <= result.budget.limit);
    assert.equal(result.budget.estimated, tokens(result));
  });
});

test('search: every page fails → partial with snippet evidence', async () => {
  await withSite(async (site) => {
    const urls = ['a', 'b', 'c'].map((h) => site.set(`${h}.fixture.example`, '/thin', { kind: 'thin' }));
    const result = await serviceFor(site, urls.map((url, i) => candidate(url, i)))(webSearchInputSchema.parse({ query: QUERY }), ctx());
    assert.equal(result.status, 'partial');
    assert.equal(result.diagnostics.counts.pagesFetched, 0);
    assert.ok(result.sources.every((s) => s.retrieval === 'failed' && s.failure === 'thin_content' && !s.snippet));
    assert.deepEqual(
      result.evidence.map((e) => [e.id, e.kind, e.rank]),
      [
        ['S1.snippet', 'search_snippet', 1],
        ['S2.snippet', 'search_snippet', 2],
        ['S3.snippet', 'search_snippet', 3]
      ]
    );
    assert.ok(result.diagnostics.notes.includes('No page could be read. Evidence is search-engine snippets only, which are short and may be out of date.'));
  });
});

test('search: balanced skips candidates whose provider excerpts suffice; deep fetches them', async () => {
  await withSite(async (site) => {
    const long = 'Kubernetes readiness probes gate traffic; liveness probes restart stuck containers. '.repeat(6);
    const urls = ['a', 'b', 'c'].map((h) => site.set(`${h}.fixture.example`, '/ok', { kind: 'ok' }));
    const cands = urls.map((url, i) => candidate(url, i, { excerpts: [long], provider: 'exa' }));
    const balanced = await serviceFor(site, cands)(webSearchInputSchema.parse({ query: QUERY }), ctx());
    // Sources are numbered by their best passage rank, so excerpt sources may come first.
    assert.deepEqual(balanced.sources.map((s) => s.retrieval).sort(), ['fetched', 'provider_excerpt', 'provider_excerpt']);
    assert.equal(balanced.status, 'ok');
    const excerptSources = balanced.sources.filter((s) => s.retrieval === 'provider_excerpt').map((s) => s.id);
    assert.ok(balanced.evidence.some((e) => e.kind === 'provider_excerpt' && excerptSources.includes(e.source) && /^S\d+\.e\d+$/.test(e.id)));
    assert.equal(site.hits.length, 1, 'only the top-ranked page was fetched');

    const deep = await serviceFor(site, cands)(webSearchInputSchema.parse({ query: QUERY, mode: 'deep' }), ctx());
    assert.ok(deep.sources.every((s) => s.retrieval === 'fetched'));
    assert.equal(site.hits.length, 4);
  });
});

test('search: client abort → ABORTED, sockets aborted, slots released; the next search succeeds', async () => {
  await withSite(async (site) => {
    const urls = ['a', 'b', 'c'].map((h) => site.set(`${h}.fixture.example`, '/slow', { kind: 'slow', delayMs: 3_000 }));
    const limits = createSearchLimits({ rateLimitWindowMs: 60_000, rateLimitMax: 20 });
    const service = serviceFor(site, urls.map((url, i) => candidate(url, i)), { limits });
    const caller = new AbortController();
    const pending = service(webSearchInputSchema.parse({ query: QUERY }), ctx(caller.signal));
    while (site.hits.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    caller.abort();
    const error = await pending.then(
      () => assert.fail('expected ABORTED'),
      (e: unknown) => e
    );
    assert.equal(toSearchToolError(error).type, 'ABORTED');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(site.hits.every((h) => h.aborted), 'every page socket was aborted');
    assert.equal(limits.searches.inUse, 0);
    assert.equal(limits.fetchPerHost.size, 0);

    for (const url of urls) site.set(new URL(url).hostname, '/slow', { kind: 'ok' });
    const next = await service(webSearchInputSchema.parse({ query: QUERY }), ctx());
    assert.equal(next.status, 'ok');
    assert.equal(next.diagnostics.counts.pagesFetched, 3);
  });
});

test('search: balanced over HTTP with a fixture site (no private hosts outside the seam)', async () => {
  const site = await startFixtureSite();
  const mock = await startMockSearxng();
  const urls = ['a', 'b', 'c', 'd', 'e', 'f'].map((h) => site.set(`${h}.fixture.example`, '/ok', { kind: 'ok' }));
  mock.onSearch((_req, res) =>
    sendJson(res, 200, {
      results: urls.map((url, i) => ({ url, title: `Readiness ${i}`, content: 'readiness probe vs liveness probe', engines: ['duckduckgo'], positions: [i + 1] })),
      unresponsive_engines: []
    })
  );
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  const search = createSearchServices(config, silentLogger, { now: fakeClock().now, documentService: site.documentService() });
  const app = await startSearchApp(config, search);
  try {
    const result = await callTool(app.baseUrl, 'web_search', { query: QUERY });
    const out = result.structuredContent;
    assert.equal(out.status, 'ok', JSON.stringify(out.sources));
    assert.equal(out.diagnostics.counts.pagesFetched, 5);
    assert.deepEqual(JSON.parse(result.content[0].text), out);
    assert.equal(search.limits?.searches.inUse, 0);
    assert.equal(search.limits?.fetchPerHost.size, 0);
  } finally {
    await app.stop();
    await mock.close();
    await site.close();
  }
});
