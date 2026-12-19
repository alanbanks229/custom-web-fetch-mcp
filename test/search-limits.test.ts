import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadSearchConfig, type EnabledSearchConfig } from '../src/search/config.js';
import { webSearchInputSchema } from '../src/search/contract.js';
import { initLedger, openLedger } from '../src/search/ledger.js';
import {
  createDeadline,
  createSearchLimits,
  KeyedSemaphore,
  LimitBusyError,
  MODE_PROFILE,
  PROCESS_RATE_MAX,
  resolveModeProfiles,
  Semaphore,
  type Release
} from '../src/search/limits.js';
import { createSearchServices, createWebSearchService, toSearchToolError, type Availability, type SearchExecutor } from '../src/search/web-search.js';
import { callTool, rpc, searchTestConfig, startSearchApp } from './search-app-helpers.js';
import { fakeClock, loadFixture, sendJson, silentLogger, startMockSearxng } from './search-helpers.js';
import { SYNTHETIC_KEYS, startMockApi } from './search-meter-helpers.js';

const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(condition: () => boolean, what: string, timeoutMs = 2_500): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function rejectsWith(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail('expected a rejection');
}

// ── Semaphore ─────────────────────────────────────────────────────────────────────────────────

test('limits: semaphore grants in FIFO order', async () => {
  const semaphore = new Semaphore(1);
  const first = await semaphore.acquire();
  const order: string[] = [];
  const waiting = ['a', 'b', 'c'].map((name) => semaphore.acquire().then((release) => ({ name, release })));
  assert.equal(semaphore.queued, 3);

  let release = first;
  for (const pending of waiting) {
    release();
    const granted = await pending;
    order.push(granted.name);
    release = granted.release;
  }
  release();
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.equal(semaphore.inUse, 0);
  assert.equal(semaphore.queued, 0);
});

test('limits: a full queue rejects immediately with busy', async () => {
  const semaphore = new Semaphore(1, 2);
  const held = await semaphore.acquire();
  const queued = [semaphore.acquire(), semaphore.acquire()];
  assert.equal(semaphore.queued, 2);

  const error = await rejectsWith(semaphore.acquire());
  assert.ok(error instanceof LimitBusyError);
  assert.equal(error.reason, 'queue_full');
  assert.equal(semaphore.queued, 2, 'the rejected caller never joined the queue');

  held();
  (await queued[0])();
  (await queued[1])();
  assert.equal(semaphore.inUse, 0);
});

test('limits: waiting longer than timeoutMs rejects with busy and leaves the queue', async () => {
  const semaphore = new Semaphore(1);
  const held = await semaphore.acquire();
  const before = timers();
  const started = Date.now();
  const error = await rejectsWith(semaphore.acquire({ timeoutMs: 30 }));
  assert.ok(error instanceof LimitBusyError);
  assert.equal(error.reason, 'wait_timeout');
  assert.ok(Date.now() - started >= 25);
  assert.equal(semaphore.queued, 0);

  const immediate = await rejectsWith(semaphore.acquire({ timeoutMs: 0 }));
  assert.ok(immediate instanceof LimitBusyError);
  assert.equal(immediate.reason, 'wait_timeout');
  held();
  assert.equal(timers(), before, 'no timer left behind');
});

test('limits: abort while queued rejects with the abort reason and frees the queue position', async () => {
  const semaphore = new Semaphore(1, 1);
  const held = await semaphore.acquire();
  const controller = new AbortController();
  const waiting = semaphore.acquire({ signal: controller.signal, timeoutMs: 60_000 });
  assert.equal(semaphore.queued, 1);
  assert.equal(((await rejectsWith(semaphore.acquire())) as LimitBusyError).reason, 'queue_full');

  controller.abort();
  const error = await rejectsWith(waiting);
  assert.equal((error as Error).name, 'AbortError');
  assert.equal(semaphore.queued, 0);

  const next = semaphore.acquire();
  assert.equal(semaphore.queued, 1, 'the freed position is usable');
  held();
  (await next)();
  assert.equal(semaphore.inUse, 0);

  const pre = new AbortController();
  pre.abort(new Error('gone'));
  assert.equal(((await rejectsWith(semaphore.acquire({ signal: pre.signal }))) as Error).message, 'gone');
  assert.equal(semaphore.queued, 0, 'an already-aborted caller is never queued');
});

