import test from 'node:test';
import assert from 'node:assert/strict';

import { createSearchServices } from '../src/search/web-search.js';
import { searchTestConfig, startSearchApp } from './search-app-helpers.js';
import { fakeClock, silentLogger, startMockSearxng } from './search-helpers.js';

const KEY = 'k'.repeat(32);

async function getJson(baseUrl: string, path: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}${path}`, { headers });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

test('health/search: requires the API key when one is configured; /health is unchanged and open', async () => {
  const mock = await startMockSearxng();
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin, API_KEY: KEY }, { apiKey: KEY });
  const app = await startSearchApp(config, createSearchServices(config, silentLogger, { now: fakeClock().now }));
  try {
    assert.equal((await getJson(app.baseUrl, '/health/search')).status, 401);
    assert.equal((await getJson(app.baseUrl, '/health/search', { 'X-API-Key': 'wrong' })).status, 401);
    const ok = await getJson(app.baseUrl, '/health/search', { 'X-API-Key': KEY });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.state, 'ready');

    const health = await getJson(app.baseUrl, '/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, { status: 'ok', name: 'web-fetch-mcp', version: '1.0.0' });
  } finally {
    await app.stop();
    await mock.close();
  }
});

test('health/search: body in each state', async () => {
  // disabled (flag off) and disabled with a reason
  for (const [env, reason] of [
    [{ WEB_SEARCH_ENABLED: 'false' }, null],
    [{ SEARXNG_BASE_URL: 'http://example.com' }, 'SEARXNG_BASE_URL: host must be localhost, 127.0.0.0/8 or [::1]']
  ] as const) {
    const app = await startSearchApp(searchTestConfig(env));
    try {
      const { status, body } = await getJson(app.baseUrl, '/health/search');
      assert.equal(status, 200);
      assert.deepEqual(body, { enabled: false, state: 'disabled', reason });
    } finally {
      await app.stop();
    }
  }

  const mock = await startMockSearxng();
  const clock = fakeClock();
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  const search = createSearchServices(config, silentLogger, { now: clock.now });
  const app = await startSearchApp(config, search);
  try {
    assert.deepEqual(search.readiness?.current(), { kind: 'starting' });

    const ready = (await getJson(app.baseUrl, '/health/search')).body;
    assert.equal(ready.enabled, true);
    assert.equal(ready.state, 'ready');
    assert.equal(ready.reason, null);
    assert.equal(ready.lastProbeAt, new Date(clock.now()).toISOString());
    assert.deepEqual(ready.provider, { name: 'searxng', version: '2026.12.12+24d2ed53d', engines: 13 });
    assert.deepEqual(ready.reranker, { configured: 'lexical', loaded: false, lastFallback: null });
    assert.equal(typeof ready.rssMb, 'number');
    assert.doesNotMatch(JSON.stringify(ready), /127\.0\.0\.1|http:/, 'no URL in the body');

    mock.onProbe((_req, res) => res.writeHead(403).end());
    clock.advance(30_000);
    const misconfigured = (await getJson(app.baseUrl, '/health/search')).body;
    assert.equal(misconfigured.state, 'misconfigured');
    assert.equal(misconfigured.reason, 'json_disabled');
    assert.equal(misconfigured.provider, undefined);

    mock.setDown(true);
    clock.advance(5_000);
    const unavailable = (await getJson(app.baseUrl, '/health/search')).body;
    assert.equal(unavailable.state, 'unavailable');
    assert.equal(unavailable.reason, 'unreachable');
  } finally {
    await app.stop();
    await mock.close();
  }
});
