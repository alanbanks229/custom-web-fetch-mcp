import test from 'node:test';
import assert from 'node:assert/strict';

import { createSearxngProvider, mapEngineReason } from '../src/search/searxng-provider.js';
import { SearchProviderError, type SearchRequest } from '../src/search/types.js';
import { loadFixture, refusedUrl, sendJson, startMockSearxng, type MockSearxng } from './search-helpers.js';

const UA = 'web-fetch-mcp/test';
const REQUEST: SearchRequest = { query: 'node fs readFile', category: 'general', queryIndex: 0 };

function provider(mock: MockSearxng | URL, extra: Partial<Parameters<typeof createSearxngProvider>[0]> = {}) {
  return createSearxngProvider({
    baseUrl: mock instanceof URL ? mock : mock.baseUrl,
    userAgent: UA,
    random: () => 0.5,
    ...extra
  });
}

const opts = (ms = 8_000) => ({ signal: AbortSignal.timeout(ms), deadline: Date.now() + ms });

async function withMock(fn: (mock: MockSearxng) => Promise<void>): Promise<void> {
  const mock = await startMockSearxng();
  try {
    await fn(mock);
  } finally {
    await mock.close();
  }
}

async function rejectsKind(promise: Promise<unknown>, kind: string): Promise<void> {
  await assert.rejects(promise, (error) => error instanceof SearchProviderError && error.kind === kind);
}

test('searxng: each recorded fixture parses to candidates with engines and positions', async () => {
  await withMock(async (mock) => {
    for (const [fixture, category] of [
      ['searxng-general.json', 'general'],
      ['searxng-it.json', 'it'],
      ['searxng-unresponsive.json', 'science']
    ] as const) {
      const body = loadFixture<{ results: unknown[] }>(fixture);
      mock.onSearch((_req, res) => sendJson(res, 200, body));
      const result = await provider(mock).search({ ...REQUEST, category }, opts());
      assert.equal(result.candidates.length, body.results.length, fixture);
      for (const candidate of result.candidates) {
        assert.ok(candidate.url.startsWith('http'));
        assert.ok(candidate.engines.length > 0);
        assert.ok(candidate.positions.length > 0);
        assert.ok(candidate.title.length <= 300);
        assert.ok(candidate.snippet.length <= 500);
        assert.equal(candidate.provider, 'searxng');
        assert.equal(candidate.queryIndex, 0);
      }
      assert.equal(result.diagnostics.provider, 'searxng');
      assert.ok(result.diagnostics.enginesResponded.length > 0);
    }

    mock.onSearch((_req, res) => sendJson(res, 200, loadFixture('searxng-unresponsive.json')));
    const unresponsive = await provider(mock).search(REQUEST, opts());
    assert.deepEqual(unresponsive.diagnostics.enginesUnresponsive, [
      { engine: 'openalex', reason: 'rate_limited' },
      { engine: 'pubmed', reason: 'timeout' }
    ]);

    mock.onSearch((_req, res) => sendJson(res, 200, loadFixture('searxng-empty.json')));
    const empty = await provider(mock).search(REQUEST, opts());
    assert.equal(empty.candidates.length, 0);
  });
});