test('limits: 100 aborted acquisitions leak nothing; the next acquire succeeds at once', async () => {
  const semaphore = new Semaphore(1);
  const held = await semaphore.acquire();
  const before = timers();
  const controllers = Array.from({ length: 100 }, () => new AbortController());
  const waits = controllers.map((controller) => semaphore.acquire({ signal: controller.signal, timeoutMs: 60_000 }));
  assert.equal(semaphore.queued, 100);
  assert.equal(timers(), before + 100);
  for (const controller of controllers) controller.abort();
  const results = await Promise.allSettled(waits);
  assert.ok(results.every((result) => result.status === 'rejected'));
  assert.equal(semaphore.queued, 0);
  assert.equal(timers(), before, 'every wait timer was cleared');

  held();
  let granted: Release | undefined;
  void semaphore.acquire().then((release) => {
    granted = release;
  });
  await tick();
  assert.ok(granted, 'granted without waiting');
  assert.equal(semaphore.inUse, 1);
  granted();
  assert.equal(semaphore.inUse, 0);
});

test('limits: release is idempotent', async () => {
  const semaphore = new Semaphore(1);
  const release = await semaphore.acquire();
  release();
  release();
  assert.equal(semaphore.inUse, 0);

  const a = await semaphore.acquire();
  const b = semaphore.acquire();
  assert.equal(semaphore.inUse, 1);
  assert.equal(semaphore.queued, 1, 'capacity is still 1 after the double release');
  a();
  a();
  (await b)();
  assert.equal(semaphore.inUse, 0);
});

test('limits: keyed semaphore limits per key and drops empty keys', async () => {
  const keyed = new KeyedSemaphore(2);
  const a1 = await keyed.acquire('a.example');
  const a2 = await keyed.acquire('a.example');
  const b1 = await keyed.acquire('b.example');
  assert.equal(keyed.size, 2);
  assert.equal(keyed.inUse('a.example'), 2);

  const controller = new AbortController();
  const a3 = keyed.acquire('a.example', { signal: controller.signal });
  assert.equal(keyed.queued('a.example'), 1);
  controller.abort();
  await rejectsWith(a3);
  assert.equal(keyed.queued('a.example'), 0);

  const a4 = keyed.acquire('a.example');
  a1();
  a1();
  const a4release = await a4;
  assert.equal(keyed.inUse('a.example'), 2);
  a2();
  a4release();
  b1();
  assert.equal(keyed.size, 0, 'the map shrinks back to empty');

  const timedOut = new KeyedSemaphore(1);
  const held = await timedOut.acquire('c.example');
  await rejectsWith(timedOut.acquire('d.example', { signal: AbortSignal.abort() }));
  assert.equal(timedOut.size, 1, 'a failed acquire on a new key leaves no entry');
  held();
  assert.equal(timedOut.size, 0);
});

// ── Deadlines ─────────────────────────────────────────────────────────────────────────────────

test('limits: deadline arithmetic follows the injected clock', () => {
  const clock = fakeClock(1_000);
  const deadline = createDeadline(10_000, undefined, clock.now);
  try {
    assert.equal(deadline.at, 11_000);
    assert.equal(deadline.remaining(), 10_000);
    assert.equal(deadline.elapsedFraction(), 0);
    clock.advance(2_500);
    assert.equal(deadline.remaining(), 7_500);
    assert.equal(deadline.elapsedFraction(), 0.25);
    assert.equal(deadline.expired(), false);
    clock.advance(7_500);
    assert.equal(deadline.remaining(), 0);
    assert.equal(deadline.elapsedFraction(), 1);
    assert.equal(deadline.expired(), true);
    clock.advance(5_000);
    assert.equal(deadline.remaining(), 0);
    assert.equal(deadline.elapsedFraction(), 1);
  } finally {
    deadline.dispose();
  }
});

