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
    defaultOutputChars: 15_000,
    maxOutputChars: 50_000,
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
    assert.equal(result.structuredContent?.ok, true);
    assert.equal(result.structuredContent?.content, result.content[0]?.text);
    assert.equal(result.structuredContent?.metadata.url, `${contentBaseUrl}/article`);
    assert.equal(result.structuredContent?.metadata.finalUrl, `${contentBaseUrl}/article`);
    assert.equal(result.structuredContent?.metadata.statusCode, 200);
    assert.equal(result.structuredContent?.metadata.contentType, 'text/html; charset=utf-8');
    assert.equal(result.structuredContent?.metadata.contentKind, 'html');
    assert.equal(result.structuredContent?.metadata.title, 'Example Article');
    assert.equal(result.structuredContent?.metadata.markdownChars, result.content[0]?.text.length ?? 0);
    assert.equal(
      result.structuredContent?.metadata.estimatedTokens,
      Math.ceil((result.content[0]?.text.length ?? 0) / 4)
    );
    assert.equal((result.structuredContent?.metadata.contentBytes ?? 0) > 0, true);
    assert.match(result.structuredContent?.metadata.fetchedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(result.structuredContent?.pagination, undefined);
  } finally {
    await Promise.all([stopHttpServer(server), stopHttpServer(contentServer)]);
  }
});

test('tools/call auto-chunks large pages and allows requesting later chunks', async () => {
  const { server: contentServer, baseUrl: contentBaseUrl } = await startHttpServer((req, res) => {
    if (req.url === '/large') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(
          '<html><head><title>Large Doc</title></head><body><main>' +
            '<p>Alpha alpha alpha alpha alpha alpha alpha alpha.</p>'.repeat(4) +
            '<p>Beta beta beta beta beta beta beta beta.</p>'.repeat(4) +
            '</main></body></html>'
        );
      return;
    }

    res.writeHead(404).end();
  });

  const { server, baseUrl } = await startAppServer(
    createTestConfig({
      defaultOutputChars: 80,
      maxOutputChars: 120
    })
  );

  try {
    const first = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'web_fetch',
        arguments: {
          url: `${contentBaseUrl}/large`
        }
      },
      id: 20
    });

    assert.equal(first.response.status, 200);
    const firstResult = first.json.result as {
      content: Array<{ type: string; text: string }>;
      structuredContent?: {
        ok: boolean;
        content: string;
        pagination?: {
          chunk: number;
          chunkSize: number;
          totalChunks: number;
          hasNext: boolean;
          hasPrevious: boolean;
        };
      };
      isError?: boolean;
    };
    assert.equal(firstResult.isError, undefined);
    assert.equal(firstResult.structuredContent?.ok, true);
    assert.equal(firstResult.structuredContent?.pagination?.chunk, 0);
    assert.equal(firstResult.structuredContent?.pagination?.chunkSize, 80);
    assert.equal(firstResult.structuredContent?.pagination?.hasNext, true);
    assert.equal(firstResult.structuredContent?.pagination?.hasPrevious, false);
    assert.ok((firstResult.structuredContent?.pagination?.totalChunks ?? 0) > 1);
    assert.equal(firstResult.content[0]?.text.length <= 80, true);

    const second = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'web_fetch',
        arguments: {
          url: `${contentBaseUrl}/large`,
          chunk: 1
        }
      },
      id: 21
    });

    assert.equal(second.response.status, 200);
    const secondResult = second.json.result as {
      content: Array<{ type: string; text: string }>;
      structuredContent?: {
        pagination?: {
          chunk: number;
          hasPrevious: boolean;
        };
      };
      isError?: boolean;
    };
    assert.equal(secondResult.isError, undefined);
    assert.equal(secondResult.structuredContent?.pagination?.chunk, 1);
    assert.equal(secondResult.structuredContent?.pagination?.hasPrevious, true);
    assert.notEqual(secondResult.content[0]?.text, firstResult.content[0]?.text);
  } finally {
    await Promise.all([stopHttpServer(server), stopHttpServer(contentServer)]);
  }
});

