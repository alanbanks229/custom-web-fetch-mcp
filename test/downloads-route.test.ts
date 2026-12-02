import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { createDownloadUrl } from '../src/services/download-link.js';
import { createDownloadService } from '../src/services/downloader.js';
import { createResourceStore, type ResourceStore } from '../src/services/resource-store.js';
import { createLogger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

const API_KEY = 'secret-key';

function tempDir(): string {
  return path.join(os.tmpdir(), `web-fetch-mcp-route-${randomUUID()}`);
}

function createTestConfig(directory: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    logLevel: 'error',
    requestTimeoutMs: 5_000,
    maxFetchBytes: 128_000,
    maxDownloadBytes: 1_000_000,
    resourceStoreDir: directory,
    resourceTtlMs: 60_000,
    maxRedirects: 3,
    defaultOutputChars: 15_000,
    maxOutputChars: 50_000,
    userAgent: 'test-agent',
    rateLimitWindowMs: 60_000,
    rateLimitMax: 60,
    apiKey: undefined,
    hfToken: undefined,
    publicBaseUrl: undefined,
    corsOrigins: [],
    allowedHosts: [],
    serverName: 'web-fetch-mcp',
    serverVersion: '1.0.0',
    ...overrides
  };
}

function makeStore(directory: string): ResourceStore {
  return createResourceStore({ directory, ttlMs: 60_000, maxBytes: 1_000_000 });
}

function fixturePayload(): Buffer {
  return Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 31 + 7) % 256));
}

async function storeFixture(store: ResourceStore, payload: Buffer, filename: string | null = 'weights.bin') {
  return store.store(Readable.from([payload]), {
    contentType: 'application/octet-stream',
    filename: filename ?? undefined,
    finalUrl: 'https://cdn.example/weights.bin',
    status: 200
  });
}

async function startApp(config: AppConfig, store: ResourceStore, download = createDownloadService(config, createLogger('error'), store, { allowPrivateHosts: true })) {
  return startHttpServer(createApp(config, { logger: createLogger('error'), resourceStore: store, download }));
}

async function callTool(baseUrl: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...headers
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 1 })
  });

  assert.equal(response.status, 200);
  const json = (await response.json()) as { result: any };
  return json.result as {
    content: Array<{ type: string; text: string }>;
    structuredContent: any;
    isError?: boolean;
  };
}

