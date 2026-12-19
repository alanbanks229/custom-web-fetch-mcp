/**
 * web_fetch's timeout covers DNS: the pre-request safety check (and its re-check on every
 * redirect hop) is bounded by `timeoutMs` and the caller's signal, a lookup that loses that
 * race never leads to a request, and the connect-time lookup inside the guarded fetch never
 * leads to a connection once every caller has gone. All resolvers are fakes; nothing here
 * touches the network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { createDocumentService } from '../src/services/document.js';
import { WebFetchError } from '../src/services/errors.js';
import { fetchUrl } from '../src/services/fetcher.js';
import { createWebFetchService } from '../src/services/web-fetch.js';
import { createGuardedFetch, isUnsafeAddressError } from '../src/utils/guarded-fetch.js';
import { createLogger } from '../src/utils/logger.js';
import type { LookupFunction } from '../src/utils/validators.js';
import {
  activeTimers,
  controlledLookup,
  countingFetch,
  redirectApprovedConnects,
  redirectTo,
  waitFor
} from './deadline-helpers.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

/** Every test here should finish in well under this; a regression that hangs fails instead. */
const TEST_LIMIT = { timeout: 5_000 };

function fetchOptions(overrides: Partial<Parameters<typeof fetchUrl>[1]> = {}) {
  return { timeoutMs: 5_000, maxBytes: 128_000, maxRedirects: 3, userAgent: 'test-agent', ...overrides };
}

function isFetchError(type: string) {
  return (error: unknown) => {
    assert.ok(error instanceof WebFetchError, `expected WebFetchError, got ${String(error)}`);
    assert.equal(error.type, type, error.message);
    return true;
  };
}

const abortListeners = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;

/** A 302 whose body takes `ms` to release, so the deadline passes between hops. */
function slowRedirect(location: string, ms: number): Response {
  const body = new ReadableStream<Uint8Array>({
    cancel: () => delay(ms)
  });
  return new Response(body, { status: 302, headers: { Location: location } });
}

// --- the pre-request check ------------------------------------------------------------

test('fetchUrl: a lookup that never answers is cut off at timeoutMs with TIMEOUT, and no request is sent', TEST_LIMIT, async () => {
  const lookup = controlledLookup(() => 'hang');
  const fetchFn = countingFetch();
  const signal = new AbortController().signal;
  const started = Date.now();

  await assert.rejects(fetchUrl('http://hang.test/', fetchOptions({ timeoutMs: 200, lookup, fetchFn, signal })), isFetchError('TIMEOUT'));

  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 150, `gave up too early (${elapsed} ms)`);
  assert.ok(elapsed < 1_500, `should stop near timeoutMs, took ${elapsed} ms`);
  assert.equal(lookup.calls, 1);
  assert.equal(fetchFn.calls, 0);
  assert.equal(abortListeners(signal), 0, 'no abort listener may be left on the caller signal');
});

test('fetchUrl: aborting the caller signal during the lookup throws ABORTED, sends nothing and leaves no timer', TEST_LIMIT, async () => {
  const lookup = controlledLookup(() => 'hang');
  const fetchFn = countingFetch();
  const controller = new AbortController();
  const timersBefore = activeTimers();
  const started = Date.now();
  setTimeout(() => controller.abort(), 50);

  await assert.rejects(
    fetchUrl('http://hang.test/', fetchOptions({ timeoutMs: 60_000, lookup, fetchFn, signal: controller.signal })),
    isFetchError('ABORTED')
  );

  assert.ok(Date.now() - started < 1_000, 'abort should be observed promptly');
  assert.equal(fetchFn.calls, 0);
  assert.equal(abortListeners(controller.signal), 0);
  // The 60 s deadline timer must be gone, or it would hold the process open.
  assert.ok(activeTimers() <= timersBefore, `timers leaked: ${activeTimers()} > ${timersBefore}`);
});

