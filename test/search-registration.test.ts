import test from 'node:test';
import assert from 'node:assert/strict';

import { createSearchServices } from '../src/search/web-search.js';
import { ALL_TOOLS, EXISTING_TOOLS, callTool, listTools, rpc, searchTestConfig, startSearchApp } from './search-app-helpers.js';
import { fakeClock, silentLogger, startMockSearxng } from './search-helpers.js';

async function existingToolsCallable(baseUrl: string): Promise<void> {
  for (const [name, args] of [
    ['web_fetch', { url: 'http://127.0.0.1:9/' }],
    ['web_download_read', { resourceId: 'f'.repeat(64) }],
    ['web_download', { url: 'http://127.0.0.1:9/file.bin' }]
  ] as const) {
    const result = await callTool(baseUrl, name, args);
    const text = result.content?.[0]?.text ?? '';
    assert.doesNotMatch(text, /not found/i, `${name} must stay registered`);
    assert.doesNotMatch(text, /Input validation error/, `${name} input must still be accepted`);
  }
}

async function initialize(baseUrl: string): Promise<void> {
  const { json } = await rpc(baseUrl, {
    jsonrpc: '2.0',
    id: 99,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
  });
  assert.equal(json.result.serverInfo.name, 'web-fetch-mcp');
}

test('registration: search disabled → three tools; calling web_search is "not found"', async () => {
  const app = await startSearchApp(searchTestConfig({ WEB_SEARCH_ENABLED: 'false' }));
  try {
    await initialize(app.baseUrl);
    assert.deepEqual(await listTools(app.baseUrl), EXISTING_TOOLS);
    const result = await callTool(app.baseUrl, 'web_search', { query: 'x' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Tool web_search not found/);
    await existingToolsCallable(app.baseUrl);
  } finally {
    await app.stop();
  }
});

test('registration: full lifecycle without a restart (not ready → ready → backend fails → recovers)', async () => {
  const mock = await startMockSearxng();
  const clock = fakeClock();
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  // The identical-query cache is off: this test repeats one query across backend outages on purpose.
  const search = createSearchServices(config, silentLogger, { now: clock.now, searxngCache: null });
  const app = await startSearchApp(config, search);
  try {
    // Backend down from the start.
    mock.setDown(true);
    await initialize(app.baseUrl);
    assert.deepEqual(await listTools(app.baseUrl), EXISTING_TOOLS);
    const started = Date.now();
    const unavailable = await callTool(app.baseUrl, 'web_search', { query: 'node fs readFile', mode: 'discovery' });
    assert.ok(Date.now() - started < 2_000, 'SEARCH_UNAVAILABLE in under 2 s');
    assert.equal(unavailable.isError, true);
    assert.equal(unavailable.structuredContent, undefined);
    assert.deepEqual(JSON.parse(unavailable.content[0].text), {
      ok: false,
      error: {
        type: 'SEARCH_UNAVAILABLE',
        message: 'Search backend is not available (unreachable).',
        retryable: true,
        details: { state: 'unavailable', reason: 'unreachable' }
      }
    });
    await existingToolsCallable(app.baseUrl);

    // Backend comes up: after the 5 s not-ready TTL the next listing shows four tools.
    mock.setDown(false);
    clock.advance(5_000);
    await initialize(app.baseUrl);
    assert.deepEqual(await listTools(app.baseUrl), ALL_TOOLS);
    const ok = await callTool(app.baseUrl, 'web_search', { query: 'node fs readFile', mode: 'discovery' });
    assert.equal(ok.isError, undefined);
    assert.equal(ok.structuredContent.ok, true);
    assert.ok(ok.structuredContent.sources.length > 0);
    await existingToolsCallable(app.baseUrl);

    // Backend fails after the client listed tools: typed error, quickly.
    mock.setDown(true);
    const failed = await callTool(app.baseUrl, 'web_search', { query: 'node fs readFile', mode: 'discovery' });
    assert.equal(JSON.parse(failed.content[0].text).error.type, 'SEARCH_UNAVAILABLE');
    assert.deepEqual(await listTools(app.baseUrl), EXISTING_TOOLS, 'the failure expired the cache, so the next listing re-probes');

    // Recovery, still no restart.
    mock.setDown(false);
    clock.advance(5_000);
    assert.deepEqual(await listTools(app.baseUrl), ALL_TOOLS);
    const again = await callTool(app.baseUrl, 'web_search', { query: 'node fs readFile', mode: 'discovery' });
    assert.equal(again.structuredContent.ok, true);
  } finally {
    await app.stop();
    await mock.close();
  }
});

test('registration: a batch with tools/list and tools/call follows the tools/list rule', async () => {
  const mock = await startMockSearxng();
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  const app = await startSearchApp(config, createSearchServices(config, silentLogger, { now: fakeClock().now }));
  try {
    mock.setDown(true);
    const { json } = await rpc(app.baseUrl, [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'web_search', arguments: { query: 'x' } } }
    ]);
    const list = json.find((m: any) => m.id === 1);
    const call = json.find((m: any) => m.id === 2);
    assert.deepEqual(list.result.tools.map((t: any) => t.name).sort(), EXISTING_TOOLS);
    assert.match(call.result.content[0].text, /Tool web_search not found/);
  } finally {
    await app.stop();
    await mock.close();
  }
});

test('registration: misconfigured backend (JSON off) → three tools listed, typed error on call', async () => {
  const mock = await startMockSearxng();
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  const app = await startSearchApp(config, createSearchServices(config, silentLogger, { now: fakeClock().now }));
  try {
    mock.onProbe((_req, res) => res.writeHead(403, { 'Content-Type': 'text/html' }).end('<html></html>'));
    assert.deepEqual(await listTools(app.baseUrl), EXISTING_TOOLS);
    const result = await callTool(app.baseUrl, 'web_search', { query: 'x', mode: 'discovery' });
    assert.deepEqual(JSON.parse(result.content[0].text).error.details, { state: 'misconfigured', reason: 'json_disabled' });
    await existingToolsCallable(app.baseUrl);
  } finally {
    await app.stop();
    await mock.close();
  }
});
