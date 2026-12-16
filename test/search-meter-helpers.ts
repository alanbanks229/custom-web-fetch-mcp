import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { initLedger, openLedger, type UsageLedger } from '../src/search/ledger.js';
import { createMeter, type Meter, type MeterOptions } from '../src/search/meter.js';
import { loadPricing, validatePricing, type PricingLoad } from '../src/search/pricing.js';
import { startHttpServer, stopHttpServer } from './helpers.js';
import { fakeClock, silentLogger } from './search-helpers.js';

export const SYNTHETIC_KEYS = {
  brave: 'synthetic-brave-key-0001',
  exa: 'synthetic-exa-key-0002',
  tavily: 'tvly-synthetic-key-0003'
} as const;

export interface MockApiRequest {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly json?: any;
}

export interface MockApi {
  readonly baseUrl: string;
  readonly requests: MockApiRequest[];
  respond(handler: (req: MockApiRequest, res: ServerResponse) => void): void;
  close(): Promise<void>;
}

export async function startMockApi(): Promise<MockApi> {
  const requests: MockApiRequest[] = [];
  let handler: (req: MockApiRequest, res: ServerResponse) => void = (_req, res) => res.writeHead(500).end();
  const { server, baseUrl } = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://x');
      let json: unknown;
      try {
        json = body ? JSON.parse(body) : undefined;
      } catch {
        json = undefined;
      }
      const recorded: MockApiRequest = { method: req.method ?? '', path: url.pathname, search: url.searchParams, headers: req.headers, body, json };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  return {
    baseUrl,
    requests,
    respond: (next) => {
      handler = next;
    },
    close: async () => {
      server.closeAllConnections();
      await stopHttpServer(server);
    }
  };
}

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
}

export function pricingWith(changes: (raw: any) => void): PricingLoad {
  const loaded = loadPricing();
  if (!loaded.ok) throw new Error('pricing file invalid');
  const raw = structuredClone(loaded.pricing);
  changes(raw);
  return validatePricing(raw);
}

export interface MeterHarness {
  readonly ledger: UsageLedger;
  readonly meter: Meter;
  readonly clock: ReturnType<typeof fakeClock>;
  readonly api: MockApi;
  readonly dbPath: string;
  readonly fetchCalls: () => number;
  cleanup(): Promise<void>;
}

/** A temporary, initialised ledger plus a meter pointed at one loopback mock for all three providers. */
export async function meterHarness(
  options: { attest?: boolean; tavilyPaygoConfirmed?: boolean; overrides?: Partial<MeterOptions>; keys?: MeterOptions['keys'] } = {}
): Promise<MeterHarness> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wfm-meter-'));
  const dbPath = path.join(dir, 'state', 'search-usage.sqlite');
  const clock = fakeClock();
  initLedger({ dbPath, now: clock.now });
  const ledger = openLedger({ dbPath, now: clock.now });
  if (options.attest !== false) {
    for (const provider of ['brave', 'exa', 'tavily'] as const) ledger.attest(provider, { safeguards: true, terms: true, usageFloor: 0 });
  }
  if (options.tavilyPaygoConfirmed !== false) {
    ledger.recordReport('tavily', {
      periodStart: Date.UTC(2026, 11, 1),
      periodEnd: Date.UTC(2027, 0, 1),
      used: 0,
      effectiveAt: clock.now(),
      paygoConfirmedOff: true,
      planLimit: 1000,
      source: 'test'
    });
  }

  const api = await startMockApi();
  let calls = 0;
  const fetchFn: typeof fetch = (input, init) => {
    calls += 1;
    return fetch(input, init);
  };
  const meter = createMeter({
    ledger,
    pricing: loadPricing(),
    keys: options.keys ?? { ...SYNTHETIC_KEYS },
    allowances: { brave: 4_500_000, exa: 9_000_000, tavily: 900 },
    dailyFraction: 0.1,
    logger: silentLogger,
    fetchFn,
    baseUrls: { brave: api.baseUrl, exa: api.baseUrl, tavily: api.baseUrl },
    now: clock.now,
    ...options.overrides
  });

  return {
    ledger,
    meter,
    clock,
    api,
    dbPath,
    fetchCalls: () => calls,
    cleanup: async () => {
      ledger.close();
      await api.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

export const ctx = (overrides: Partial<{ signal: AbortSignal; deadline: number; toolCallId: string; clientKey: string }> = {}) => ({
  signal: new AbortController().signal,
  deadline: Date.now() + 10_000,
  toolCallId: 'tool-call',
  clientKey: 'client',
  ...overrides
});