test('fetchUrl: a lookup that answers after the timeout still fails TIMEOUT and never starts a request', TEST_LIMIT, async () => {
  const lookup = controlledLookup(() => ({ delayMs: 400 }));
  const fetchFn = countingFetch();

  await assert.rejects(fetchUrl('http://late.test/', fetchOptions({ timeoutMs: 150, lookup, fetchFn })), isFetchError('TIMEOUT'));
  assert.equal(lookup.answered, 0, 'the timeout must win before the lookup answers');

  await waitFor(() => lookup.answered === 1, 2_000);
  assert.equal(lookup.answered, 1, 'the late answer arrived');
  await delay(50);
  assert.equal(fetchFn.calls, 0, 'a late lookup must not start a request');
});

test('fetchUrl: a pre-aborted signal throws ABORTED without starting a lookup', TEST_LIMIT, async () => {
  const lookup = controlledLookup(() => ({ delayMs: 0 }));
  const fetchFn = countingFetch();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    fetchUrl('http://name.test/', fetchOptions({ lookup, fetchFn, signal: controller.signal })),
    isFetchError('ABORTED')
  );
  assert.equal(lookup.calls, 0);
  assert.equal(fetchFn.calls, 0);
});

// --- redirect hops ----------------------------------------------------------------------

test('fetchUrl: a redirect hop whose safety-check lookup hangs fails TIMEOUT and sends no second request', TEST_LIMIT, async () => {
  const lookup = controlledLookup((host) => (host === 'hang.test' ? 'hang' : { delayMs: 0 }));
  const fetchFn = countingFetch(() => redirectTo('http://hang.test/next'));
  const signal = new AbortController().signal;

  await assert.rejects(
    fetchUrl('http://public.test/start', fetchOptions({ timeoutMs: 200, lookup, fetchFn, signal })),
    isFetchError('TIMEOUT')
  );
  assert.equal(fetchFn.calls, 1);
  assert.equal(abortListeners(signal), 0);
});

test('fetchUrl: a redirect hop whose lookup answers late fails TIMEOUT and the late answer starts nothing', TEST_LIMIT, async () => {
  const lookup = controlledLookup((host) => (host === 'late.test' ? { delayMs: 400 } : { delayMs: 0 }));
  const fetchFn = countingFetch(() => redirectTo('http://late.test/next'));

  await assert.rejects(
    fetchUrl('http://public.test/start', fetchOptions({ timeoutMs: 200, lookup, fetchFn })),
    isFetchError('TIMEOUT')
  );
  await waitFor(() => lookup.answered === 2, 2_000);
  assert.equal(lookup.answered, 2, 'the late answer arrived');
  await delay(50);
  assert.equal(fetchFn.calls, 1, 'no request may follow the late answer');
});

test('fetchUrl: a deadline that runs out between hops is TIMEOUT, and the next hop is not even looked up', TEST_LIMIT, async () => {
  const lookup = controlledLookup(() => ({ delayMs: 0 }));
  const fetchFn = countingFetch(() => slowRedirect('http://next.test/', 300));

  await assert.rejects(
    fetchUrl('http://public.test/start', fetchOptions({ timeoutMs: 150, lookup, fetchFn })),
    isFetchError('TIMEOUT')
  );
  assert.equal(fetchFn.calls, 1);
  assert.equal(lookup.calls, 1, 'only the first hop was checked');
});

// --- reported code through the web_fetch service and the MCP tool ------------------------

function serviceConfig(): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    logLevel: 'error',
    requestTimeoutMs: 5_000,
    maxFetchBytes: 128_000,
    maxDownloadBytes: 1_000_000,
    resourceStoreDir: path.join(os.tmpdir(), `web-fetch-mcp-deadline-${randomUUID()}`),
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
    // These tests target the page's redirect hops; robots.txt deadlines are covered in robots-policy.test.ts.
    respectRobotsTxt: false,
    serverName: 'web-fetch-mcp',
    serverVersion: '1.0.0'
  };
}

function webFetchWith(config: AppConfig, lookup: LookupFunction, fetchFn: typeof fetch) {
  const logger = createLogger('error');
  return createWebFetchService(config, logger, {
    documentService: createDocumentService(config, logger, { lookup, fetchFn })
  });
}

