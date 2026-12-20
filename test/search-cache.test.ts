import test from 'node:test';
import assert from 'node:assert/strict';

import type { DocumentRequest, RetrievedDocument } from '../src/services/document.js';
import { WebFetchError } from '../src/services/errors.js';
import type { RobotsGate } from '../src/services/robots.js';
import {
  createHostMemory,
  createTtlCache,
  DOCUMENT_CACHE_TTL_MS,
  HOST_MEMORY_FACTOR,
  HOST_MEMORY_WINDOW_MS,
  hostMemoryFailure,
  negativeCacheable
} from '../src/search/cache.js';
import { createCachingDocuments } from '../src/search/document-cache.js';
import { fakeClock } from './search-helpers.js';

// ── The generic TTL/LRU cache ────────────────────────────────────────────────────────────────────

test('cache: TTL, max age per caller, LRU order and the weight bound', () => {
  const clock = fakeClock();
  const cache = createTtlCache<string>({ maxEntries: 3, maxWeight: 10, weigh: (v) => v.length, now: clock.now });
  cache.set('a', 'aaa', 1_000);
  clock.advance(500);
  assert.equal(cache.get('a'), 'aaa');
  assert.equal(cache.get('a', 400), undefined, 'older than this caller accepts');
  assert.equal(cache.get('a'), 'aaa', 'but kept for callers without the limit');
  clock.advance(500);
  assert.equal(cache.get('a'), undefined, 'expired at the TTL');

  cache.set('x', 'xx', 10_000);
  cache.set('y', 'yy', 10_000);
  cache.set('z', 'zz', 10_000);
  cache.get('x'); // x is now the most recent
  cache.set('w', 'ww', 10_000); // evicts y, the least recent
  assert.equal(cache.get('y'), undefined);
  assert.equal(cache.get('x'), 'xx');

  cache.set('big', 'b'.repeat(9), 10_000); // weight 9 + others > 10 → evict until it fits
  assert.ok(cache.stats().weight <= 10);
  assert.equal(cache.get('big'), 'b'.repeat(9));
  cache.set('huge', 'h'.repeat(11), 10_000);
  assert.equal(cache.get('huge'), undefined, 'an oversized value is not stored');
  assert.equal(cache.get('big'), 'b'.repeat(9), 'and does not evict everything else');

  cache.set('zero', 'z', 0);
  assert.equal(cache.get('zero'), undefined, 'ttl 0 means do not store');
  clock.set(clock.now() - 60_000);
  assert.equal(cache.get('big'), undefined, 'a clock that went backwards expires the entry');
});

test('cache: getOrLoad coalesces, does not cache rejections or "do not cache" values, and a waiter can stop waiting', async () => {
  const cache = createTtlCache<string>({ maxEntries: 10 });
  let loads = 0;
  let release!: (value: string) => void;
  const load = () => {
    loads += 1;
    return new Promise<string>((resolve) => {
      release = resolve;
    });
  };

  const controller = new AbortController();
  const first = cache.getOrLoad('k', () => 1_000, load);
  const second = cache.getOrLoad('k', () => 1_000, load);
  const abandoned = cache.getOrLoad('k', () => 1_000, load, controller.signal);
  controller.abort(new Error('caller gave up'));
  await assert.rejects(abandoned, /caller gave up/);
  release('v');
  assert.deepEqual(await Promise.all([first, second]), ['v', 'v']);
  assert.equal(loads, 1, 'one shared load; the abandoned waiter did not cancel it');
  assert.equal(await cache.getOrLoad('k', () => 1_000, load), 'v', 'served from the cache');
  assert.equal(cache.stats().coalesced, 2);

  await assert.rejects(cache.getOrLoad('bad', () => 1_000, () => Promise.reject(new Error('boom'))), /boom/);
  assert.equal(await cache.getOrLoad('bad', () => 1_000, async () => 'ok'), 'ok', 'a rejection is never cached');

  let uncached = 0;
  await cache.getOrLoad('nc', () => undefined, async () => `n${++uncached}`);
  assert.equal(await cache.getOrLoad('nc', () => undefined, async () => `n${++uncached}`), 'n2', 'ttlFor undefined stores nothing');

  const pre = new AbortController();
  pre.abort();
  await assert.rejects(cache.getOrLoad('pre', () => 1_000, async () => 'x', pre.signal));
});

