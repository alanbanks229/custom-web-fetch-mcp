/**
 * Outbound network protections shared by web_fetch and web_download:
 * connect-time address validation (DNS rebinding), IP-literal and
 * alternative-spelling refusals, and re-validation on every redirect hop.
 *
 * Fixture servers listen on 127.0.0.1 and count requests; a blocked attempt
 * must leave the count at zero.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { createDownloadService } from '../src/services/downloader.js';
import { WebFetchError } from '../src/services/errors.js';
import { fetchUrl } from '../src/services/fetcher.js';
import { createResourceStore } from '../src/services/resource-store.js';
import { createGuardedFetch, isUnsafeAddressError } from '../src/utils/guarded-fetch.js';
import { createLogger } from '../src/utils/logger.js';
import type { LookupFunction } from '../src/utils/validators.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

const PUBLIC_ADDRESS = '93.184.216.34';

async function startCountingServer() {
  const state = { requests: 0 };
  const { server, baseUrl } = await startHttpServer((_req, res) => {
    state.requests += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('LOOPBACK-SECRET');
  });
  return { server, baseUrl, port: (server.address() as AddressInfo).port, state };
}

/** A fake resolver: `answers(hostname, callIndex)` returns the addresses for that call. */
function fakeLookup(answers: (hostname: string, call: number) => string[]): LookupFunction & { calls: number } {
  let calls = 0;
  const lookup = ((hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const addresses = answers(hostname, calls);
    calls += 1;
    lookup.calls = calls;
    const records = addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    if (all) {
      callback(null, records);
    } else {
      callback(null, records[0]?.address, records[0]?.family);
    }
  }) as unknown as LookupFunction & { calls: number };
  lookup.calls = 0;
  return lookup;
}

function fetchOptions(overrides: Partial<Parameters<typeof fetchUrl>[1]> = {}) {
  return { timeoutMs: 5_000, maxBytes: 128_000, maxRedirects: 3, userAgent: 'test-agent', ...overrides };
}

function downloadConfig() {
  return { requestTimeoutMs: 5_000, maxDownloadBytes: 1_000_000, maxRedirects: 3, userAgent: 'test-agent', hfToken: undefined };
}

function tempStore() {
  return createResourceStore({
    directory: path.join(os.tmpdir(), `web-fetch-mcp-guard-${randomUUID()}`),
    ttlMs: 60_000,
    maxBytes: 1_000_000
  });
}

async function expectUnsafe(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof WebFetchError, `expected WebFetchError, got ${String(error)}`);
    assert.equal(error.type, 'UNSAFE_URL', error.message);
    return true;
  });
}

// --- the guard itself ---------------------------------------------------------

test('guarded fetch refuses a name that resolves to loopback, without sending a request', async () => {
  const fixture = await startCountingServer();
  try {
    const guarded = createGuardedFetch({ lookup: fakeLookup(() => ['127.0.0.1']) });
    await assert.rejects(guarded(`http://rebind.test:${fixture.port}/`), (error) => isUnsafeAddressError(error));
    assert.equal(fixture.state.requests, 0);
  } finally {
    await stopHttpServer(fixture.server);
  }
});

test('guarded fetch refuses when any resolved address is private, and IPv4-mapped loopback', async () => {
  const fixture = await startCountingServer();
  try {
    for (const addresses of [[PUBLIC_ADDRESS, '127.0.0.1'], ['127.0.0.1', PUBLIC_ADDRESS], ['::ffff:7f00:1'], ['::ffff:127.0.0.1']]) {
      const guarded = createGuardedFetch({ lookup: fakeLookup(() => addresses) });
      await assert.rejects(guarded(`http://rebind.test:${fixture.port}/`), (error) => isUnsafeAddressError(error), addresses.join(','));
    }
    assert.equal(fixture.state.requests, 0);
  } finally {
    await stopHttpServer(fixture.server);
  }
});