test('searxng: request shape, fixed headers, and no caller credentials forwarded', async () => {
  await withMock(async (mock) => {
    await provider(mock).search({ ...REQUEST, language: 'de' }, opts());
    const sent = mock.requests.find((r) => r.path === '/search');
    assert.ok(sent);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.form.get('q'), 'node fs readFile');
    assert.equal(sent.form.get('format'), 'json');
    assert.equal(sent.form.get('locale'), 'en');
    assert.equal(sent.form.get('categories'), 'general');
    assert.equal(sent.form.get('language'), 'de');
    assert.equal(sent.form.get('pageno'), '1');
    assert.equal(sent.form.has('engines'), false);
    assert.equal(sent.form.has('safesearch'), false);
    assert.equal(sent.form.has('time_range'), false);
    assert.equal(sent.headers.accept, 'application/json');
    assert.equal(sent.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(sent.headers['user-agent'], UA);
    for (const name of ['x-api-key', 'authorization', 'cookie', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']) {
      assert.equal(sent.headers[name], undefined, name);
    }
  });
});

test('searxng: invalid results are dropped, others kept; at most 60 accepted; long text is cut', async () => {
  await withMock(async (mock) => {
    const many = Array.from({ length: 70 }, (_, i) => ({
      url: `https://example.com/${i}`,
      title: i === 0 ? 'T'.repeat(400) : `Title ${i}`,
      content: 'C'.repeat(800),
      engines: ['duckduckgo'],
      positions: [i + 1],
      score: 99
    }));
    many.splice(3, 0, { content: 'no title or url' } as never);
    mock.onSearch((_req, res) => sendJson(res, 200, { results: many, unresponsive_engines: [] }));
    const result = await provider(mock).search(REQUEST, opts());
    assert.equal(result.candidates.length, 60);
    assert.equal(result.candidates[0].title.length, 300);
    assert.equal(result.candidates[0].snippet.length, 500);
    assert.ok(!('score' in result.candidates[0]));
  });
});

test('searxng: error table', async () => {
  await withMock(async (mock) => {
    const p = provider(mock);
    const cases: Array<[string, (res: import('node:http').ServerResponse) => void, string]> = [
      ['403 HTML', (res) => res.writeHead(403, { 'Content-Type': 'text/html' }).end('<html>forbidden</html>'), 'json_disabled'],
      ['429', (res) => res.writeHead(429).end(), 'rate_limited'],
      ['400', (res) => sendJson(res, 400, { error: 'bad' }), 'bad_request'],
      ['500', (res) => res.writeHead(500).end(), 'server_error'],
      ['HTML with 200', (res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html></html>'), 'invalid_response'],
      ['truncated JSON', (res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"results": [{"url"'), 'invalid_response'],
      ['results not an array', (res) => sendJson(res, 200, { results: 'nope' }), 'invalid_response'],
      ['302', (res) => res.writeHead(302, { Location: 'https://example.com/' }).end(), 'invalid_response'],
      ['3 MiB body', (res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(`{"results": [], "pad": "${'x'.repeat(3 * 1024 * 1024)}"}`), 'invalid_response']
    ];
    for (const [label, handler, kind] of cases) {
      mock.onSearch((_req, res) => handler(res));
      const before = mock.requests.length;
      await rejectsKind(p.search(REQUEST, opts()), kind);
      assert.equal(mock.requests.length - before, 1, `${label}: no retry`);
    }
  });

  const refused = await refusedUrl();
  await rejectsKind(provider(refused).search(REQUEST, opts()), 'unreachable');

  await withMock(async (mock) => {
    mock.onSearch(() => undefined); // never answers
    const started = Date.now();
    await rejectsKind(provider(mock).search(REQUEST, { signal: new AbortController().signal, deadline: Date.now() + 400 }), 'timeout');
    assert.ok(Date.now() - started < 2_000);
  });
});

test('searxng: one retry for 502/503 only; Retry-After honoured up to 2 s', async () => {
  await withMock(async (mock) => {
    let calls = 0;
    mock.onSearch((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(502).end();
      } else {
        sendJson(res, 200, loadFixture('searxng-general.json'));
      }
    });
    const ok = await provider(mock).search(REQUEST, opts());
    assert.equal(calls, 2);
    assert.ok(ok.candidates.length > 0);

    calls = 0;
    mock.onSearch((_req, res) => {
      calls += 1;
      res.writeHead(503).end();
    });
    await rejectsKind(provider(mock).search(REQUEST, opts()), 'server_error');
    assert.equal(calls, 2, '502/503 twice → one retry then error');

    calls = 0;
    mock.onSearch((_req, res) => {
      calls += 1;
      res.writeHead(503, { 'Retry-After': '1' }).end();
    });
    const started = Date.now();
    await rejectsKind(provider(mock).search(REQUEST, opts()), 'server_error');
    assert.equal(calls, 2);
    assert.ok(Date.now() - started >= 900, 'Retry-After: 1 is honoured');

    calls = 0;
    mock.onSearch((_req, res) => {
      calls += 1;
      res.writeHead(503, { 'Retry-After': '30' }).end();
    });
    const started30 = Date.now();
    await rejectsKind(provider(mock).search(REQUEST, opts()), 'server_error');
    assert.equal(calls, 1, 'Retry-After: 30 is not waited for');
    assert.ok(Date.now() - started30 < 1_000);

    calls = 0;
    mock.onSearch((_req, res) => {
      calls += 1;
      res.writeHead(502).end();
    });
    await rejectsKind(provider(mock).search(REQUEST, { signal: AbortSignal.timeout(5_000), deadline: Date.now() + 900 }), 'server_error');
    assert.equal(calls, 1, 'no retry when the deadline cannot absorb it');
  });
});

test('searxng: probe table', async () => {
  await withMock(async (mock) => {
    const p = provider(mock);
    assert.deepEqual(await p.probe(AbortSignal.timeout(5_000)), { kind: 'ready' });

    mock.onProbe((_req, res) => res.writeHead(403, { 'Content-Type': 'text/html' }).end('<html></html>'));
    assert.deepEqual(await p.probe(AbortSignal.timeout(5_000)), { kind: 'misconfigured', reason: 'json_disabled' });

    mock.onProbe((_req, res) => res.writeHead(400, { 'Content-Type': 'text/html' }).end('<html>other app</html>'));
    assert.deepEqual(await p.probe(AbortSignal.timeout(5_000)), { kind: 'misconfigured', reason: 'unexpected_response' });

    mock.onProbe((_req, res) => sendJson(res, 200, { ok: true }));
    assert.deepEqual(await p.probe(AbortSignal.timeout(5_000)), { kind: 'misconfigured', reason: 'unexpected_response' });

    mock.onProbe((_req, res) => res.writeHead(302, { Location: 'http://example.com/' }).end());
    assert.deepEqual(await p.probe(AbortSignal.timeout(5_000)), { kind: 'misconfigured', reason: 'unexpected_response' });

    mock.onHealth((_req, res) => res.writeHead(500).end());
    assert.deepEqual(await p.probe(AbortSignal.timeout(5_000)), { kind: 'misconfigured', reason: 'unexpected_response' });

    mock.onHealth(() => undefined); // hangs
    const started = Date.now();
    assert.deepEqual(await p.probe(AbortSignal.timeout(10_000)), { kind: 'unavailable', reason: 'timeout' });
    assert.ok(Date.now() - started < 2_500, 'probe has its own 1.5 s timeout');

    assert.equal(
      mock.requests.filter((r) => r.path === '/search' && r.form.has('q')).length,
      0,
      'the probe never sends a query'
    );
  });

  const refused = await refusedUrl();
  assert.deepEqual(await provider(refused).probe(AbortSignal.timeout(5_000)), { kind: 'unavailable', reason: 'unreachable' });
});

test('searxng: describe is cached for 10 minutes; failure throws and does not cache', async () => {
  await withMock(async (mock) => {
    let t = 1_000_000;
    const p = provider(mock, { now: () => t });
    const info = await p.describe(AbortSignal.timeout(5_000));
    assert.equal(info.version, '2026.12.12+24d2ed53d');
    assert.ok(info.engines.length > 0);
    assert.ok(info.engines.every((e) => typeof e.timeRangeSupport === 'boolean'));
    await p.describe(AbortSignal.timeout(5_000));
    assert.equal(mock.requests.filter((r) => r.path === '/config').length, 1);
    t += 10 * 60 * 1000 + 1;
    await p.describe(AbortSignal.timeout(5_000));
    assert.equal(mock.requests.filter((r) => r.path === '/config').length, 2);

    const fresh = provider(mock);
    mock.onConfig((_req, res) => res.writeHead(500).end());
    await rejectsKind(fresh.describe(AbortSignal.timeout(5_000)), 'invalid_response');
  });
});

test('searxng: time_range only when at least half the category engines support it', async () => {
  await withMock(async (mock) => {
    const p = provider(mock);
    await p.search({ ...REQUEST, freshness: 'week' }, opts());
    assert.equal(mock.requests.at(-1)?.form.has('time_range'), false, 'no describe() data yet → never sent');

    await p.describe(AbortSignal.timeout(5_000));
    const general = await p.search({ ...REQUEST, freshness: 'week' }, opts());
    assert.equal(mock.requests.at(-1)?.form.get('time_range'), 'week');
    assert.equal(general.diagnostics.timeRangeApplied, true);

    const it = await p.search({ ...REQUEST, category: 'it', freshness: 'week' }, opts());
    assert.equal(mock.requests.at(-1)?.form.has('time_range'), false);
    assert.equal(it.diagnostics.timeRangeApplied, false);
  });
});

test('searxng: an abort signal cancels an in-flight search', async () => {
  await withMock(async (mock) => {
    mock.onSearch(() => undefined);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('cancelled by caller')), 100);
    const started = Date.now();
    await assert.rejects(provider(mock).search(REQUEST, { signal: controller.signal, deadline: Date.now() + 8_000 }), /cancelled by caller/);
    assert.ok(Date.now() - started < 1_000);
  });
});

test('searxng: the privacy guard refuses before any request is sent', async () => {
  await withMock(async (mock) => {
    const p = provider(mock, { outboundSecrets: ['synthetic-secret-abcdef'] });
    await rejectsKind(p.search({ ...REQUEST, query: 'why synthetic-secret-abcdef' }, opts()), 'privacy_refused');
    await rejectsKind(p.search({ ...REQUEST, query: 'http://10.1.2.3/admin' }, opts()), 'privacy_refused');
    assert.equal(mock.requests.length, 0);
  });
});

test('searxng: engine failure messages map to reasons', () => {
  assert.equal(mapEngineReason('Suspended: access denied'), 'access_denied');
  assert.equal(mapEngineReason('CAPTCHA'), 'captcha');
  assert.equal(mapEngineReason('too many requests'), 'rate_limited');
  assert.equal(mapEngineReason('timeout'), 'timeout');
  assert.equal(mapEngineReason('HTTP connection error'), 'connection_error');
  assert.equal(mapEngineReason('HTTP error'), 'http_error');
  assert.equal(mapEngineReason('parsing error'), 'parse_error');
  assert.equal(mapEngineReason('unexpected crash'), 'crash');
  assert.equal(mapEngineReason('something new'), 'other');
});

test('searxng: a connection reset is retried once', async () => {
  await withMock(async (mock) => {
    let calls = 0;
    mock.onSearch((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.socket?.destroy();
      } else {
        sendJson(res, 200, loadFixture('searxng-general.json'));
      }
    });
    const result = await provider(mock).search(REQUEST, opts());
    assert.equal(calls, 2);
    assert.ok(result.candidates.length > 0);
  });
});
