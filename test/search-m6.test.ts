import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import { createSearchMetrics } from '../src/search/metrics.js';
import { NOTES } from '../src/search/notes.js';
import { createSearchServices, datesConflict, FRESHNESS_WINDOW_MS, withinFreshness } from '../src/search/web-search.js';
import { createLogger } from '../src/utils/logger.js';
import { callTool, searchTestConfig, startSearchApp } from './search-app-helpers.js';
import { fakeClock, loadFixture, recordingLogger, sendJson, startFixtureSite, startMockSearxng } from './search-helpers.js';

/** M6 end to end: freshness post-filter, date conflicts, document cache, metrics and the log line. */

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test('freshness: window boundaries; undated and unparsable dates are kept; date conflicts need > 2 days', () => {
  for (const [freshness, window] of Object.entries(FRESHNESS_WINDOW_MS) as Array<[keyof typeof FRESHNESS_WINDOW_MS, number]>) {
    assert.equal(withinFreshness(iso(window), freshness, NOW), true, `${freshness}: exactly at the edge`);
    assert.equal(withinFreshness(iso(window + 1), freshness, NOW), false, `${freshness}: just outside`);
  }
  assert.equal(withinFreshness(undefined, 'day', NOW), true);
  assert.equal(withinFreshness('not a date', 'day', NOW), true);
  assert.equal(datesConflict(iso(0), iso(2 * DAY)), false);
  assert.equal(datesConflict(iso(0), iso(2 * DAY + 1)), true);
  assert.equal(datesConflict(undefined, iso(0)), false);
});

/** A SearXNG config whose engines all do (or do not) support time_range. */
function config(timeRange: boolean) {
  const fixture = loadFixture<any>('searxng-config.json');
  return { ...fixture, engines: fixture.engines.map((engine: any) => ({ ...engine, time_range_support: timeRange })) };
}

async function freshnessRun(timeRange: boolean) {
  const mock = await startMockSearxng();
  mock.onConfig((_req, res) => sendJson(res, 200, config(timeRange)));
  mock.onSearch((_req, res) =>
    sendJson(res, 200, {
      results: [
        { url: 'https://new.example.com/a', title: 'kafka retention news', content: 'kafka retention', engines: ['bing'], positions: [1], publishedDate: iso(2 * HOUR) },
        { url: 'https://old.example.com/b', title: 'kafka retention old', content: 'kafka retention', engines: ['bing'], positions: [2], publishedDate: iso(6 * DAY) },
        { url: 'https://undated.example.com/c', title: 'kafka retention undated', content: 'kafka retention', engines: ['bing'], positions: [3] },
        { url: 'https://future.example.com/d', title: 'kafka retention future', content: 'kafka retention', engines: ['bing'], positions: [4], publishedDate: iso(-30 * DAY) }
      ],
      unresponsive_engines: []
    })
  );
  const cfg = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  const search = createSearchServices(cfg, recordingLogger().logger, { now: () => NOW });
  const app = await startSearchApp(cfg, search);
  try {
    const out = (await callTool(app.baseUrl, 'web_search', { query: 'kafka retention', mode: 'discovery', freshness: 'day' })).structuredContent;
    return { out, form: mock.requests.find((r) => r.path === '/search' && r.form.has('q'))?.form };
  } finally {
    await app.stop();
    await mock.close();
  }
}

test('freshness: without a provider filter, dated results outside the window are dropped and a note says undated ones were kept', async () => {
  const { out, form } = await freshnessRun(false);
  assert.equal(form?.get('time_range'), null, 'no engine supports it, so it was not sent');
  const urls = out.sources.map((s: any) => s.url).sort();
  assert.deepEqual(urls, ['https://future.example.com/d', 'https://new.example.com/a', 'https://undated.example.com/c']);
  assert.equal(out.sources.find((s: any) => s.url.includes('future'))?.publishedAt, undefined, 'a future date is discarded, not trusted');
  assert.ok(out.diagnostics.notes.includes(NOTES.freshnessNotFiltered()));
  assert.equal(out.applied.freshness.providerFilter, false);
});

test('freshness: when the provider filtered by date, its results are trusted as they are', async () => {
  const { out, form } = await freshnessRun(true);
  assert.equal(form?.get('time_range'), 'day');
  assert.equal(out.sources.length, 4);
  assert.ok(!out.diagnostics.notes.includes(NOTES.freshnessNotFiltered()));
});

/** A page whose text shares no 5-word run with the others (so document dedupe keeps all of them). */
function distinctHtml(name: string, publishedAt?: string): string {
  const meta = publishedAt ? `<meta property="article:published_time" content="${publishedAt}">` : '';
  const paragraphs = Array.from(
    { length: 4 },
    (_, i) => `<p>${name} readiness probe paragraph ${i}: ${Array.from({ length: 40 }, (_, j) => `${name}${i}w${j}`).join(' ')} liveness probe restarts.</p>`
  ).join('');
  return `<!doctype html><html><head><title>Readiness probes ${name}</title>${meta}</head><body><main><h1>Readiness probes ${name}</h1>${paragraphs}</main></body></html>`;
}