test('guarded fetch refuses IP-literal private hosts at connect time even without the pre-request check', async () => {
  const fixture = await startCountingServer();
  try {
    const guarded = createGuardedFetch();
    await assert.rejects(guarded(`http://127.0.0.1:${fixture.port}/`), (error) => isUnsafeAddressError(error));
    await assert.rejects(guarded(`http://[::ffff:127.0.0.1]:${fixture.port}/`), (error) => isUnsafeAddressError(error));
    assert.equal(fixture.state.requests, 0);
  } finally {
    await stopHttpServer(fixture.server);
  }
});

test('web_fetch and web_download refuse this machine\'s own global IPv6 address (reachable services on ::)', async (t) => {
  const own = Object.values(os.networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find((entry) => entry.family === 'IPv6' && /^[23]/.test(entry.address));
  if (!own) {
    t.skip('no global IPv6 address on this machine');
    return;
  }

  const state = { requests: 0 };
  const server = createServer((_req, res) => {
    state.requests += 1;
    res.end('LOCAL-SERVICE');
  });
  server.listen(0, '::');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const url = `http://[${own.address}]:${port}/`;
  try {
    await assert.rejects(createGuardedFetch()(url), (error) => isUnsafeAddressError(error));
    await expectUnsafe(fetchUrl(url, fetchOptions()));
    await expectUnsafe(
      createDownloadService(downloadConfig(), createLogger('error'), tempStore())({ url, waitMs: 5_000 })
    );
    assert.equal(state.requests, 0);
  } finally {
    await stopHttpServer(server);
  }
});

test('guarded fetch with allowPrivateHosts (test seam) connects to loopback', async () => {
  const fixture = await startCountingServer();
  try {
    const response = await createGuardedFetch({ allowPrivateHosts: true })(`${fixture.baseUrl}/`);
    assert.equal(await response.text(), 'LOOPBACK-SECRET');
    assert.equal(fixture.state.requests, 1);
  } finally {
    await stopHttpServer(fixture.server);
  }
});

// --- DNS rebinding through both tools' services ---------------------------------

test('fetchUrl: a name that passes the check as public and then rebinds to loopback is refused', async () => {
  const fixture = await startCountingServer();
  try {
    const lookup = fakeLookup((_host, call) => (call === 0 ? [PUBLIC_ADDRESS] : ['127.0.0.1']));
    await expectUnsafe(fetchUrl(`http://rebind.test:${fixture.port}/`, fetchOptions({ lookup })));
    assert.ok(lookup.calls >= 2, 'the connect-time lookup must have run');
    assert.equal(fixture.state.requests, 0);
  } finally {
    await stopHttpServer(fixture.server);
  }
});

test('web_download service: a name that rebinds to loopback after the check is refused', async () => {
  const fixture = await startCountingServer();
  try {
    const lookup = fakeLookup((_host, call) => (call === 0 ? [PUBLIC_ADDRESS] : ['127.0.0.1']));
    const download = createDownloadService(downloadConfig(), createLogger('error'), tempStore(), { lookup });
    await expectUnsafe(download({ url: `http://rebind.test:${fixture.port}/file.bin`, waitMs: 5_000 }));
    assert.equal(fixture.state.requests, 0);
  } finally {
    await stopHttpServer(fixture.server);
  }
});

// --- redirect parity: every hop of both tools is validated -------------------------

type Runner = (url: string, fetchFn: typeof fetch, lookup: LookupFunction) => Promise<unknown>;

const RUNNERS: ReadonlyArray<readonly [string, Runner]> = [
  ['web_fetch', (url, fetchFn, lookup) => fetchUrl(url, fetchOptions({ fetchFn, lookup }))],
  [
    'web_download',
    (url, fetchFn, lookup) =>
      createDownloadService(downloadConfig(), createLogger('error'), tempStore(), { fetchFn, lookup })({ url, waitMs: 5_000 })
  ]
];

/**
 * The first hop (public.test) is answered in-process with a redirect; every
 * other hop goes to the real guarded fetch with the same fake resolver.
 */
function redirectingFetch(location: string, lookup: LookupFunction): typeof fetch {
  const guarded = createGuardedFetch({ lookup });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.hostname === 'public.test') {
      return new Response(null, { status: 302, headers: { Location: location } });
    }

    return guarded(input, init);
  }) as typeof fetch;
}

