import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startHttpServer, stopHttpServer } from './helpers.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'search');

export function loadFixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as T;
}

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly form: URLSearchParams;
}

export type MockHandler = (request: RecordedRequest, res: ServerResponse) => void | Promise<void>;

export interface MockSearxng {
  readonly baseUrl: URL;
  readonly server: Server;
  readonly requests: RecordedRequest[];
  /** Replace the handler for /search POSTs that carry a query. */
  onSearch(handler: MockHandler): void;
  onProbe(handler: MockHandler): void;
  onHealth(handler: MockHandler): void;
  onConfig(handler: MockHandler): void;
  /** Make every route refuse by closing the socket immediately. */
  setDown(down: boolean): void;
  close(): Promise<void>;
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
}

/** A mock SearXNG: /healthz, the JSON probe, /search and /config, all overridable. */
export async function startMockSearxng(): Promise<MockSearxng> {
  const requests: RecordedRequest[] = [];
  let down = false;
  let searchHandler: MockHandler = (_req, res) => sendJson(res, 200, loadFixture('searxng-general.json'));
  let probeHandler: MockHandler = (_req, res) => sendJson(res, 400, { error: 'No query' });
  let healthHandler: MockHandler = (_req, res) => res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK');
  let configHandler: MockHandler = (_req, res) => sendJson(res, 200, loadFixture('searxng-config.json'));

  const { server, baseUrl } = await startHttpServer((req: IncomingMessage, res: ServerResponse) => {
    if (down) {
      req.socket.destroy();
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        path: new URL(req.url ?? '/', 'http://x').pathname,
        headers: req.headers,
        body,
        form: new URLSearchParams(body)
      };
      requests.push(recorded);

      const run = async () => {
        if (recorded.path === '/healthz') return healthHandler(recorded, res);
        if (recorded.path === '/config') return configHandler(recorded, res);
        if (recorded.path === '/search' && !recorded.form.has('q')) return probeHandler(recorded, res);
        if (recorded.path === '/search') return searchHandler(recorded, res);
        res.writeHead(404).end();
      };
      void Promise.resolve(run()).catch(() => res.destroy());
    });
  });

  return {
    baseUrl: new URL(baseUrl),
    server,
    requests,
    onSearch: (handler) => {
      searchHandler = handler;
    },
    onProbe: (handler) => {
      probeHandler = handler;
    },
    onHealth: (handler) => {
      healthHandler = handler;
    },
    onConfig: (handler) => {
      configHandler = handler;
    },
    setDown: (value) => {
      down = value;
    },
    close: async () => {
      server.closeAllConnections();
      await stopHttpServer(server);
    }
  };
}

/** A URL on loopback where nothing listens (connection refused). */
export async function refusedUrl(): Promise<URL> {
  const { server, baseUrl } = await startHttpServer(() => undefined);
  await stopHttpServer(server);
  return new URL(baseUrl);
}

/** Fake clock for readiness, ledger and budget tests. */
export function fakeClock(start = Date.UTC(2026, 11, 16, 12, 0, 0)) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    set: (ms: number) => {
      current = ms;
    }
  };
}

export const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

export function recordingLogger() {
  const lines: Array<{ level: string; message: string; meta?: unknown }> = [];
  const make = (level: string) => (message: string, meta?: unknown) => {
    lines.push({ level, message, meta });
  };
  return { lines, logger: { debug: make('debug'), info: make('info'), warn: make('warn'), error: make('error') } };
}