test('GET /downloads rejects a malformed resourceId before touching the store', async () => {
  const directory = tempDir();
  const calls: string[] = [];
  const untouchable = Object.fromEntries(
    ['store', 'getMetadata', 'readBytes', 'locate', 'sweep'].map((method) => [
      method,
      async () => {
        calls.push(method);
        throw new Error(`store.${method} must not be called`);
      }
    ])
  ) as unknown as ResourceStore;

  const { server, baseUrl } = await startApp(createTestConfig(directory), untouchable);

  try {
    for (const candidate of ['..%2F..%2Fetc%2Fpasswd', 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(64)}.meta.json`]) {
      const response = await fetch(`${baseUrl}/downloads/${candidate}`);
      assert.equal(response.status, 400, candidate);
      const body = (await response.json()) as { error: { type: string } };
      assert.equal(body.error.type, 'PARSE_ERROR');
    }

    assert.deepEqual(calls, []);
  } finally {
    await stopHttpServer(server);
  }
});

test('GET /downloads returns 404 for unknown and expired resources', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const { server, baseUrl } = await startApp(createTestConfig(directory), store);

  try {
    const unknown = await fetch(`${baseUrl}/downloads/${'f'.repeat(64)}`);
    assert.equal(unknown.status, 404);
    assert.equal(((await unknown.json()) as { error: { type: string } }).error.type, 'RESOURCE_NOT_FOUND');

    const stored = await storeFixture(store, fixturePayload());
    const metaPath = path.join(directory, `${stored.resourceId}.meta.json`);
    const metadata = JSON.parse(await fs.readFile(metaPath, 'utf-8'));
    await fs.writeFile(metaPath, JSON.stringify({ ...metadata, expiresAt: new Date(Date.now() - 1).toISOString() }));

    const expired = await fetch(`${baseUrl}/downloads/${stored.resourceId}`);
    assert.equal(expired.status, 404);
  } finally {
    await stopHttpServer(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('GET /downloads accepts the API key header or a valid presigned link, nothing else', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const stored = await storeFixture(store, fixturePayload());
  const { server, baseUrl } = await startApp(createTestConfig(directory, { apiKey: API_KEY }), store);
  const plainUrl = `${baseUrl}/downloads/${stored.resourceId}`;

  try {
    assert.equal((await fetch(plainUrl)).status, 401);
    assert.equal((await fetch(plainUrl, { headers: { 'X-API-Key': 'wrong' } })).status, 401);
    assert.equal((await fetch(plainUrl, { headers: { 'X-API-Key': API_KEY } })).status, 200);

    const signedUrl = createDownloadUrl(baseUrl, stored, API_KEY);
    assert.equal((await fetch(signedUrl)).status, 200);

    const tampered = new URL(signedUrl);
    const signature = tampered.searchParams.get('signature') ?? '';
    tampered.searchParams.set('signature', `${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`);
    assert.equal((await fetch(tampered)).status, 401);

    const expired = createDownloadUrl(baseUrl, { ...stored, expiresAt: new Date(Date.now() - 1_000).toISOString() }, API_KEY);
    assert.equal((await fetch(expired)).status, 401);

    const wrongKey = createDownloadUrl(baseUrl, stored, 'some-other-key');
    assert.equal((await fetch(wrongKey)).status, 401);

    const otherId = new URL(createDownloadUrl(baseUrl, { ...stored, resourceId: 'e'.repeat(64) }, API_KEY));
    otherId.pathname = `/downloads/${stored.resourceId}`;
    assert.equal((await fetch(otherId)).status, 401, 'a signature is bound to its resourceId');
  } finally {
    await stopHttpServer(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('GET /downloads serves the full file with download headers', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const payload = fixturePayload();
  const stored = await storeFixture(store, payload);
  const anonymous = await storeFixture(store, Buffer.from('no name'), null);
  const { server, baseUrl } = await startApp(createTestConfig(directory), store);

  try {
    const response = await fetch(`${baseUrl}/downloads/${stored.resourceId}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('content-length'), String(payload.byteLength));
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="weights.bin"');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('etag'), `"${stored.sha256}"`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);

    const head = await fetch(`${baseUrl}/downloads/${stored.resourceId}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(payload.byteLength));
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    const unnamed = await fetch(`${baseUrl}/downloads/${anonymous.resourceId}`);
    assert.equal(unnamed.headers.get('content-disposition'), `attachment; filename="${anonymous.sha256}"`);
    await unnamed.arrayBuffer();
  } finally {
    await stopHttpServer(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('GET /downloads serves byte ranges so interrupted transfers can resume', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const payload = fixturePayload();
  const size = payload.byteLength;
  const stored = await storeFixture(store, payload);
  const { server, baseUrl } = await startApp(createTestConfig(directory), store);
  const url = `${baseUrl}/downloads/${stored.resourceId}`;

  async function ranged(range: string) {
    const response = await fetch(url, { headers: { Range: range } });
    return { response, body: Buffer.from(await response.arrayBuffer()) };
  }

  try {
    const middle = await ranged('bytes=10-19');
    assert.equal(middle.response.status, 206);
    assert.equal(middle.response.headers.get('content-range'), `bytes 10-19/${size}`);
    assert.equal(middle.response.headers.get('content-length'), '10');
    assert.deepEqual(middle.body, payload.subarray(10, 20));

    const resume = await ranged(`bytes=${size - 100}-`);
    assert.equal(resume.response.status, 206);
    assert.deepEqual(resume.body, payload.subarray(size - 100));

    const suffix = await ranged('bytes=-5');
    assert.equal(suffix.response.status, 206);
    assert.deepEqual(suffix.body, payload.subarray(size - 5));

    const pastEnd = await ranged(`bytes=${size}-`);
    assert.equal(pastEnd.response.status, 416);
    assert.equal(pastEnd.response.headers.get('content-range'), `bytes */${size}`);
  } finally {
    await stopHttpServer(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('web_download caches a file that the returned downloadUrl serves back byte for byte', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const payload = fixturePayload();
  const configJson = JSON.stringify({ architectures: ['GPT2LMHeadModel'], n_layer: 12 });

  const { server: upstream, baseUrl: upstreamUrl } = await startHttpServer((req, res) => {
    switch (req.url) {
      case '/org/repo/resolve/main/model.safetensors':
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) });
        res.end(payload);
        return;
      case '/org/repo/resolve/main/config.json':
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(configJson);
        return;
      default:
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Entry not found');
    }
  });

  const { server, baseUrl } = await startApp(createTestConfig(directory, { apiKey: API_KEY }), store);
  const auth = { 'X-API-Key': API_KEY };

  try {
    const listResponse = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', params: {}, id: 1 })
    });
    const tools = ((await listResponse.json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['web_download', 'web_fetch', 'web_resource_read']);

    const result = await callTool(
      baseUrl,
      'web_download',
      { url: `${upstreamUrl}/org/repo/resolve/main/model.safetensors`, waitSeconds: 10 },
      auth
    );
    assert.equal(result.isError, undefined);

    const download = result.structuredContent;
    assert.equal(download.ok, true);
    assert.equal(download.state, 'complete');
    assert.equal(download.filename, 'model.safetensors');
    assert.equal(download.sha256, createHash('sha256').update(payload).digest('hex'));
    assert.equal(download.size, payload.byteLength);
    assert.ok(download.downloadUrl.startsWith(`${baseUrl}/downloads/${download.resourceId}?`));
    assert.ok(download.saveCommand.includes(`"$HOME/Downloads/model.safetensors" '${download.downloadUrl}'`));
    assert.match(result.content[0]?.text ?? '', /NOT on this machine/);

    // The presigned link needs no API key header: that is what lets the
    // calling agent run saveCommand as-is.
    const fetched = await fetch(download.downloadUrl);
    assert.equal(fetched.status, 200);
    assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), payload);

    const resumed = await fetch(download.downloadUrl, { headers: { Range: 'bytes=1000-' } });
    assert.equal(resumed.status, 206);
    assert.deepEqual(Buffer.from(await resumed.arrayBuffer()), payload.subarray(1000));

    const renamed = await callTool(
      baseUrl,
      'web_download',
      { url: `${upstreamUrl}/org/repo/resolve/main/model.safetensors`, filename: '../my weights.safetensors' },
      auth
    );
    assert.equal(renamed.structuredContent.filename, 'my_weights.safetensors');

    const jsonDownload = await callTool(
      baseUrl,
      'web_download',
      { url: `${upstreamUrl}/org/repo/resolve/main/config.json` },
      auth
    );
    const read = await callTool(
      baseUrl,
      'web_resource_read',
      { resourceId: jsonDownload.structuredContent.resourceId, jsonPointer: '/architectures/0' },
      auth
    );
    assert.equal(read.isError, undefined);
    assert.equal(JSON.parse(read.structuredContent.content), 'GPT2LMHeadModel');
    assert.equal(read.structuredContent.resource.contentType, 'application/json');

    const missing = await callTool(baseUrl, 'web_download', { url: `${upstreamUrl}/org/repo/resolve/main/nope.bin` }, auth);
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent.ok, false);
    assert.equal(missing.structuredContent.error.type, 'HTTP_ERROR');
    assert.equal(missing.structuredContent.error.statusCode, 404);

    const badName = await callTool(baseUrl, 'web_download', { url: `${upstreamUrl}/x.bin`, filename: '..' }, auth);
    assert.equal(badName.isError, true);
    assert.equal(badName.structuredContent.error.type, 'PARSE_ERROR');
  } finally {
    await Promise.all([stopHttpServer(server), stopHttpServer(upstream)]);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('web_download reports an unfinished transfer instead of blocking past waitSeconds', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });

  const { server: upstream, baseUrl: upstreamUrl } = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '8' });
    res.write('1234');
    void released.then(() => res.end('5678'));
  });

  const { server, baseUrl } = await startApp(createTestConfig(directory), store);
  const url = `${upstreamUrl}/model.bin`;

  try {
    const pending = await callTool(baseUrl, 'web_download', { url, waitSeconds: 0 });
    assert.equal(pending.isError, undefined);
    assert.equal(pending.structuredContent.state, 'downloading');
    assert.equal(pending.structuredContent.downloadUrl, undefined);
    assert.match(pending.content[0]?.text ?? '', /call web_download again with the same arguments/);

    release();
    const done = await callTool(baseUrl, 'web_download', { url, waitSeconds: 10 });
    assert.equal(done.structuredContent.state, 'complete');
    assert.equal(done.structuredContent.size, 8);
  } finally {
    release();
    await Promise.all([stopHttpServer(server), stopHttpServer(upstream)]);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('downloadUrl uses PUBLIC_BASE_URL when configured', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const { server: upstream, baseUrl: upstreamUrl } = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('weights');
  });

  const { server, baseUrl } = await startApp(
    createTestConfig(directory, { publicBaseUrl: 'https://mcp.example.com/web-fetch' }),
    store
  );

  try {
    const result = await callTool(baseUrl, 'web_download', { url: `${upstreamUrl}/model.bin` });
    assert.equal(
      result.structuredContent.downloadUrl,
      `https://mcp.example.com/web-fetch/downloads/${result.structuredContent.resourceId}`
    );
  } finally {
    await Promise.all([stopHttpServer(server), stopHttpServer(upstream)]);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