test('limits: deadline signal aborts on time or with the parent; dispose leaves no timer', async () => {
  const before = timers();
  const short = createDeadline(20);
  await new Promise((resolve) => short.signal.addEventListener('abort', resolve, { once: true }));
  assert.equal((short.signal.reason as Error).name, 'TimeoutError');
  assert.equal(timers(), before);

  const parent = new AbortController();
  const linked = createDeadline(60_000, parent.signal);
  assert.equal(timers(), before + 1);
  parent.abort(new Error('client went away'));
  assert.equal(linked.signal.aborted, true);
  assert.equal((linked.signal.reason as Error).message, 'client went away');
  assert.equal(timers(), before, 'parent abort clears the timer');

  const disposed = createDeadline(60_000, new AbortController().signal);
  disposed.dispose();
  disposed.dispose();
  assert.equal(timers(), before);
  assert.equal(disposed.signal.aborted, false);

  assert.equal(createDeadline(60_000, AbortSignal.abort()).signal.aborted, true);
  assert.equal(timers(), before);
});

test('limits: profiles, overrides and the bundle', () => {
  assert.equal(MODE_PROFILE.discovery.deadlineMs, 8_000);
  assert.equal(MODE_PROFILE.balanced.deadlineMs, 15_000);
  assert.equal(MODE_PROFILE.deep.deadlineMs, 20_000);
  const profiles = resolveModeProfiles({ balanced: { deadlineMs: 300 } });
  assert.equal(profiles.balanced.deadlineMs, 300);
  assert.equal(profiles.balanced.pages, 5);
  assert.deepEqual(profiles.deep, MODE_PROFILE.deep);

  const limits = createSearchLimits({ rateLimitWindowMs: 60_000, rateLimitMax: 20 });
  assert.equal(limits.searches.max, 2);
  assert.equal(limits.searches.maxQueue, 4);
  assert.equal(limits.provider.max, 2);
  assert.equal(limits.provider.maxQueue, Number.POSITIVE_INFINITY);
  assert.equal(limits.fetchPerHost.maxPerKey, 2);
  for (let i = 0; i < 20; i += 1) assert.equal(limits.clientRate.check('c').allowed, true);
  assert.equal(limits.clientRate.check('c').allowed, false);
  for (let i = 0; i < PROCESS_RATE_MAX; i += 1) assert.equal(limits.processRate.check('process').allowed, true);
  assert.equal(limits.processRate.check('process').allowed, false);
});

// ── The orchestrator, with seams ──────────────────────────────────────────────────────────────

const CONFIG = loadSearchConfig({ HOST: '127.0.0.1', WEB_SEARCH_ENABLED: 'true' }) as EnabledSearchConfig;
const READY: Availability = { check: async () => ({ available: true, state: 'ready' }) };
const hanging: SearchExecutor = (_plan, context) =>
  new Promise((_resolve, reject) => {
    if (context.signal.aborted) reject(context.signal.reason);
    context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true });
  });
const discovery = (query = 'node fs readFile') => webSearchInputSchema.parse({ query, mode: 'discovery' });

test('limits: a 300 ms test profile times out, reports TIMEOUT and frees the slot', async () => {
  const limits = createSearchLimits({ rateLimitWindowMs: 60_000, rateLimitMax: 20 });
  const before = timers();
  const service = createWebSearchService({
    config: CONFIG,
    executor: hanging,
    availability: READY,
    logger: silentLogger,
    limits,
    modeProfile: { discovery: { deadlineMs: 300 } }
  });
  const started = Date.now();
  const error = toSearchToolError(await rejectsWith(service(discovery(), { signal: new AbortController().signal, clientIp: '127.0.0.1' })));
  const elapsed = Date.now() - started;
  assert.equal(error.type, 'TIMEOUT');
  assert.ok(elapsed >= 250 && elapsed < 1_500, `elapsed ${elapsed}`);
  assert.equal(limits.searches.inUse, 0);
  assert.equal(limits.searches.queued, 0);
  assert.equal(timers(), before, 'the deadline timer was cleared');
});

