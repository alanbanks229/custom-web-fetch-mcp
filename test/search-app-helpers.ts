import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { loadSearchConfig } from '../src/search/config.js';
import type { SearchServices } from '../src/search/web-search.js';
import { startHttpServer, stopHttpServer } from './helpers.js';
import { silentLogger } from './search-helpers.js';

export function searchTestConfig(env: NodeJS.ProcessEnv = {}, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    logLevel: 'error',
    requestTimeoutMs: 5_000,
    maxFetchBytes: 128_000,
    maxDownloadBytes: 1_000_000,
    resourceStoreDir: path.join(os.tmpdir(), 'wfm-search-test-resources'),
    resourceTtlMs: 60_000,
    maxRedirects: 3,
    defaultOutputChars: 15_000,
    maxOutputChars: 50_000,
    userAgent: 'test-agent',
    rateLimitWindowMs: 60_000,
    rateLimitMax: 1_000,
    apiKey: undefined,
    hfToken: undefined,
    publicBaseUrl: undefined,
    corsOrigins: [],
    allowedHosts: [],
    serverName: 'web-fetch-mcp',
    serverVersion: '1.0.0',
    search: loadSearchConfig({ HOST: '127.0.0.1', WEB_SEARCH_ENABLED: 'true', ...env }),
    ...overrides
  };
}

export async function startSearchApp(config: AppConfig, search?: SearchServices): Promise<{ server: Server; baseUrl: string; stop: () => Promise<void> }> {
  const app = createApp(config, { logger: silentLogger, ...(search ? { search } : {}) });
  const { server, baseUrl } = await startHttpServer(app);
  return {
    server,
    baseUrl,
    stop: async () => {
      server.closeAllConnections();
      await stopHttpServer(server);
    }
  };
}

let nextId = 1;

export async function rpc(
  baseUrl: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

export async function listTools(baseUrl: string): Promise<string[]> {
  const { json } = await rpc(baseUrl, { jsonrpc: '2.0', id: nextId++, method: 'tools/list' });
  return (json.result.tools as Array<{ name: string }>).map((tool) => tool.name).sort();
}

export async function callTool(baseUrl: string, name: string, args: Record<string, unknown>): Promise<any> {
  const { json } = await rpc(baseUrl, { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
  return json.result;
}

export const EXISTING_TOOLS = ['web_download', 'web_fetch', 'web_resource_read'];
export const ALL_TOOLS = ['web_download', 'web_fetch', 'web_resource_read', 'web_search'];
