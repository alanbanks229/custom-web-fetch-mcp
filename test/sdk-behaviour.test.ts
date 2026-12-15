/**
 * Pins down MCP SDK behaviours the server relies on, so an SDK upgrade that
 * changes them fails here instead of in a client.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';

import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { createLogger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

const config: AppConfig = {
  host: '127.0.0.1',
  port: 0,
  logLevel: 'error',
  requestTimeoutMs: 5_000,
  maxFetchBytes: 128_000,
  maxDownloadBytes: 1_000_000,
  resourceStoreDir: '/nonexistent-web-fetch-mcp-test-store',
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
  serverVersion: '1.0.0'
};

async function callTool(baseUrl: string, name: string, args: unknown, signal?: AbortSignal) {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    signal
  });
  const json = (await response.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: unknown };
  };
  return json.result;
}

/** Mirrors the per-request server/transport pattern in src/app.ts with a test-local McpServer. */
async function startTestMcpServer(register: (server: McpServer) => void) {
  const app = createMcpExpressApp({ host: '127.0.0.1' });
  app.post('/mcp', async (req, res) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = new McpServer({ name: 'sdk-behaviour', version: '0.0.0' });
    register(server);
    res.once('close', () => {
      void Promise.allSettled([transport.close(), server.close()]);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  return startHttpServer(app);
}

test('SDK: calling an unregistered tool yields an isError result', async () => {
  const { server, baseUrl } = await startHttpServer(createApp(config, { logger: createLogger('error') }));
  try {
    const result = await callTool(baseUrl, 'no_such_tool', {});
    assert.equal(result?.isError, true);
    assert.match(result?.content?.[0]?.text ?? '', /Tool .+ not found/);
  } finally {
    await stopHttpServer(server);
  }
});

test('SDK: invalid tool arguments yield an isError input-validation result', async () => {
  const { server, baseUrl } = await startHttpServer(createApp(config, { logger: createLogger('error') }));
  try {
    const result = await callTool(baseUrl, 'web_fetch', { url: 123 });
    assert.equal(result?.isError, true);
    assert.match(result?.content?.[0]?.text ?? '', /Input validation error/);
  } finally {
    await stopHttpServer(server);
  }
});

test('SDK: a tool with an outputSchema may return isError without structuredContent', async () => {
  const { server, baseUrl } = await startTestMcpServer((mcp) => {
    mcp.registerTool(
      'fails',
      { inputSchema: {}, outputSchema: { ok: z.literal(true) } },
      async () => ({ isError: true, content: [{ type: 'text', text: 'deliberate failure' }] })
    );
  });
  try {
    const result = await callTool(baseUrl, 'fails', {});
    assert.equal(result?.isError, true);
    assert.equal(result?.content?.[0]?.text, 'deliberate failure');
  } finally {
    await stopHttpServer(server);
  }
});

test('SDK: a handler signal aborts soon after the HTTP client disconnects', async () => {
  let resolveAborted!: (at: number) => void;
  const aborted = new Promise<number>((resolve) => {
    resolveAborted = resolve;
  });
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  const { server, baseUrl } = await startTestMcpServer((mcp) => {
    mcp.registerTool('slow', { inputSchema: {} }, async (_args, extra) => {
      resolveStarted();
      await new Promise<void>((resolve) => {
        extra.signal.addEventListener('abort', () => {
          resolveAborted(Date.now());
          resolve();
        });
        setTimeout(resolve, 5_000).unref();
      });
      return { content: [{ type: 'text', text: 'done' }] };
    });
  });

  try {
    const controller = new AbortController();
    const call = callTool(baseUrl, 'slow', {}, controller.signal).catch(() => undefined);
    await started;
    const abortedAt = Date.now();
    controller.abort();
    await call;
    const observedAt = await Promise.race([aborted, new Promise<number>((resolve) => setTimeout(() => resolve(-1), 1_000))]);
    assert.notEqual(observedAt, -1, 'handler signal did not abort within 1 s');
    assert.ok(observedAt - abortedAt < 1_000);
  } finally {
    await stopHttpServer(server);
  }
});
