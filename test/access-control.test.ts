import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { apiKeyMatches, createApp } from '../src/app.js';
import { isLoopbackHost, loadConfig, type AppConfig } from '../src/config.js';
import { createLogger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

const GOOD_KEY = 'a'.repeat(15) + 'bcdefghijklmnop'; // 30 characters

test('loadConfig refuses a network-facing HOST without an API key, including the default HOST', () => {
  for (const host of [undefined, '0.0.0.0', '::', '192.168.1.136', 'my-laptop.local']) {
    assert.throws(() => loadConfig({ HOST: host }), /API_KEY is required/, String(host));
    assert.throws(() => loadConfig({ HOST: host, API_KEY: '   ' }), /API_KEY is required/, String(host));
  }
});

test('loadConfig allows no API key only on loopback', () => {
  for (const host of ['127.0.0.1', '127.0.0.2', 'localhost', '::1', '[::1]']) {
    assert.equal(loadConfig({ HOST: host }).apiKey, undefined, host);
  }
});

test('loadConfig rejects short and placeholder API keys on any HOST', () => {
  for (const host of ['0.0.0.0', '127.0.0.1']) {
    assert.throws(() => loadConfig({ HOST: host, API_KEY: 'short' }), /at least 16 characters/);
    assert.throws(() => loadConfig({ HOST: host, API_KEY: 'your-secure-random-api-key-here' }), /at least 16 characters/);
  }
});

test('loadConfig accepts the owner setup: HOST=0.0.0.0 with a long random API key', () => {
  const config = loadConfig({ HOST: '0.0.0.0', PORT: '3001', API_KEY: GOOD_KEY });
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.port, 3001);
  assert.equal(config.apiKey, GOOD_KEY);
});

test('isLoopbackHost', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('LOCALHOST'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('::'), false);
  assert.equal(isLoopbackHost('127.example.com'), false);
  assert.equal(isLoopbackHost('192.168.1.10'), false);
});

test('apiKeyMatches compares exactly', () => {
  assert.equal(apiKeyMatches(GOOD_KEY, GOOD_KEY), true);
  assert.equal(apiKeyMatches(undefined, GOOD_KEY), false);
  assert.equal(apiKeyMatches('', GOOD_KEY), false);
  assert.equal(apiKeyMatches(GOOD_KEY.slice(0, -1), GOOD_KEY), false);
  assert.equal(apiKeyMatches(`${GOOD_KEY}x`, GOOD_KEY), false);
  assert.equal(apiKeyMatches(GOOD_KEY.toUpperCase(), GOOD_KEY), false);
});

function appConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    logLevel: 'error',
    requestTimeoutMs: 5_000,
    maxFetchBytes: 128_000,
    maxDownloadBytes: 1_000_000,
    resourceStoreDir: path.join(os.tmpdir(), `web-fetch-mcp-auth-${randomUUID()}`),
    resourceTtlMs: 60_000,
    maxRedirects: 3,
    defaultOutputChars: 15_000,
    maxOutputChars: 50_000,
    userAgent: 'test-agent',
    rateLimitWindowMs: 60_000,
    rateLimitMax: 60,
    apiKey: GOOD_KEY,
    hfToken: undefined,
    publicBaseUrl: undefined,
    corsOrigins: [],
    allowedHosts: [],
    serverName: 'web-fetch-mcp',
    serverVersion: '1.0.0',
    ...overrides
  };
}

async function listTools(baseUrl: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  });
}

test('MCP and downloads routes require the exact API key', async () => {
  const { server, baseUrl } = await startHttpServer(createApp(appConfig(), { logger: createLogger('error') }));
  try {
    assert.equal((await listTools(baseUrl)).status, 401);
    assert.equal((await listTools(baseUrl, { 'X-API-Key': '' })).status, 401);
    assert.equal((await listTools(baseUrl, { 'X-API-Key': 'wrong' })).status, 401);
    assert.equal((await listTools(baseUrl, { 'X-API-Key': GOOD_KEY.slice(0, -1) })).status, 401);
    assert.equal((await listTools(baseUrl, { Authorization: `Bearer ${GOOD_KEY}` })).status, 401);
    assert.equal((await listTools(baseUrl, { 'X-API-Key': GOOD_KEY })).status, 200);

    const resourceId = 'a'.repeat(64);
    assert.equal((await fetch(`${baseUrl}/downloads/${resourceId}`)).status, 401);
    assert.equal(
      (await fetch(`${baseUrl}/downloads/${resourceId}?expires=9999999999&signature=forged`)).status,
      401
    );
  } finally {
    await stopHttpServer(server);
  }
});

test('rate limiting keys on the connection address and ignores a spoofed X-Forwarded-For', async () => {
  const { server, baseUrl } = await startHttpServer(
    createApp(appConfig({ rateLimitMax: 2 }), { logger: createLogger('error') })
  );
  try {
    const statuses: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const response = await listTools(baseUrl, { 'X-API-Key': GOOD_KEY, 'X-Forwarded-For': `203.0.113.${index}` });
      statuses.push(response.status);
    }

    assert.deepEqual(statuses, [200, 200, 429, 429]);
  } finally {
    await stopHttpServer(server);
  }
});

test('web_fetch rejects an oversized CSS selector before fetching anything', async () => {
  const { server, baseUrl } = await startHttpServer(createApp(appConfig(), { logger: createLogger('error') }));
  try {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'X-API-Key': GOOD_KEY },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'web_fetch', arguments: { url: 'https://example.com/', selector: ':not('.repeat(500) + 'p' + ')'.repeat(500) } }
      })
    });
    const json = (await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.equal(json.result.isError, true);
    assert.match(json.result.content[0]?.text ?? '', /Input validation error/);
  } finally {
    await stopHttpServer(server);
  }
});
