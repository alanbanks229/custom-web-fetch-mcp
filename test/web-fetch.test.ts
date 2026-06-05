import test from 'node:test';
import assert from 'node:assert/strict';

import type { AppConfig } from '../src/config.js';
import { createWebFetchService } from '../src/services/web-fetch.js';
import { createLogger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

function createServiceConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    logLevel: 'error',
    requestTimeoutMs: 5_000,
    maxFetchBytes: 128_000,
    maxRedirects: 3,
    defaultOutputChars: 80,
    maxOutputChars: 200,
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

test('createWebFetchService keeps fenced code blocks balanced when chunking', async () => {
  const { server, baseUrl } = await startHttpServer((req, res) => {
    if (req.url === '/code') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(`<!doctype html>
          <html>
            <head><title>Code Example</title></head>
            <body>
              <main>
                <h2>Snippet</h2>
                <pre><code class="language-ts">const one = 1;

const two = 2;
const three = 3;
const four = 4;
const five = 5;
const six = 6;
const seven = 7;
const eight = 8;</code></pre>
              </main>
            </body>
          </html>`);
      return;
    }

    res.writeHead(404).end();
  });

  const service = createWebFetchService(createServiceConfig(), createLogger('error'), {
    allowPrivateHosts: true
  });

  try {
    const first = await service({ url: `${baseUrl}/code` });
    assert.ok((first.pagination?.totalChunks ?? 0) > 1);

    const codeChunk = await service({ url: `${baseUrl}/code`, chunk: 1 });
    assert.match(codeChunk.markdown, /^```ts/m);
    assert.match(codeChunk.markdown, /```$/m);
  } finally {
    await stopHttpServer(server);
  }
});