test('web_fetch service: a hung redirect-hop lookup and a deadline spent between hops both report TIMEOUT', TEST_LIMIT, async () => {
  const config = serviceConfig();

  const hung = webFetchWith(
    config,
    controlledLookup((host) => (host === 'hang.test' ? 'hang' : { delayMs: 0 })),
    countingFetch(() => redirectTo('http://hang.test/next'))
  );
  await assert.rejects(hung({ url: 'http://public.test/start', timeoutMs: 200 }), isFetchError('TIMEOUT'));

  const spent = webFetchWith(
    config,
    controlledLookup(() => ({ delayMs: 0 })),
    countingFetch(() => slowRedirect('http://next.test/', 300))
  );
  await assert.rejects(spent({ url: 'http://public.test/start', timeoutMs: 150 }), isFetchError('TIMEOUT'));
});

test('MCP tools/call web_fetch: running out of time between redirect hops reports TIMEOUT, not PARSE_ERROR', TEST_LIMIT, async () => {
  const config = serviceConfig();
  const cases: ReadonlyArray<readonly [string, LookupFunction, typeof fetch, number]> = [
    ['deadline spent between hops', controlledLookup(() => ({ delayMs: 0 })), countingFetch(() => slowRedirect('http://next.test/', 300)), 150],
    [
      'hung redirect-hop lookup',
      controlledLookup((host) => (host === 'hang.test' ? 'hang' : { delayMs: 0 })),
      countingFetch(() => redirectTo('http://hang.test/next')),
      200
    ]
  ];

  for (const [label, lookup, fetchFn, timeoutMs] of cases) {
    let app: Server | undefined;
    try {
      const started = await startHttpServer(createApp(config, { logger: createLogger('error'), webFetch: webFetchWith(config, lookup, fetchFn) }));
      app = started.server;
      const response = await fetch(`${started.baseUrl}/mcp`, {
        method: 'POST',
        headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'web_fetch', arguments: { url: 'http://public.test/start', timeoutMs } }
        })
      });
      const json = (await response.json()) as {
        result: { isError?: boolean; structuredContent?: { error?: { type?: string; message?: string } } };
      };
      assert.equal(json.result.isError, true, label);
      assert.equal(json.result.structuredContent?.error?.type, 'TIMEOUT', label);
      assert.equal(json.result.structuredContent?.error?.message, 'Request timed out while fetching URL', label);
    } finally {
      if (app) {
        await stopHttpServer(app);
      }
    }
  }
});

// --- cleanup on the ordinary paths ------------------------------------------------------

test('fetchUrl: success and lookup-failure paths leave no abort listener and no timer behind', TEST_LIMIT, async () => {
  const controller = new AbortController();
  const timersBefore = activeTimers();

  const fetched = await fetchUrl(
    'http://ok.test/',
    fetchOptions({ timeoutMs: 60_000, lookup: controlledLookup(() => ({ delayMs: 0 })), fetchFn: countingFetch(), signal: controller.signal })
  );
  assert.equal(fetched.body, 'ok');
  assert.equal(abortListeners(controller.signal), 0);

  const failing = ((_host: string, _options: unknown, callback: (error: Error) => void) => {
    setImmediate(() => callback(Object.assign(new Error('getaddrinfo ENOTFOUND missing.test'), { code: 'ENOTFOUND' })));
  }) as unknown as LookupFunction;
  const fetchFn = countingFetch();
  await assert.rejects(
    fetchUrl('http://missing.test/', fetchOptions({ timeoutMs: 60_000, lookup: failing, fetchFn, signal: controller.signal })),
    (error: unknown) => {
      assert.ok(error instanceof WebFetchError);
      assert.equal(error.type, 'NETWORK');
      assert.equal(error.message, 'Could not resolve hostname: missing.test');
      return true;
    }
  );
  assert.equal(fetchFn.calls, 0);
  assert.equal(abortListeners(controller.signal), 0);
  assert.ok(activeTimers() <= timersBefore, `timers leaked: ${activeTimers()} > ${timersBefore}`);
});