test('cache: negative-cacheable failures and host memory (×0.3 after two refusals in 30 min)', () => {
  assert.equal(negativeCacheable('http_404'), true);
  for (const failure of ['timeout', 'not_attempted', 'network']) assert.equal(negativeCacheable(failure), false, failure);
  for (const failure of ['http_401', 'http_403', 'http_429', 'thin_content']) assert.equal(hostMemoryFailure(failure), true);
  assert.equal(hostMemoryFailure('http_404'), false);

  const clock = fakeClock();
  const memory = createHostMemory(clock.now);
  memory.record('a.example.com');
  assert.equal(memory.factor('a.example.com'), 1, 'one failure is not enough');
  clock.advance(60_000);
  memory.record('a.example.com');
  assert.equal(memory.factor('a.example.com'), HOST_MEMORY_FACTOR);
  assert.equal(memory.factor('b.example.com'), 1);
  assert.deepEqual(memory.stats(), { hosts: 1, penalised: 1 });
  clock.advance(HOST_MEMORY_WINDOW_MS);
  assert.equal(memory.factor('a.example.com'), 1, 'the first failure left the window');

  for (let i = 0; i < 600; i += 1) memory.record(`h${i}.example.com`);
  assert.ok(memory.stats().hosts <= 500, 'bounded');
});

// ── The document cache (search page reading only) ───────────────────────────────────────────────

function doc(url: string, overrides: Partial<RetrievedDocument> = {}): RetrievedDocument {
  return {
    requestedUrl: url,
    finalUrl: url,
    title: 'T',
    markdown: 'page text',
    contentType: 'text/html',
    contentKind: 'html',
    statusCode: 200,
    fetchedAt: '2026-12-16T12:00:00.000Z',
    contentBytes: 9,
    truncated: false,
    quality: { chars: 9, thin: false },
    timings: { fetchMs: 120, convertMs: 7 },
    ...overrides
  } as RetrievedDocument;
}

function harness(options: { robots?: RobotsGate; final?: (url: string) => string } = {}) {
  const clock = fakeClock();
  const cache = createTtlCache<RetrievedDocument>({ maxEntries: 8, now: clock.now });
  const fetched: DocumentRequest[] = [];
  const inner = async (request: DocumentRequest) => {
    fetched.push(request);
    return doc(request.url, { finalUrl: options.final ? options.final(request.url) : request.url });
  };
  const documents = createCachingDocuments(inner, { cache, ...(options.robots ? { robots: options.robots } : {}) });
  return { clock, cache, fetched, documents };
}

const request = (url: string, extra: Partial<DocumentRequest> = {}): DocumentRequest => ({ url, timeoutMs: 1_000, extractMain: true, ...extra });

test('document cache: a hit keeps provenance and fetchedAt, reports zero timings, and is marked as cached', async () => {
  const h = harness();
  const service = h.documents.forSearch({});
  const first = await service(request('https://docs.example.com/a?utm_source=x'));
  assert.equal(h.documents.wasCached(first), false);
  const second = await service(request('https://docs.example.com/a'));
  assert.equal(h.fetched.length, 1, 'tracking parameters share a key');
  assert.equal(h.documents.wasCached(second), true);
  assert.equal(second.requestedUrl, first.requestedUrl, 'provenance is the original read');
  assert.equal(second.fetchedAt, first.fetchedAt);
  assert.deepEqual(second.timings, { fetchMs: 0, convertMs: 0 });

  // Different reading options are a different entry; so is another scheme.
  await service(request('https://docs.example.com/a', { maxMarkdownChars: 100 }));
  await service(request('http://docs.example.com/a'));
  assert.equal(h.fetched.length, 3);

  // Freshness searches refuse older pages.
  h.clock.advance(120_000);
  await h.documents.forSearch({ maxAgeMs: 60_000 })(request('https://docs.example.com/a'));
  assert.equal(h.fetched.length, 4);
  h.clock.advance(DOCUMENT_CACHE_TTL_MS);
  await service(request('https://docs.example.com/a'));
  assert.equal(h.fetched.length, 5, 'expired after 600 s');
});

test('document cache: a hit re-checks robots.txt for both URLs and drops the entry when now disallowed', async () => {
  let disallow = new Set<string>();
  const checked: string[] = [];
  const robots: RobotsGate = {
    async assertAllowed(url) {
      checked.push(url.href);
      if (disallow.has(url.hostname)) throw new WebFetchError('ACCESS_DENIED', 'robots');
    }
  };
  const h = harness({ robots, final: (url) => url.replace('a.example.com', 'b.example.com') });
  const service = h.documents.forSearch({});
  await service(request('https://a.example.com/p'));
  assert.equal(checked.length, 0, 'a miss relies on the guarded fetch path for robots');

  await service(request('https://a.example.com/p'));
  assert.deepEqual(checked, ['https://a.example.com/p', 'https://b.example.com/p'], 'requested and final URL');

  disallow = new Set(['b.example.com']);
  await assert.rejects(service(request('https://a.example.com/p')), (error: unknown) => error instanceof WebFetchError && error.type === 'ACCESS_DENIED');
  disallow = new Set();
  await service(request('https://a.example.com/p'));
  assert.equal(h.fetched.length, 2, 'the denied entry was evicted, so the page is read again through the guarded path');
});

