/**
 * web_search page reading respects robots.txt: a disallowed page is never requested, its source
 * stays listed with the search engine's snippet (authorised API data), and one note says so.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { errorForFailure } from '../eval/score.js';
import { createSelector, queryTerms, rankCandidates } from '../src/search/candidates.js';
import { webSearchOutputSchema } from '../src/search/contract.js';
import { createDeadline, KeyedSemaphore } from '../src/search/limits.js';
import { NOTES } from '../src/search/notes.js';
import { classifyFetchError, retrievePages } from '../src/search/retrieval.js';
import { createSearchServices } from '../src/search/web-search.js';
import { WebFetchError } from '../src/services/errors.js';
import { callTool, searchTestConfig, startSearchApp } from './search-app-helpers.js';
import { fakeClock, sendJson, silentLogger, startFixtureSite, startMockSearxng } from './search-helpers.js';

const DISALLOW_ALL = 'User-agent: *\nDisallow: /\n';
const BLOCKED_SNIPPET = 'Readiness probe vs liveness probe: the snippet the search engine returned for the blocked page.';

test('retrieval: ACCESS_DENIED is classified robots_disallowed; existing failure strings are unchanged', () => {
  assert.equal(classifyFetchError(new WebFetchError('ACCESS_DENIED', 'denied', { details: 'robots_txt' })), 'robots_disallowed');
  assert.equal(classifyFetchError(new WebFetchError('HTTP_ERROR', 'HTTP 403', { statusCode: 403 })), 'http_403');
  assert.equal(classifyFetchError(new WebFetchError('UNSAFE_URL', 'x')), 'unsafe_url');
  assert.equal(classifyFetchError(errorForFailure('robots_disallowed')), 'robots_disallowed', 'eval replay round-trips it');
});

test('retrieval: a robots.txt-disallowed page fails as robots_disallowed and is never requested', async () => {
  const site = await startFixtureSite();
  try {
    const blocked = site.set('blocked.fixture.example', '/page', { kind: 'ok' });
    site.set('blocked.fixture.example', '/robots.txt', { kind: 'ok', html: DISALLOW_ALL });
    const open = site.set('open.fixture.example', '/page', { kind: 'ok' });
    const ranked = rankCandidates(
      [
        [blocked, open].map((url, i) => ({
          url,
          title: `Readiness probe page ${i}`,
          snippet: `Snippet ${i}: readiness probe.`,
          engines: ['duckduckgo'],
          positions: [i + 1],
          category: 'general' as const,
          queryIndex: 0
        }))
      ],
      { includeDomains: [], excludeDomains: [] }
    ).ranked;
    const deadline = createDeadline(5_000);
    const result = await retrievePages({
      selector: createSelector(ranked, { diversity: true, queryTerms: queryTerms('readiness probe') }),
      pages: 2,
      replacements: 0,
      pageTimeoutMs: 3_000,
      pageCap: 1024 * 1024,
      deadline,
      signal: deadline.signal,
      fetchPerHost: new KeyedSemaphore(2),
      document: site.documentService(),
      reserveMs: 0
    }).finally(() => deadline.dispose());

    assert.deepEqual(result.failures.map((f) => [f.candidate.host, f.failure]), [['blocked.fixture.example', 'robots_disallowed']]);
    assert.deepEqual(result.pages.map((p) => p.candidate.host), ['open.fixture.example']);
    assert.deepEqual(
      site.hits.filter((h) => h.host === 'blocked.fixture.example').map((h) => h.path),
      ['/robots.txt'],
      'only robots.txt was requested from the blocked host'
    );
  } finally {
    await site.close();
  }
});

test('web_search: the blocked source keeps its search-engine snippet, and one note explains the skip', async () => {
  const site = await startFixtureSite();
  const mock = await startMockSearxng();
  try {
    const blocked = site.set('blocked.fixture.example', '/page', { kind: 'ok' });
    site.set('blocked.fixture.example', '/robots.txt', { kind: 'ok', html: DISALLOW_ALL });
    const open = site.set('open.fixture.example', '/page', { kind: 'ok' });
    mock.onSearch((_req, res) =>
      sendJson(res, 200, {
        results: [
          { url: blocked, title: 'Blocked readiness probe guide', content: BLOCKED_SNIPPET, engines: ['duckduckgo'], positions: [1] },
          { url: open, title: 'Open readiness probe guide', content: 'Readiness probe basics.', engines: ['duckduckgo'], positions: [2] }
        ],
        unresponsive_engines: []
      })
    );
    const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
    const search = createSearchServices(config, silentLogger, { now: fakeClock().now, documentService: site.documentService() });
    const app = await startSearchApp(config, search);
    try {
      const result = await callTool(app.baseUrl, 'web_search', { query: 'readiness probe vs liveness probe' });
      assert.ok(!result.isError, JSON.stringify(result));
      const out = result.structuredContent;
      assert.ok(webSearchOutputSchema.safeParse(out).success);

      const source = out.sources.find((s: { url: string }) => s.url === blocked);
      assert.ok(source, JSON.stringify(out.sources));
      assert.equal(source.retrieval, 'failed');
      assert.equal(source.failure, 'robots_disallowed');
      assert.equal(source.snippet, BLOCKED_SNIPPET, 'the search-engine snippet is kept');
      assert.ok(!out.evidence.some((e: { source: string; kind: string }) => e.source === source.id && e.kind === 'page_passage'));

      const openSource = out.sources.find((s: { url: string }) => s.url === open);
      assert.equal(openSource.retrieval, 'fetched');
      assert.equal(out.diagnostics.notes.filter((n: string) => n === NOTES.robotsSkipped()).length, 1);
      assert.ok(!site.hits.some((h) => h.host === 'blocked.fixture.example' && h.path === '/page'));
    } finally {
      await app.stop();
    }
  } finally {
    await mock.close();
    await site.close();
  }
});

test('web_search: with every page blocked, snippets become the evidence', async () => {
  const site = await startFixtureSite();
  const mock = await startMockSearxng();
  try {
    const blocked = site.set('blocked.fixture.example', '/page', { kind: 'ok' });
    site.set('blocked.fixture.example', '/robots.txt', { kind: 'ok', html: DISALLOW_ALL });
    mock.onSearch((_req, res) =>
      sendJson(res, 200, {
        results: [{ url: blocked, title: 'Blocked readiness probe guide', content: BLOCKED_SNIPPET, engines: ['duckduckgo'], positions: [1] }],
        unresponsive_engines: []
      })
    );
    const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
    const search = createSearchServices(config, silentLogger, { now: fakeClock().now, documentService: site.documentService() });
    const app = await startSearchApp(config, search);
    try {
      const out = (await callTool(app.baseUrl, 'web_search', { query: 'readiness probe' })).structuredContent;
      assert.ok(webSearchOutputSchema.safeParse(out).success);
      assert.equal(out.sources[0].failure, 'robots_disallowed');
      assert.deepEqual(
        out.evidence.map((e: { kind: string; text: string }) => [e.kind, e.text]),
        [['search_snippet', BLOCKED_SNIPPET]]
      );
      assert.ok(out.diagnostics.notes.includes(NOTES.robotsSkipped()));
    } finally {
      await app.stop();
    }
  } finally {
    await mock.close();
    await site.close();
  }
});

test('web_search: RESPECT_ROBOTS_TXT=false reads the page', async () => {
  const site = await startFixtureSite();
  try {
    const blocked = site.set('blocked.fixture.example', '/page', { kind: 'ok' });
    site.set('blocked.fixture.example', '/robots.txt', { kind: 'ok', html: DISALLOW_ALL });
    const document = site.documentService({ respectRobotsTxt: false });
    const page = await document({ url: blocked, timeoutMs: 2_000 });
    assert.equal(page.statusCode, 200);
    assert.ok(!site.hits.some((h) => h.path === '/robots.txt'));
  } finally {
    await site.close();
  }
});