test('limits: a client abort while queued frees the queue position; an abort while running frees the slot', async () => {
  const limits = createSearchLimits({ rateLimitWindowMs: 60_000, rateLimitMax: 20 });
  const service = createWebSearchService({ config: CONFIG, executor: hanging, availability: READY, logger: silentLogger, limits });
  const held = [await limits.searches.acquire(), await limits.searches.acquire()];

  const queuedCaller = new AbortController();
  const queued = service(discovery(), { signal: queuedCaller.signal, clientIp: '127.0.0.1' });
  await waitFor(() => limits.searches.queued === 1, 'one queued search');
  queuedCaller.abort();
  assert.equal(toSearchToolError(await rejectsWith(queued)).type, 'ABORTED');
  assert.equal(limits.searches.queued, 0);

  for (const release of held) release();
  const runningCaller = new AbortController();
  const running = service(discovery(), { signal: runningCaller.signal, clientIp: '127.0.0.1' });
  await waitFor(() => limits.searches.inUse === 1, 'one running search');
  runningCaller.abort();
  assert.equal(toSearchToolError(await rejectsWith(running)).type, 'ABORTED');
  assert.equal(limits.searches.inUse, 0);
});

test('limits: rate limits are checked before readiness; readiness before the slot', async () => {
  const limits = createSearchLimits({ rateLimitWindowMs: 60_000, rateLimitMax: 1 });
  let probes = 0;
  const down: Availability = {
    check: async () => {
      probes += 1;
      return { available: false, state: 'unavailable', reason: 'unreachable' };
    }
  };
  const service = createWebSearchService({ config: CONFIG, executor: hanging, availability: down, logger: silentLogger, limits });
  const held = [await limits.searches.acquire(), await limits.searches.acquire()];
  const ctx = { signal: new AbortController().signal, clientIp: '192.0.2.1' };
  try {
    assert.equal(toSearchToolError(await rejectsWith(service(discovery(), ctx))).type, 'SEARCH_UNAVAILABLE');
    assert.equal(limits.searches.queued, 0, 'an unavailable backend never queues');
    const limited = toSearchToolError(await rejectsWith(service(discovery(), ctx)));
    assert.equal(limited.type, 'SEARCH_RATE_LIMITED');
    assert.equal(limited.retryable, true);
    assert.equal(limited.info.scope, 'client');
    assert.equal(probes, 1, 'a rate-limited call does not probe');
  } finally {
    for (const release of held) release();
  }
});

// ── Over HTTP ─────────────────────────────────────────────────────────────────────────────────

function errorOf(result: any): { type: string; message: string; retryable: boolean; details?: Record<string, string> } {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent, undefined);
  return JSON.parse(result.content[0].text).error;
}