test('document cache: a hit is refused when the cached final URL fails the search URL policy', async () => {
  const h = harness({ final: () => 'https://127.0.0.1/internal' });
  const service = h.documents.forSearch({});
  await service(request('https://a.example.com/p'));
  await assert.rejects(service(request('https://a.example.com/p')), (error: unknown) => error instanceof WebFetchError && error.type === 'UNSAFE_URL');
});

test('document cache: concurrent reads share one fetch that no single search can cancel', async () => {
  const clock = fakeClock();
  const cache = createTtlCache<RetrievedDocument>({ maxEntries: 8, now: clock.now });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const signals: Array<AbortSignal | undefined> = [];
  const inner = async (req: DocumentRequest) => {
    signals.push(req.signal);
    await gate;
    return doc(req.url);
  };
  const documents = createCachingDocuments(inner, { cache });
  const service = documents.forSearch({});
  const quitter = new AbortController();
  const a = service(request('https://a.example.com/p', { signal: quitter.signal }));
  const b = service(request('https://a.example.com/p', { signal: new AbortController().signal }));
  quitter.abort(new WebFetchError('ABORTED', 'search finished'));
  await assert.rejects(a);
  release();
  assert.equal((await b).requestedUrl, 'https://a.example.com/p');
  assert.equal(signals.length, 1);
  assert.notEqual(signals[0], quitter.signal, 'the shared fetch is not tied to a caller signal');
  assert.equal(signals[0]?.aborted, false, 'one search quitting does not stop it for the other');
});

test('document cache: a shared fetch is aborted once no search waits for it (no background work past the limits)', async () => {
  const cache = createTtlCache<RetrievedDocument>({ maxEntries: 8 });
  const signals: AbortSignal[] = [];
  const inner = (req: DocumentRequest) =>
    new Promise<RetrievedDocument>((_resolve, reject) => {
      signals.push(req.signal as AbortSignal);
      req.signal?.addEventListener('abort', () => reject(new WebFetchError('ABORTED', 'aborted')), { once: true });
    });
  const service = createCachingDocuments(inner, { cache }).forSearch({});
  const a = new AbortController();
  const b = new AbortController();
  const first = service(request('https://a.example.com/p', { signal: a.signal }));
  const second = service(request('https://a.example.com/p', { signal: b.signal }));
  a.abort(new Error('a stopped'));
  await assert.rejects(first);
  assert.equal(signals[0].aborted, false, 'still wanted by the second search');
  b.abort(new Error('b stopped'));
  await assert.rejects(second);
  assert.equal(signals[0].aborted, true, 'nobody waits: the fetch is aborted');
  assert.equal(cache.stats().entries, 0, 'an aborted load is not cached');

  // The next search for the page starts a fresh fetch.
  const c = new AbortController();
  const third = service(request('https://a.example.com/p', { signal: c.signal }));
  assert.equal(signals.length, 2);
  c.abort();
  await assert.rejects(third);
});

test('document cache: a hit for another spelling of the URL re-checks robots.txt for the URL asked for', async () => {
  const checked: string[] = [];
  const robots: RobotsGate = {
    async assertAllowed(url) {
      checked.push(url.href);
      if (url.hostname === 'example.com') throw new WebFetchError('ACCESS_DENIED', 'robots');
    }
  };
  const h = harness({ robots });
  const service = h.documents.forSearch({});
  await service(request('https://www.example.com/private'));
  await assert.rejects(service(request('https://example.com/private/')), (error: unknown) => error instanceof WebFetchError && error.type === 'ACCESS_DENIED');
  assert.ok(checked.includes('https://example.com/private/'), 'the requested spelling was checked');
});

test('document cache: an unparsable URL bypasses the cache and fails in the guarded path', async () => {
  const h = harness();
  const service = h.documents.forSearch({});
  await service(request('not a url'));
  assert.equal(h.fetched.length, 1);
  assert.equal(h.cache.stats().entries, 0);
});