test('fetchUrl: repeated timeouts on one long-lived caller signal do not accumulate listeners', TEST_LIMIT, async () => {
  const controller = new AbortController();
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(
      fetchUrl(
        'http://hang.test/',
        fetchOptions({ timeoutMs: 20, lookup: controlledLookup(() => 'hang'), fetchFn: countingFetch(), signal: controller.signal })
      ),
      isFetchError('TIMEOUT')
    );
  }

  assert.equal(abortListeners(controller.signal), 0);
});

// --- the connect-time lookup inside the guarded fetch ------------------------------------

test('guarded fetch (control): a connect-time lookup that answers in time does connect', TEST_LIMIT, async () => {
  const spy = await redirectApprovedConnects();
  try {
    const lookup = controlledLookup(() => ({ delayMs: 100 }));
    // The spy points the approved public address at loopback, so the post-connect check refuses it.
    await assert.rejects(createGuardedFetch({ lookup })(`http://late.test:${spy.port}/`), (error) => isUnsafeAddressError(error));
    await waitFor(() => spy.connections() === 1);
    assert.equal(spy.connections(), 1, 'the harness must see the connection');
  } finally {
    await spy.restore();
  }
});

test('guarded fetch: aborted while the connect-time lookup is pending, it makes no connection when the lookup answers', TEST_LIMIT, async () => {
  const spy = await redirectApprovedConnects();
  try {
    const lookup = controlledLookup(() => ({ delayMs: 300 }));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    await assert.rejects(
      createGuardedFetch({ lookup })(`http://late.test:${spy.port}/`, { redirect: 'manual', signal: controller.signal }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError'
    );

    await waitFor(() => lookup.answered === 1, 2_000);
    assert.equal(lookup.answered, 1, 'the late answer arrived');
    await delay(100);
    assert.equal(spy.connections(), 0, 'no socket may connect after the caller has gone');
  } finally {
    await spy.restore();
  }
});

test('guarded fetch: an aborted caller does not cancel the connection a live caller to the same host still needs', TEST_LIMIT, async () => {
  const spy = await redirectApprovedConnects();
  try {
    const guarded = createGuardedFetch({ lookup: controlledLookup(() => ({ delayMs: 200 })) });
    const url = `http://late.test:${spy.port}/`;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    const [aborted, live] = await Promise.allSettled([
      guarded(url, { redirect: 'manual', signal: controller.signal }),
      guarded(url, { redirect: 'manual' })
    ]);

    assert.equal(aborted.status, 'rejected');
    assert.equal((aborted as PromiseRejectedResult).reason?.name, 'AbortError');
    // The live call connected and was then refused by the post-connect check (the spy's loopback).
    assert.equal(live.status, 'rejected');
    assert.ok(isUnsafeAddressError((live as PromiseRejectedResult).reason), String((live as PromiseRejectedResult).reason));
    await waitFor(() => spy.connections() >= 1);
    assert.ok(spy.connections() >= 1);
  } finally {
    await spy.restore();
  }
});

test('fetchUrl with the guarded fetch: cancelled or timed out during the connect-time lookup, no connection follows', TEST_LIMIT, async () => {
  const spy = await redirectApprovedConnects();
  try {
    // Call 0 is the pre-request check (answers at once); call 1 is the connect-time lookup.
    const abortedLookup = controlledLookup((_host, call) => ({ delayMs: call === 0 ? 0 : 300 }));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      fetchUrl(`http://late.test:${spy.port}/`, fetchOptions({ lookup: abortedLookup, signal: controller.signal })),
      isFetchError('ABORTED')
    );

    const timedOutLookup = controlledLookup((_host, call) => ({ delayMs: call === 0 ? 0 : 300 }));
    await assert.rejects(
      fetchUrl(`http://late.test:${spy.port}/`, fetchOptions({ timeoutMs: 100, lookup: timedOutLookup })),
      isFetchError('TIMEOUT')
    );

    await waitFor(() => abortedLookup.answered === 2 && timedOutLookup.answered === 2, 2_000);
    assert.equal(abortedLookup.answered + timedOutLookup.answered, 4, 'the late answers arrived');
    await delay(100);
    assert.equal(spy.connections(), 0);
  } finally {
    await spy.restore();
  }
});