test('limits: 7 simultaneous searches → 2 running, 4 queued, 1 immediate SEARCH_BUSY; nothing leaks', async () => {
  const mock = await startMockSearxng();
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  const search = createSearchServices(config, silentLogger, { now: fakeClock().now });
  const limits = search.limits!;
  const app = await startSearchApp(config, search);
  try {
    const held: Array<() => void> = [];
    mock.onSearch((_req, res) => {
      held.push(() => sendJson(res, 200, loadFixture('searxng-general.json')));
    });

    const started = Date.now();
    const finished: Array<{ at: number; result: any }> = [];
    const calls = Array.from({ length: 7 }, () =>
      callTool(app.baseUrl, 'web_search', { query: 'node fs readFile', mode: 'discovery' }).then((result) => {
        finished.push({ at: Date.now(), result });
        return result;
      })
    );

    await waitFor(() => held.length === 2 && limits.searches.queued === 4 && finished.length === 1, '2 running, 4 queued, 1 refused');
    assert.equal(limits.searches.inUse, 2);
    assert.equal(limits.provider.inUse, 2);
    const busy = errorOf(finished[0].result);
    assert.deepEqual(busy, {
      type: 'SEARCH_BUSY',
      message: 'Search is busy: too many searches are running or queued. Retry shortly.',
      retryable: true,
      details: { reason: 'queue_full' }
    });
    assert.ok(finished[0].at - started < 1_500, 'refused at once, not after the 3 s wait');

    // Let everything through: the queued four run two at a time.
    mock.onSearch((_req, res) => sendJson(res, 200, loadFixture('searxng-general.json')));
    for (const release of held.splice(0)) release();
    const results = await Promise.all(calls);
    const ok = results.filter((result) => result.structuredContent?.ok === true);
    assert.equal(ok.length, 6);
    assert.equal(results.filter((result) => result.isError).length, 1);

    assert.equal(limits.searches.inUse, 0);
    assert.equal(limits.searches.queued, 0);
    assert.equal(limits.provider.inUse, 0);
    assert.equal(limits.provider.queued, 0);
  } finally {
    await app.stop();
    await mock.close();
  }
});

test('limits: the 21st search from one client in a window → SEARCH_RATE_LIMITED; web_fetch still works', async () => {
  const mock = await startMockSearxng();
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  const search = createSearchServices(config, silentLogger, { now: fakeClock().now });
  const app = await startSearchApp(config, search);
  try {
    for (let i = 0; i < 20; i += 1) {
      const result = await callTool(app.baseUrl, 'web_search', { query: `node fs readFile ${i}`, mode: 'discovery' });
      assert.equal(result.structuredContent?.ok, true, `search ${i + 1}`);
    }

    const limited = errorOf(await callTool(app.baseUrl, 'web_search', { query: 'node fs readFile', mode: 'discovery' }));
    assert.equal(limited.type, 'SEARCH_RATE_LIMITED');
    assert.equal(limited.retryable, true);
    assert.equal(limited.details?.scope, 'client');
    assert.match(limited.details?.retryAfterSeconds ?? '', /^\d+$/);
    assert.equal(mock.requests.filter((r) => r.path === '/search' && r.form.has('q')).length, 20, 'the 21st never reached the backend');

    // web_fetch is not limited by the search limiter: it runs and returns its own result.
    const { status, json } = await rpc(app.baseUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'web_fetch', arguments: { url: 'http://127.0.0.1:9/' } }
    });
    assert.equal(status, 200);
    const text: string = json.result.content[0].text;
    assert.doesNotMatch(text, /SEARCH_RATE_LIMITED|Too Many Requests|not found/i);
    assert.match(text, /127\.0\.0\.1|blocked|private|not allowed|loopback/i, text);
    assert.equal(search.limits!.searches.inUse, 0);
  } finally {
    await app.stop();
    await mock.close();
  }
});

test('limits: the 31st search in a minute across many X-Forwarded-For values → SEARCH_RATE_LIMITED', async () => {
  const mock = await startMockSearxng();
  // A high per-client limit isolates the process-wide cap.
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin, WEB_SEARCH_RATE_LIMIT_MAX: '1000' });
  const search = createSearchServices(config, silentLogger, { now: fakeClock().now });
  const app = await startSearchApp(config, search);
  const call = (i: number) =>
    rpc(
      app.baseUrl,
      { jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'web_search', arguments: { query: `q ${i}`, mode: 'discovery' } } },
      { 'X-Forwarded-For': `198.51.100.${i}` }
    ).then(({ json }) => json.result);
  try {
    for (let i = 1; i <= 30; i += 1) {
      assert.equal((await call(i)).structuredContent?.ok, true, `search ${i}`);
    }
    const limited = errorOf(await call(31));
    assert.equal(limited.type, 'SEARCH_RATE_LIMITED');
    assert.equal(limited.details?.scope, 'process');
    assert.equal(mock.requests.filter((r) => r.path === '/search' && r.form.has('q')).length, 30);
  } finally {
    await app.stop();
    await mock.close();
  }
});

