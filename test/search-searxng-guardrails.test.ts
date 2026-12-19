import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';

import {
  Pacer,
  PacingRefusedError,
  SEARXNG_CACHE_MAX_ENTRIES,
  SEARXNG_CACHE_TTL_MS,
  SEARXNG_MIN_INTERVAL_MS,
  SEARXNG_PACER,
  SEARXNG_WINDOW_MAX,
  SEARXNG_WINDOW_MS,
  TtlCache
} from '../src/search/limits.js';
import { createSearxngProvider } from '../src/search/searxng-provider.js';
import { SearchProviderError, type SearchProviderResponse, type SearchRequest } from '../src/search/types.js';
import { searxngFailureToToolError } from '../src/search/web-search.js';
import { sendJson, startMockSearxng, type MockSearxng } from './search-helpers.js';

const REQUEST: SearchRequest = { query: 'node fs readFile', category: 'general', queryIndex: 0 };
const opts = (ms = 8_000) => ({ signal: AbortSignal.timeout(ms), deadline: Date.now() + ms });
const ONE_RESULT = { results: [{ url: 'https://nodejs.org/api/fs.html', title: 'File system', content: 'fs', engines: ['mwmbl'], positions: [1] }] };

async function withMock(fn: (mock: MockSearxng, hits: () => number) => Promise<void>, body: unknown = ONE_RESULT): Promise<void> {
  const mock = await startMockSearxng();
  let count = 0;
  mock.onSearch((_req, res) => {
    count += 1;
    sendJson(res, 200, body);
  });
  try {
    await fn(mock, () => count);
  } finally {
    await mock.close();
  }
}

function provider(mock: MockSearxng, extra: Partial<Parameters<typeof createSearxngProvider>[0]> = {}) {
  return createSearxngProvider({ baseUrl: mock.baseUrl, userAgent: 'test', random: () => 0.5, ...extra });
}

// ── Production values ─────────────────────────────────────────────────────────────────────────

test('guardrails: production pacing stays within the strictest documented engine limit', () => {
  // Wikimedia: ≤ 200 req/min unauthenticated and < 5 req/s; mwmbl/Fynd/Wiby: no number, "no excessive load".
  assert.ok(SEARXNG_MIN_INTERVAL_MS >= 1_000, 'at most 1 SearXNG request per second');
  assert.ok((SEARXNG_WINDOW_MAX * 60 * 60 * 1000) / SEARXNG_WINDOW_MS <= 300, 'at most 300 per hour');
  assert.ok(SEARXNG_CACHE_TTL_MS <= 15 * 60 * 1000 && SEARXNG_CACHE_TTL_MS >= 5 * 60 * 1000);
  assert.ok(SEARXNG_CACHE_MAX_ENTRIES <= 1_000);
  assert.ok(SEARXNG_PACER instanceof Pacer);
});

// ── Pacer ─────────────────────────────────────────────────────────────────────────────────────

test('pacer: requests are spaced by the minimum interval, in order', async () => {
  const pacer = new Pacer({ minIntervalMs: 60, windowMax: 10, windowMs: 60_000 });
  const signal = new AbortController().signal;
  const started = Date.now();
  const times: number[] = [];
  await Promise.all([0, 1, 2].map(async () => {
    await pacer.acquire(signal, Date.now() + 5_000);
    times.push(Date.now() - started);
  }));
  times.sort((a, b) => a - b);
  assert.ok(times[0]! < 40, `first is immediate (${times[0]})`);
  assert.ok(times[1]! >= 55, `second waits (${times[1]})`);
  assert.ok(times[2]! >= 115, `third waits twice (${times[2]})`);
});

test('pacer: a slot past the deadline is refused without waiting and without being reserved', async () => {
  const pacer = new Pacer({ minIntervalMs: 1_000, windowMax: 10, windowMs: 60_000 });
  const signal = new AbortController().signal;
  await pacer.acquire(signal, Date.now() + 5_000);
  const started = Date.now();
  await assert.rejects(pacer.acquire(signal, Date.now() + 200), (e) => e instanceof PacingRefusedError && e.reason === 'deadline');
  assert.ok(Date.now() - started < 50);
});