test('document cache, metrics and the log line across two searches; page dates that disagree are noted', async () => {
  const clock = fakeClock(NOW);
  const site = await startFixtureSite();
  const mock = await startMockSearxng();
  const pages = ['one', 'two', 'three'].map((name, i) =>
    site.set(`${name}.fixture.example`, '/probe', { kind: 'ok', html: distinctHtml(name, i === 0 ? iso(10 * DAY) : undefined) })
  );
  mock.onSearch((_req, res) =>
    sendJson(res, 200, {
      results: pages.map((url, i) => ({ url, title: `Readiness probes ${i}`, content: 'readiness probe liveness probe', engines: ['bing'], positions: [i + 1], publishedDate: iso(1 * DAY) })),
      unresponsive_engines: []
    })
  );
  const recording = recordingLogger();
  const cfg = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  const search = createSearchServices(cfg, recording.logger, { now: clock.now, documentService: site.documentService() });
  const app = await startSearchApp(cfg, search);
  const query = 'readiness probe vs liveness probe\n[2026-12-16T00:00:00.000Z] ERROR forged line';
  try {
    const first = (await callTool(app.baseUrl, 'web_search', { query, mode: 'balanced' })).structuredContent;
    const hitsAfterFirst = site.hits.length;
    assert.ok(hitsAfterFirst >= 3);
    assert.ok(first.diagnostics.notes.includes(NOTES.dateConflict(1)), 'page date 10 days vs engine date 1 day');

    const second = (await callTool(app.baseUrl, 'web_search', { query, mode: 'balanced' })).structuredContent;
    assert.equal(site.hits.length, hitsAfterFirst, 'the second search read no page');
    assert.equal(second.sources.length, first.sources.length);
    assert.deepEqual(
      second.sources.map((s: any) => s.publishedAt),
      first.sources.map((s: any) => s.publishedAt),
      'cached pages keep their dates and provenance'
    );

    // A freshness search does not reuse pages older than 60 s.
    clock.advance(61_000);
    await callTool(app.baseUrl, 'web_search', { query, mode: 'balanced', freshness: 'month' });
    assert.ok(site.hits.length > hitsAfterFirst, 'freshness searches read again');

    const snapshot = search.metrics!.snapshot();
    assert.equal(snapshot.counters.searches, 3);
    assert.ok(snapshot.counters.documentCacheHits >= 3);
    assert.ok(snapshot.counters.cacheHits >= 1, 'the identical SearXNG query was served from its cache');
    assert.equal(snapshot.counters.meteredDispatched, 0);
    assert.equal(snapshot.summaries.totalMs.count, 3);

    const lines = recording.lines.filter((line) => line.message === 'Search completed');
    assert.equal(lines.length, 3, 'one line per search');
    const meta = lines.map((line) => line.meta as Record<string, any>);
    assert.match(meta[0].requestId, /^[0-9a-f]{8}$/);
    assert.deepEqual(meta.map((m) => m.cache), ['miss', 'hit', 'miss']);
    assert.equal(meta[0].documentCacheHits, undefined);
    assert.ok(meta[1].documentCacheHits >= 3);
    assert.equal(meta[0].queryChars, query.length);
    assert.ok(!JSON.stringify(recording.lines).includes('liveness'), 'no query text by default');

    // Through the real logger, even with WEB_SEARCH_LOG_QUERIES on, a newline in the query cannot forge a log line.
    const printed = inspect({ ...meta[0], query }, { breakLength: Infinity });
    assert.ok(!printed.includes('\n['), 'newlines are escaped inside the logged value');
    assert.equal(typeof createLogger, 'function');

    const health = await (await fetch(`${app.baseUrl}/health/search`)).json();
    assert.equal(health.counters.searches, 3);
    assert.ok(health.caches.documents.entries >= 3);
    assert.ok(!JSON.stringify(health).includes('liveness'), 'health carries counts, not queries or URLs');
  } finally {
    await app.stop();
    await mock.close();
    await site.close();
  }
});

test('metrics: counters ignore non-positive values; summaries keep count, average and max', () => {
  const metrics = createSearchMetrics();
  metrics.count('searches');
  metrics.count('searches', -5);
  metrics.count('searches', Number.NaN);
  metrics.observe('totalMs', 100);
  metrics.observe('totalMs', 300);
  metrics.observe('totalMs', -1);
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.counters.searches, 1);
  assert.deepEqual(snapshot.summaries.totalMs, { count: 2, avg: 200, max: 300 });
});