test('limits: backend down → SEARCH_UNAVAILABLE without taking or waiting for a slot', async () => {
  const mock = await startMockSearxng();
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
  const search = createSearchServices(config, silentLogger, { now: fakeClock().now });
  const limits = search.limits!;
  const app = await startSearchApp(config, search);
  // Every slot taken and the queue full: any call that reached the slot would get SEARCH_BUSY.
  const held = [await limits.searches.acquire(), await limits.searches.acquire()];
  const waiting = new AbortController();
  const queued = Array.from({ length: 4 }, () => limits.searches.acquire({ signal: waiting.signal }).catch(() => undefined));
  try {
    mock.setDown(true);
    const started = Date.now();
    const error = errorOf(await callTool(app.baseUrl, 'web_search', { query: 'node fs readFile', mode: 'discovery' }));
    assert.equal(error.type, 'SEARCH_UNAVAILABLE');
    assert.deepEqual(error.details, { state: 'unavailable', reason: 'unreachable' });
    assert.ok(Date.now() - started < 2_000);
    assert.equal(limits.searches.inUse, 2);
    assert.equal(limits.searches.queued, 4);
  } finally {
    waiting.abort();
    await Promise.all(queued);
    for (const release of held) release();
    assert.equal(limits.searches.inUse, 0);
    assert.equal(limits.searches.queued, 0);
    await app.stop();
    await mock.close();
  }
});

test('limits: a metered provider that cannot get a provider slot in time is never dispatched', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wfm-limits-'));
  const dbPath = path.join(dir, 'state', 'search-usage.sqlite');
  const clock = fakeClock();
  initLedger({ dbPath, now: clock.now });
  const ledger = openLedger({ dbPath, now: clock.now });
  ledger.attest('brave', { safeguards: true, terms: true, usageFloor: 0 });
  const mock = await startMockSearxng();
  const api = await startMockApi();
  api.respond((_req, res) => sendJson(res, 500, {}));
  const limits = createSearchLimits({ rateLimitWindowMs: 60_000, rateLimitMax: 20 });
  let meterFetches = 0;
  const config = searchTestConfig({
    SEARXNG_BASE_URL: mock.baseUrl.origin,
    WEB_SEARCH_BRAVE_ENABLED: 'true',
    BRAVE_SEARCH_API_KEY: SYNTHETIC_KEYS.brave
  });
  // 5 s deadline: Brave (4 s timeout + 0.5 s margin) passes the router's check but may wait only ~0.5 s.
  const search = createSearchServices(config, silentLogger, {
    now: clock.now,
    ledger,
    limits,
    modeProfile: { discovery: { deadlineMs: 5_000 } },
    meterBaseUrls: { brave: api.baseUrl },
    meterFetchFn: (input, init) => {
      meterFetches += 1;
      return fetch(input, init);
    }
  });
  const app = await startSearchApp(config, search);
  const held = [await limits.provider.acquire(), await limits.provider.acquire()];
  try {
    const pending = callTool(app.baseUrl, 'web_search', { query: 'election results', category: 'news', mode: 'discovery' });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    for (const release of held) release();
    const result = await pending;
    assert.equal(result.structuredContent?.ok, true, JSON.stringify(result));
    assert.equal(result.structuredContent.diagnostics.provider.used, 'searxng');
    assert.deepEqual(result.structuredContent.diagnostics.provider.fallbacks[0], { provider: 'brave', reason: 'timeout' });
    assert.equal(api.requests.length, 0, 'nothing reached the metered provider');
    assert.equal(meterFetches, 0);
    assert.equal(limits.provider.inUse, 0);
    assert.equal(limits.searches.inUse, 0);
  } finally {
    await app.stop();
    await mock.close();
    await api.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