test('tools/call supports selector extraction and link stripping', async () => {
  const { server: contentServer, baseUrl: contentBaseUrl } = await startHttpServer((req, res) => {
    if (req.url === '/selector') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(`<!doctype html>
          <html>
            <head><title>Selector Test</title></head>
            <body>
              <nav><a href="/skip">Skip</a></nav>
              <main>
                <section id="target">
                  <h2>Target</h2>
                  <p>Read the <a href="/docs">docs</a>.</p>
                </section>
              </main>
            </body>
          </html>`);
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
          url: `${contentBaseUrl}/selector`,
          selector: '#target',
          includeLinks: false
        }
      },
      id: 22
    });

    assert.equal(response.status, 200);
    const result = json.result as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    assert.equal(result.isError, undefined);
    assert.match(result.content[0]?.text ?? '', /## Target/);
    assert.match(result.content[0]?.text ?? '', /Read the docs\./);
    assert.doesNotMatch(result.content[0]?.text ?? '', /\[docs\]/);
    assert.doesNotMatch(result.content[0]?.text ?? '', /Skip/);
  } finally {
    await Promise.all([stopHttpServer(server), stopHttpServer(contentServer)]);
  }
});

test('tools/call returns typed HTTP errors in structured content', async () => {
  const { server: contentServer, baseUrl: contentBaseUrl } = await startHttpServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('missing');
  });

  const { server, baseUrl } = await startAppServer(createTestConfig());

  try {
    const { response, json } = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'web_fetch',
        arguments: {
          url: contentBaseUrl
        }
      },
      id: 23
    });

    assert.equal(response.status, 200);
    const result = json.result as {
      content: Array<{ type: string; text: string }>;
      structuredContent?: {
        ok: boolean;
        error: {
          type: string;
          message: string;
          statusCode?: number;
        };
      };
      isError?: boolean;
    };
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.ok, false);
    assert.equal(result.structuredContent?.error.type, 'HTTP_ERROR');
    assert.equal(result.structuredContent?.error.statusCode, 404);
    assert.match(result.content[0]?.text ?? '', /HTTP 404/);
  } finally {
    await Promise.all([stopHttpServer(server), stopHttpServer(contentServer)]);
  }
});

test('tools/call rejects selector misses with a typed error', async () => {
  const { server: contentServer, baseUrl: contentBaseUrl } = await startHttpServer((_req, res) => {
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end('<html><body><main><p>No matching selector here.</p></main></body></html>');
  });

  const { server, baseUrl } = await startAppServer(createTestConfig());

  try {
    const { response, json } = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'web_fetch',
        arguments: {
          url: contentBaseUrl,
          selector: '#missing'
        }
      },
      id: 24
    });

    assert.equal(response.status, 200);
    const result = json.result as {
      structuredContent?: {
        error: {
          type: string;
        };
      };
      isError?: boolean;
    };
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.error.type, 'SELECTOR_NOT_FOUND');
  } finally {
    await Promise.all([stopHttpServer(server), stopHttpServer(contentServer)]);
  }
});

test('tools/call validation rejects timeoutMs larger than the server maximum', async () => {
  const config = createTestConfig({ requestTimeoutMs: 1_000 });
  const { server, baseUrl } = await startAppServer(config);

  try {
    const { response, json } = await postJson(baseUrl, '/mcp', {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'web_fetch',
        arguments: {
          url: 'https://example.com',
          timeoutMs: 2_000
        }
      },
      id: 25
    });

    assert.equal(response.status, 200);
    const result = json.result as {
      content: Array<{ text: string }>;
      isError?: boolean;
      structuredContent?: unknown;
    };
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.match(result.content[0]?.text ?? '', /Input validation error/);
    assert.match(result.content[0]?.text ?? '', /timeoutMs/);
  } finally {
    await stopHttpServer(server);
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