test('pacer: the window cap refuses at once with the time until a slot frees', async () => {
  let now = 1_000_000;
  const pacer = new Pacer({ minIntervalMs: 0, windowMax: 2, windowMs: 60_000, now: () => now });
  const signal = new AbortController().signal;
  await pacer.acquire(signal, now + 1_000);
  now += 10_000;
  await pacer.acquire(signal, now + 1_000);
  await assert.rejects(
    pacer.acquire(signal, now + 1_000),
    (e) => e instanceof PacingRefusedError && e.reason === 'window_full' && e.retryAfterMs === 50_000
  );
  now += 50_000; // the first slot leaves the window
  await pacer.acquire(signal, now + 1_000);
});

test('pacer: abort while waiting rejects with the reason and leaves no listener or timer', async () => {
  const pacer = new Pacer({ minIntervalMs: 10_000, windowMax: 10, windowMs: 60_000 });
  const first = new AbortController();
  await pacer.acquire(first.signal, Date.now() + 60_000);
  const controller = new AbortController();
  const waiting = pacer.acquire(controller.signal, Date.now() + 60_000);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  controller.abort(new Error('cancelled'));
  await assert.rejects(waiting, /cancelled/);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

// ── Provider: pacing, retries, cache ──────────────────────────────────────────────────────────

test('provider: the window cap surfaces as local_rate_limit with retryAfterMs and maps to SEARCH_RATE_LIMITED', async () => {
  await withMock(async (mock, hits) => {
    const pacer = new Pacer({ minIntervalMs: 0, windowMax: 1, windowMs: 60_000 });
    const p = provider(mock, { pacer });
    await p.search(REQUEST, opts());
    const error = await p.search({ ...REQUEST, query: 'another' }, opts()).catch((e: unknown) => e);
    assert.ok(error instanceof SearchProviderError);
    assert.equal(error.kind, 'local_rate_limit');
    assert.ok((error.retryAfterMs ?? 0) > 0);
    assert.equal(hits(), 1, 'the refused request never reached SearXNG');
    const tool = searxngFailureToToolError(error, { markUnavailable() {}, markMisconfigured() {} } as never);
    assert.equal(tool.type, 'SEARCH_RATE_LIMITED');
    assert.equal(tool.retryable, true);
    assert.equal(tool.info.scope, 'engines');
    assert.ok(Number(tool.info.retryAfterSeconds) >= 1);
  });
});

test('provider: at most 2 HTTP attempts per search (one retry, 503 only); engine refusals are never retried', async () => {
  const mock = await startMockSearxng();
  let count = 0;
  try {
    mock.onSearch((_req, res) => {
      count += 1;
      res.writeHead(503).end();
    });
    await assert.rejects(provider(mock).search(REQUEST, opts()), (e) => e instanceof SearchProviderError && e.kind === 'server_error');
    assert.equal(count, 2);

    count = 0;
    mock.onSearch((_req, res) => {
      count += 1;
      sendJson(res, 200, { results: [], unresponsive_engines: [['duckduckgo', 'CAPTCHA']] });
    });
    const out = await provider(mock).search(REQUEST, opts());
    assert.equal(out.candidates.length, 0);
    assert.equal(count, 1);
  } finally {
    await mock.close();
  }
});

test('provider: identical queries are served from the cache; queryIndex follows the new request', async () => {
  await withMock(async (mock, hits) => {
    const cache = new TtlCache<SearchProviderResponse>(60_000, 10);
    const p = provider(mock, { cache });
    const first = await p.search(REQUEST, opts());
    const second = await p.search({ ...REQUEST, query: '  node fs readFile ', queryIndex: 2 }, opts());
    assert.equal(hits(), 1);
    assert.equal(first.diagnostics.cached, undefined);
    assert.equal(second.diagnostics.cached, true);
    assert.equal(second.candidates[0]!.queryIndex, 2);
    assert.equal(second.candidates[0]!.url, first.candidates[0]!.url);

    // Different category, language or freshness: a different key.
    await p.search({ ...REQUEST, category: 'it' }, opts());
    await p.search({ ...REQUEST, language: 'de' }, opts());
    await p.search({ ...REQUEST, freshness: 'week' } as SearchRequest, opts());
    assert.equal(hits(), 4);
  });
});

test('provider: cache entries expire after the TTL', async () => {
  await withMock(async (mock, hits) => {
    let now = 5_000_000;
    const cache = new TtlCache<SearchProviderResponse>(10 * 60 * 1000, 10, () => now);
    const p = provider(mock, { cache });
    await p.search(REQUEST, opts());
    now += 10 * 60 * 1000 - 1;
    await p.search(REQUEST, opts());
    assert.equal(hits(), 1);
    now += 1;
    await p.search(REQUEST, opts());
    assert.equal(hits(), 2);
  });
});

test('provider: empty answers and failures are not cached; caches are not shared between providers', async () => {
  await withMock(async (mock, hits) => {
    const cache = new TtlCache<SearchProviderResponse>(60_000, 10);
    const p = provider(mock, { cache });
    await p.search(REQUEST, opts());
    await p.search(REQUEST, opts());
    assert.equal(hits(), 2, 'empty answer was not cached');
    assert.equal(cache.size, 0);
  }, { results: [], unresponsive_engines: [['mwmbl', 'timeout']] });

  const mock = await startMockSearxng();
  try {
    let fail = true;
    let count = 0;
    mock.onSearch((_req, res) => {
      count += 1;
      if (fail) res.writeHead(500).end();
      else sendJson(res, 200, ONE_RESULT);
    });
    const cache = new TtlCache<SearchProviderResponse>(60_000, 10);
    const p = provider(mock, { cache });
    await assert.rejects(p.search(REQUEST, opts()));
    fail = false;
    await p.search(REQUEST, opts());
    assert.equal(count, 2);
    await provider(mock, { cache: new TtlCache<SearchProviderResponse>(60_000, 10) }).search(REQUEST, opts());
    assert.equal(count, 3, 'a second provider has its own cache');
  } finally {
    await mock.close();
  }
});

test('ttl cache: bounded size evicts the least recently used entry', () => {
  const cache = new TtlCache<number>(60_000, 2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a')?.value, 1); // a is now most recent
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a')?.value, 1);
  assert.equal(cache.get('c')?.value, 3);
});

// ── Infoboxes (Wikipedia / Wikidata) ──────────────────────────────────────────────────────────

test('provider: Wikipedia/Wikidata infoboxes become candidates with the article URL, without duplicates', async () => {
  const body = {
    results: [{ url: 'https://example.org/bm25', title: 'BM25 notes', content: 'x', engines: ['mwmbl'], positions: [1] }],
    infoboxes: [
      {
        infobox: 'Okapi BM25',
        id: 'https://en.wikipedia.org/wiki/Okapi_BM25',
        content: 'In information retrieval, Okapi BM25 is a ranking function',
        engine: 'wikidata',
        engines: ['wikipedia', 'wikidata'],
        urls: [{ title: 'Wikidata', url: 'http://www.wikidata.org/entity/Q2068750' }]
      },
      { infobox: 'Duplicate of a result', id: 'https://example.org/bm25', engines: ['wikipedia'] },
      { infobox: 'No usable URL', id: 'javascript:alert(1)', engines: ['wikipedia'] },
      { infobox: 42 }
    ]
  };
  await withMock(async (mock) => {
    const out = await provider(mock).search({ ...REQUEST, query: 'Okapi BM25' }, opts());
    assert.deepEqual(out.candidates.map((c) => c.url), ['https://example.org/bm25', 'https://en.wikipedia.org/wiki/Okapi_BM25']);
    const box = out.candidates[1]!;
    assert.equal(box.title, 'Okapi BM25');
    assert.match(box.snippet, /ranking function/);
    assert.deepEqual(box.engines, ['wikipedia', 'wikidata']);
    assert.ok(out.diagnostics.enginesResponded.includes('wikipedia'));
  }, body);
});
