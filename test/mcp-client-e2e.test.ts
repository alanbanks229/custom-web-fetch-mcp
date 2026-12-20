import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createApp, createAppResourceStore } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { createDownloadService } from '../src/services/downloader.js';
import { createWebFetchService } from '../src/services/web-fetch.js';
import { webSearchOutputSchema } from '../src/search/contract.js';
import { createSearchServices } from '../src/search/web-search.js';
import { createLogger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';
import { searchTestConfig } from './search-app-helpers.js';
import { sendJson, silentLogger, startFixtureSite, startMockSearxng } from './search-helpers.js';

/**
 * M7-T3 contract: the real MCP SDK client (Streamable HTTP) against the real app. web_search runs on
 * mocks; web_fetch, web_download and web_download_read are exercised against a loopback page through
 * their test seams (allowPrivateHosts on for those services only), as their own suites do.
 */

const API_KEY = 'K'.repeat(40);

async function start(options: { search: boolean }) {
  const resourceDir = mkdtempSync(path.join(os.tmpdir(), 'wfm-client-e2e-'));
  const site = await startFixtureSite();
  const mock = await startMockSearxng();
  const page = site.set('docs.fixture.example', '/probe', { kind: 'ok' });
  mock.onSearch((_req, res) =>
    sendJson(res, 200, {
      results: [0, 1, 2].map((i) => ({ url: i === 0 ? page : `https://r${i}.fixture.example/p`, title: `Readiness probes ${i}`, content: 'readiness probe', engines: ['bing'], positions: [i + 1] })),
      unresponsive_engines: []
    })
  );
  const env = options.search ? { SEARXNG_BASE_URL: mock.baseUrl.origin } : { WEB_SEARCH_ENABLED: 'false' };
  const config: AppConfig = searchTestConfig(env, { apiKey: API_KEY, resourceStoreDir: resourceDir });

  // A loopback origin with a page and a small file for the three original tools.
  const { server: origin, baseUrl: originUrl } = await startHttpServer((req, res) => {
    if (req.url === '/file.json') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ siblings: ['a', 'b'] }));
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><head><title>Origin page</title></head><body><main><h1>Origin</h1><p>Hello from the loopback origin.</p></main></body></html>');
  });

  const logger = createLogger('error');
  const store = createAppResourceStore(config);
  const search = options.search ? createSearchServices(config, silentLogger, { documentService: site.documentService(), searxngEngineUsage: null }) : undefined;
  const app = createApp(config, {
    logger,
    webFetch: createWebFetchService(config, logger, { allowPrivateHosts: true }),
    resourceStore: store,
    download: createDownloadService(config, logger, store, { allowPrivateHosts: true }),
    ...(search ? { search } : {})
  });
  const { server, baseUrl } = await startHttpServer(app);
  const client = new Client({ name: 'e2e-test-client', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { 'X-API-Key': API_KEY } } }));
  return {
    client,
    originUrl,
    stop: async () => {
      await client.close();
      search?.close();
      server.closeAllConnections();
      await stopHttpServer(server);
      origin.closeAllConnections();
      await stopHttpServer(origin);
      await mock.close();
      await site.close();
      rmSync(resourceDir, { recursive: true, force: true });
    }
  };
}

test('mcp client: tools/list, schemas and annotations; web_search result validates against the output schema', async () => {
  const e = await start({ search: true });
  try {
    const { tools } = await e.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['web_download', 'web_download_read', 'web_fetch', 'web_search']);
    const searchTool = tools.find((t) => t.name === 'web_search');
    assert.ok(searchTool?.description && searchTool.description.length > 100);
    assert.equal(searchTool?.annotations?.readOnlyHint, true);
    assert.equal(searchTool?.annotations?.openWorldHint, true);
    // Titles and labels clients show (e.g. Claude Code's /mcp: "read-only", "open-world").
    const meta = (name: string) => {
      const tool = tools.find((t) => t.name === name);
      return { title: tool?.title, readOnly: tool?.annotations?.readOnlyHint, openWorld: tool?.annotations?.openWorldHint };
    };
    assert.deepEqual(meta('web_fetch'), { title: 'Web Fetch', readOnly: true, openWorld: true });
    assert.deepEqual(meta('web_download'), { title: 'Web Download', readOnly: false, openWorld: true });
    assert.deepEqual(meta('web_download_read'), { title: 'Read Downloaded File', readOnly: true, openWorld: false });
    assert.ok(searchTool?.inputSchema.properties && 'query' in searchTool.inputSchema.properties);
    assert.deepEqual(searchTool?.inputSchema.required, ['query']);
    assert.ok(searchTool?.outputSchema, 'structured output is declared');

    const result = await e.client.callTool({ name: 'web_search', arguments: { query: 'readiness probe', mode: 'balanced' } });
    assert.ok(!result.isError, JSON.stringify(result).slice(0, 300));
    assert.ok(webSearchOutputSchema.safeParse(result.structuredContent).success);
    const out = result.structuredContent as any;
    assert.equal(out.contentTrust, 'untrusted_web_content');
    assert.ok(out.sources.length >= 1);
    assert.deepEqual(JSON.parse((result.content as Array<{ text: string }>)[0].text), out);
  } finally {
    await e.stop();
  }
});

test('mcp client: typed errors for bad arguments', async () => {
  const e = await start({ search: true });
  try {
    const bad = await e.client.callTool({ name: 'web_search', arguments: { query: '' } }).catch((error: Error) => ({ isError: true, thrown: error.message }));
    assert.equal(bad.isError, true);
    const domain = await e.client.callTool({ name: 'web_search', arguments: { query: 'x', includeDomains: ['localhost'] } }).catch((error: Error) => ({ isError: true, thrown: error.message }));
    assert.equal(domain.isError, true);
    const fetchBad = await e.client.callTool({ name: 'web_fetch', arguments: { url: 'ftp://example.com/x' } });
    assert.equal(fetchBad.isError, true);
    assert.match(JSON.stringify(fetchBad), /INVALID_URL|UNSAFE_URL|http/);
  } finally {
    await e.stop();
  }
});

test('mcp client regression: web_fetch, web_download and web_download_read work through the SDK client, with and without search', async () => {
  for (const searchEnabled of [true, false]) {
    const e = await start({ search: searchEnabled });
    try {
      const { tools } = await e.client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        searchEnabled ? ['web_download', 'web_download_read', 'web_fetch', 'web_search'] : ['web_download', 'web_download_read', 'web_fetch']
      );

      const fetched = await e.client.callTool({ name: 'web_fetch', arguments: { url: `${e.originUrl}/page` } });
      assert.ok(!fetched.isError, JSON.stringify(fetched).slice(0, 300));
      assert.match(JSON.stringify(fetched.content), /Hello from the loopback origin/);

      const downloaded = await e.client.callTool({ name: 'web_download', arguments: { url: `${e.originUrl}/file.json` } });
      assert.ok(!downloaded.isError, JSON.stringify(downloaded).slice(0, 300));
      const resourceId = (downloaded.structuredContent as { resourceId: string }).resourceId;
      assert.ok(resourceId);

      const read = await e.client.callTool({ name: 'web_download_read', arguments: { resourceId, jsonPointer: '/siblings/1' } });
      assert.ok(!read.isError, JSON.stringify(read).slice(0, 300));
      const text = (read.content as Array<{ text: string }>).map((c) => c.text).join('\n');
      assert.match(text, /"b"|\bb\b/);
      assert.doesNotMatch(text, /"a"/, 'the pointer selected only /siblings/1');
    } finally {
      await e.stop();
    }
  }
});