for (const [toolName, run] of RUNNERS) {
  test(`${toolName}: redirects to private, loopback and alternative-spelling targets are refused`, async () => {
    const fixture = await startCountingServer();
    try {
      const targets = [
        `http://127.0.0.1:${fixture.port}/`,
        `http://[::ffff:127.0.0.1]:${fixture.port}/`,
        `http://[::ffff:7f00:1]:${fixture.port}/`,
        `http://2130706433:${fixture.port}/`,
        `http://localhost.:${fixture.port}/`,
        `http://[::1]:${fixture.port}/`,
        'http://169.254.169.254/latest/meta-data/',
        `http://loopback-name.test:${fixture.port}/` // resolves to loopback at check time
      ];

      for (const target of targets) {
        const lookup = fakeLookup((host) => (host === 'loopback-name.test' ? ['127.0.0.1'] : [PUBLIC_ADDRESS]));
        await expectUnsafe(run('http://public.test/start', redirectingFetch(target, lookup), lookup));
      }

      assert.equal(fixture.state.requests, 0);
    } finally {
      await stopHttpServer(fixture.server);
    }
  });

  test(`${toolName}: a redirect to a name that rebinds to loopback after the check is refused`, async () => {
    const fixture = await startCountingServer();
    try {
      let rebindCalls = 0;
      const lookup = fakeLookup((host) => {
        if (host !== 'rebind.test') {
          return [PUBLIC_ADDRESS];
        }

        rebindCalls += 1;
        return rebindCalls === 1 ? [PUBLIC_ADDRESS] : ['127.0.0.1'];
      });

      await expectUnsafe(run('http://public.test/start', redirectingFetch(`http://rebind.test:${fixture.port}/`, lookup), lookup));
      assert.ok(rebindCalls >= 2, 'the connect-time lookup must have run');
      assert.equal(fixture.state.requests, 0);
    } finally {
      await stopHttpServer(fixture.server);
    }
  });
}

// --- end to end through the MCP endpoint, production defaults (no test seams) -------

function appConfig(): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    logLevel: 'error',
    requestTimeoutMs: 5_000,
    maxFetchBytes: 128_000,
    maxDownloadBytes: 1_000_000,
    resourceStoreDir: path.join(os.tmpdir(), `web-fetch-mcp-guard-app-${randomUUID()}`),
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
    serverVersion: '1.0.0'
  };
}

test('MCP tools/call: web_fetch and web_download refuse loopback in every spelling with the production services', async () => {
  const fixture = await startCountingServer();
  let app: Server | undefined;
  try {
    const started = await startHttpServer(createApp(appConfig(), { logger: createLogger('error') }));
    app = started.server;

    const urls = [
      `http://[::ffff:127.0.0.1]:${fixture.port}/`,
      `http://[::ffff:7f00:1]:${fixture.port}/`,
      `http://127.0.0.1:${fixture.port}/`,
      `http://0x7f.1:${fixture.port}/`,
      `http://localhost.:${fixture.port}/`,
      `http://[::1]:${fixture.port}/`
    ];

    for (const tool of ['web_fetch', 'web_download']) {
      for (const url of urls) {
        const response = await fetch(`${started.baseUrl}/mcp`, {
          method: 'POST',
          headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { url } } })
        });
        const json = (await response.json()) as {
          result: { isError?: boolean; structuredContent?: { error?: { type?: string } } };
        };
        assert.equal(json.result.isError, true, `${tool} ${url}`);
        assert.equal(json.result.structuredContent?.error?.type, 'UNSAFE_URL', `${tool} ${url}`);
      }
    }

    assert.equal(fixture.state.requests, 0);
  } finally {
    if (app) {
      await stopHttpServer(app);
    }
    await stopHttpServer(fixture.server);
  }
});
