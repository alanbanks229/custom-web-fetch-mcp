import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDocumentService, type DocumentService } from '../src/services/document.js';
import type { LookupFunction } from '../src/utils/validators.js';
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

// ── Fixture sites for page retrieval (M3-T4) ──────────────────────────────────────────────────

export type FixtureBehaviour =
  | { readonly kind: 'ok'; readonly html?: string; readonly delayMs?: number; readonly publishedAt?: string }
  | { readonly kind: 'status'; readonly status: number; readonly delayMs?: number }
  | { readonly kind: 'thin'; readonly delayMs?: number }
  | { readonly kind: 'slow'; readonly delayMs: number }
  | { readonly kind: 'hang' }
  | { readonly kind: 'redirect'; readonly location: string; readonly delayMs?: number }
  | { readonly kind: 'huge'; readonly bytes: number; readonly delayMs?: number }
  /** Any status, headers and body; with `dripMs`, the body is sent one byte every `dripMs` (security tests). */
  | { readonly kind: 'raw'; readonly status?: number; readonly headers?: Record<string, string>; readonly body: Buffer | string; readonly dripMs?: number };

export interface FixtureHit {
  readonly host: string;
  readonly path: string;
  readonly headers?: IncomingMessage['headers'];
  readonly start: number;
  end?: number;
  aborted: boolean;
}

export interface FixtureSite {
  /** Loopback origin of the server behind every fixture hostname. */
  readonly origin: string;
  readonly hits: FixtureHit[];
  /** `https://<host><path>`: a public-looking URL that passes the candidate URL policy. */
  url(host: string, path: string): string;
  set(host: string, path: string, behaviour: FixtureBehaviour): string;
  /** Fetch seam: sends fixture URLs to the loopback server (Host in a header); real sockets, real aborts. */
  readonly fetchFn: typeof fetch;
  /** Lookup seam: fixture hostnames resolve to a public address; `private.fixture.example` to 10.0.0.5. */
  readonly lookup: LookupFunction;
  /** The guarded document service with the two seams above (private hosts stay refused). */
  documentService(overrides?: Partial<DocumentConfig>): DocumentService;
  maxConcurrent(host: string): number;
  close(): Promise<void>;
}

type DocumentConfig = Parameters<typeof createDocumentService>[0];

export function articleHtml(title: string, paragraphs = 3, publishedAt?: string): string {
  const meta = publishedAt ? `<meta property="article:published_time" content="${publishedAt}">` : '';
  const body = Array.from(
    { length: paragraphs },
    (_, i) =>
      `<p>Paragraph ${i + 1} of ${title}. Readiness probes tell the load balancer when a container can take traffic, while liveness probes restart a container that has stopped making progress. This sentence pads the paragraph to a realistic length for extraction.</p>`
  ).join('');
  return `<!doctype html><html><head><title>${title}</title>${meta}</head><body><main><h1>${title}</h1>${body}</main></body></html>`;
}

export async function startFixtureSite(): Promise<FixtureSite> {
  const behaviours = new Map<string, FixtureBehaviour>();
  const hits: FixtureHit[] = [];
  const active = new Map<string, number>();
  const peak = new Map<string, number>();
  const timers = new Set<NodeJS.Timeout>();
  const later = (ms: number | undefined, fn: () => void) => {
    if (!ms) return fn();
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };

  const { server, baseUrl } = await startHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const host = String(req.headers['x-fixture-host'] ?? '');
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    // An unconfigured robots.txt answers 404 (RFC 9309: everything allowed) and is not a page hit.
    if (path === '/robots.txt' && !behaviours.has(`${host}${path}`)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    const hit: FixtureHit = { host, path, headers: req.headers, start: Date.now(), aborted: false };
    hits.push(hit);
    active.set(host, (active.get(host) ?? 0) + 1);
    peak.set(host, Math.max(peak.get(host) ?? 0, active.get(host) ?? 0));
    res.on('close', () => {
      hit.end = Date.now();
      hit.aborted = !res.writableFinished;
      active.set(host, (active.get(host) ?? 1) - 1);
    });

    const behaviour = behaviours.get(`${host}${path}`);
    const html = (body: string) => {
      if (!res.destroyed) res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
    };
    switch (behaviour?.kind) {
      case 'ok':
        return later(behaviour.delayMs, () => html(behaviour.html ?? articleHtml(`${host}${path}`, 3, behaviour.publishedAt)));
      case 'slow':
        return later(behaviour.delayMs, () => html(articleHtml(`${host}${path}`)));
      case 'thin':
        return later(behaviour.delayMs, () => html('<html><body><main><p>Too short.</p></main></body></html>'));
      case 'status':
        return later(behaviour.delayMs, () => {
          if (!res.destroyed) res.writeHead(behaviour.status, { 'Content-Type': 'text/html' }).end('<html>no</html>');
        });
      case 'redirect':
        return later(behaviour.delayMs, () => {
          if (!res.destroyed) res.writeHead(302, { Location: behaviour.location }).end();
        });
      case 'huge':
        return later(behaviour.delayMs, () => {
          const paragraph = `<p>${'Large page content for the byte rule. '.repeat(20)}</p>`;
          html(`<html><body><main>${paragraph.repeat(Math.ceil(behaviour.bytes / paragraph.length))}</main></body></html>`);
        });
      case 'raw': {
        const body = Buffer.isBuffer(behaviour.body) ? behaviour.body : Buffer.from(behaviour.body);
        res.writeHead(behaviour.status ?? 200, { 'Content-Type': 'text/html; charset=utf-8', ...behaviour.headers });
        if (!behaviour.dripMs) {
          res.end(body);
          return;
        }
        let i = 0;
        const drip = () => {
          if (res.destroyed) return;
          if (i >= body.length) return void res.end();
          res.write(body.subarray(i, i + 1));
          i += 1;
          later(behaviour.dripMs, drip);
        };
        drip();
        return;
      }
      case 'hang':
        return; // never answers; the client must give up
      default:
        res.writeHead(404, { 'Content-Type': 'text/html' }).end('<html>missing</html>');
    }
  });

  const origin = new URL(baseUrl).origin;
  const fetchFn: typeof fetch = (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    headers.set('x-fixture-host', target.hostname);
    return fetch(`${origin}${target.pathname}${target.search}`, { ...init, headers });
  };

  const lookup = ((hostname: string, options: unknown, callback?: unknown) => {
    const cb = (typeof options === 'function' ? options : callback) as (error: Error | null, records: unknown, family?: number) => void;
    const address = hostname === 'private.fixture.example' ? '10.0.0.5' : '93.184.215.14';
    const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    queueMicrotask(() => (all ? cb(null, [{ address, family: 4 }]) : cb(null, address, 4)));
  }) as unknown as LookupFunction;

  return {
    origin,
    hits,
    url: (host, path) => `https://${host}${path}`,
    set: (host, path, behaviour) => {
      behaviours.set(`${host}${path}`, behaviour);
      return `https://${host}${path}`;
    },
    fetchFn,
    lookup,
    documentService: (overrides = {}) =>
      createDocumentService(
        { requestTimeoutMs: 10_000, maxFetchBytes: 3 * 1024 * 1024, maxRedirects: 3, userAgent: 'test-agent', ...overrides },
        silentLogger,
        { fetchFn, lookup }
      ),
    maxConcurrent: (host) => peak.get(host) ?? 0,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      server.closeAllConnections();
      await stopHttpServer(server);
    }
  };
}
