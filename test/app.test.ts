import test from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';

import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { createWebFetchService } from '../src/services/web-fetch.js';
import { createLogger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

function createTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    logLevel: 'error',
    requestTimeoutMs: 5_000,
    maxFetchBytes: 128_000,
    maxRedirects: 3,
    userAgent: 'test-agent',
    rateLimitWindowMs: 60_000,
    rateLimitMax: 60,
    apiKey: undefined,
    corsOrigins: [],
    allowedHosts: [],
    serverName: 'web-fetch-mcp',
    serverVersion: '1.0.0',
    ...overrides
  };
}

async function startAppServer(config: AppConfig, webFetch = createWebFetchService(config, createLogger('error'), { allowPrivateHosts: true })) {
  const app = createApp(config, {
    logger: createLogger('error'),
    webFetch
  });

  return startHttpServer(app);
}

async function postJson(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...headers
    },
    body: JSON.stringify(body)
  });

  return {
    response,
    json: (await response.json()) as Record<string, unknown>
  };
}

test('health endpoint reports service metadata', async () => {
  const { server, baseUrl } = await startAppServer(createTestConfig());

  try {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: 'ok',
      name: 'web-fetch-mcp',
      version: '1.0.0'
    });
  } finally {
    await stopHttpServer(server);
  }
});

test('tools/list returns the web_fetch tool', async () => {
  const { server, baseUrl } = await startAppServer(createTestConfig());

  try {
    const { response, json } = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/list',
      params: {},
      id: 1
    });

    assert.equal(response.status, 200);
    assert.equal(json.jsonrpc, '2.0');
    const result = json.result as { tools: Array<{ name: string }> };
    assert.ok(result.tools.some((tool) => tool.name === 'web_fetch'));
  } finally {
    await stopHttpServer(server);
  }
});

test('tools/call fetches a page and returns markdown text', async () => {
  const { server: contentServer, baseUrl: contentBaseUrl } = await startHttpServer((req, res) => {
    if (req.url === '/article') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end('<html><head><title>Example Article</title></head><body><main><h1>Intro</h1><p>Hello world.</p></main></body></html>');
      return;
    }

    res.writeHead(404).end();
  });

  const { server, baseUrl } = await startAppServer(createTestConfig());

  try {
    const { response, json } = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'web_fetch',
        arguments: {
          url: `${contentBaseUrl}/article`
        }
      },
      id: 2
    });

    assert.equal(response.status, 200);
    assert.equal(json.jsonrpc, '2.0');
    const result = json.result as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    assert.equal(result.isError, undefined);
    assert.equal(result.content[0]?.type, 'text');
    assert.match(result.content[0]?.text ?? '', /^# Example Article/m);
    assert.match(result.content[0]?.text ?? '', /Hello world\./);
  } finally {
    await Promise.all([stopHttpServer(server), stopHttpServer(contentServer)]);
  }
});

test('API key protection rejects unauthorized MCP requests', async () => {
  const config = createTestConfig({ apiKey: 'secret-key' });
  const { server, baseUrl } = await startAppServer(config);

  try {
    const { response, json } = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/list',
      params: {},
      id: 3
    });

    assert.equal(response.status, 401);
    assert.deepEqual(json, { error: 'Unauthorized' });
  } finally {
    await stopHttpServer(server);
  }
});

test('rate limiting returns 429 after the configured request budget is exhausted', async () => {
  const config = createTestConfig({
    rateLimitMax: 1,
    rateLimitWindowMs: 60_000
  });
  const { server, baseUrl } = await startAppServer(config);

  try {
    const first = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/list',
      params: {},
      id: 4
    });
    assert.equal(first.response.status, 200);

    const second = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/list',
      params: {},
      id: 5
    });
    assert.equal(second.response.status, 429);
    assert.deepEqual(second.json, { error: 'Too Many Requests' });
  } finally {
    await stopHttpServer(server);
  }
});
