import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { initLedger, openLedger, type UsageLedger } from '../src/search/ledger.js';
import { createMeter } from '../src/search/meter.js';
import { loadPricing } from '../src/search/pricing.js';
import {
  AUTO_RECONCILE_BACKOFF_MS,
  AUTO_RECONCILE_INTERVAL_MS,
  AUTO_RECONCILE_LEASE_MS,
  createTavilyReconciler,
  reconcileTavily
} from '../src/search/tavily-reconcile.js';
import { fakeClock, loadFixture, recordingLogger, silentLogger } from './search-helpers.js';
import { SYNTHETIC_KEYS } from './search-meter-helpers.js';

/**
 * Automatic Tavily reconciliation (owner-approved 2026-12-20, safeguard 1). Every request goes to an
 * injected fetch; nothing here can reach api.tavily.com.
 */

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wfm-reconcile-'));
  const dbPath = path.join(dir, 'state', 'search-usage.sqlite');
  const clock = fakeClock();
  initLedger({ dbPath, now: clock.now });
  const ledger = openLedger({ dbPath, now: clock.now });
  return { dir, dbPath, clock, ledger, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function attestTavily(ledger: UsageLedger) {
  ledger.attest('tavily', { safeguards: true, terms: true, usageFloor: 0 });
}

const goodUsage = () => loadFixture<any>('tavily-usage.json');

function fakeFetch(respond: () => { status: number; body: unknown } | Promise<never>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fn: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
    const result = await respond();
    return new Response(typeof result.body === 'string' ? result.body : JSON.stringify(result.body), { status: result.status });
  };
  return { fn, calls };
}

function meterFor(ledger: UsageLedger, now: () => number) {
  return createMeter({
    ledger,
    pricing: loadPricing(),
    keys: { ...SYNTHETIC_KEYS },
    allowances: { brave: 4_500_000, exa: 9_000_000, tavily: 900 },
    dailyFraction: 0.1,
    logger: silentLogger,
    now
  });
}

function manualTimers() {
  const pending: Array<{ callback: () => void; ms: number; unrefed: boolean; cleared: boolean }> = [];
  return {
    pending,
    setTimer: (callback: () => void, ms: number) => {
      const timer = { callback, ms, unrefed: false, cleared: false, unref() { timer.unrefed = true; } };
      pending.push(timer);
      return timer;
    },
    clearTimer: (timer: object) => {
      (timer as { cleared: boolean }).cleared = true;
    }
  };
}

test('reconciler: good then bad response makes Tavily unusable at once; the older confirmation never wins', async () => {
  const t = setup();
  try {
    attestTavily(t.ledger);
    const meter = meterFor(t.ledger, t.clock.now);
    let body: unknown = goodUsage();
    const api = fakeFetch(() => ({ status: 200, body }));
    const base = { ledger: t.ledger, apiKey: SYNTHETIC_KEYS.tavily, fetchFn: api.fn, now: t.clock.now };

    assert.equal((await reconcileTavily(base)).kind, 'confirmed_off');
    assert.deepEqual(meter.usable('tavily'), { usable: true });

    for (const [label, next, expected] of [
      ['malformed JSON', '{not json', 'unconfirmed'],
      ['account missing', { account: 'nope' }, 'unconfirmed'],
      ['paygo field absent', (() => { const u = goodUsage(); delete u.account.paygo_limit; return u; })(), 'unconfirmed'],
      ['HTTP 401', null, 'unconfirmed']
    ] as const) {
      // Restore a confirmation one minute later, then a newer bad answer one minute after that.
      t.clock.advance(60_000);
      body = goodUsage();
      assert.equal((await reconcileTavily(base)).kind, 'confirmed_off');
      assert.deepEqual(meter.usable('tavily'), { usable: true });

      t.clock.advance(60_000);
      const outcome =
        next === null
          ? await reconcileTavily({ ...base, fetchFn: fakeFetch(() => ({ status: 401, body: { detail: 'bad key' } })).fn })
          : await (async () => {
              body = next;
              return reconcileTavily(base);
            })();
      assert.equal(outcome.kind, expected, label);
      assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' }, label);
      assert.equal(t.ledger.latestReport('tavily')?.paygoConfirmedOff, false, label);
    }

    // The same instant as the good report: the newer row still wins (ORDER BY fetched_at, id).
    body = goodUsage();
    await reconcileTavily(base);
    body = '{';
    await reconcileTavily(base);
    assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' });
  } finally {
    t.ledger.close();
    t.cleanup();
  }
});

test('reconciler: positive PayGo blocks Tavily; no response keeps the old report until it expires', async () => {
  const t = setup();
  try {
    attestTavily(t.ledger);
    const meter = meterFor(t.ledger, t.clock.now);
    const good = fakeFetch(() => ({ status: 200, body: goodUsage() }));
    assert.equal((await reconcileTavily({ ledger: t.ledger, apiKey: SYNTHETIC_KEYS.tavily, fetchFn: good.fn, now: t.clock.now })).kind, 'confirmed_off');

    for (const [status, reason] of [[503, 'http_server_error'], [429, 'rate_limited']] as const) {
      const out = await reconcileTavily({ ledger: t.ledger, apiKey: SYNTHETIC_KEYS.tavily, fetchFn: fakeFetch(() => ({ status, body: {} })).fn, now: t.clock.now });
      assert.deepEqual(out, { kind: 'no_response', reason });
    }
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
    const started = Date.now();
    assert.deepEqual(await reconcileTavily({ ledger: t.ledger, apiKey: SYNTHETIC_KEYS.tavily, fetchFn: hang, now: t.clock.now, timeoutMs: 50 }), {
      kind: 'no_response',
      reason: 'timeout'
    });
    assert.ok(Date.now() - started < 2_000, 'the timeout bounds the request');
    assert.deepEqual(meter.usable('tavily'), { usable: true }, 'no response records nothing');

    t.clock.advance(24 * 60 * 60 * 1000 + 1);
    assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' }, 'stale after 24 h');

    const paygo = goodUsage();
    paygo.account.paygo_usage = 3;
    const out = await reconcileTavily({ ledger: t.ledger, apiKey: SYNTHETIC_KEYS.tavily, fetchFn: fakeFetch(() => ({ status: 200, body: paygo })).fn, now: t.clock.now });
    assert.equal(out.kind, 'paygo_enabled');
    assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'paygo_enabled' });

    // A later confirming answer records a report but never clears the block.
    t.clock.advance(60_000);
    assert.equal((await reconcileTavily({ ledger: t.ledger, apiKey: SYNTHETIC_KEYS.tavily, fetchFn: good.fn, now: t.clock.now })).kind, 'confirmed_off');
    assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'paygo_enabled' });
  } finally {
    t.ledger.close();
    t.cleanup();
  }
});

test('reconciler: not eligible without an attestation or a healthy ledger: no request at all', async () => {
  const t = setup();
  try {
    const api = fakeFetch(() => ({ status: 200, body: goodUsage() }));
    const timers = manualTimers();
    const reconciler = createTavilyReconciler({
      ledger: t.ledger,
      apiKey: SYNTHETIC_KEYS.tavily,
      logger: silentLogger,
      now: t.clock.now,
      fetchFn: api.fn,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer
    });
    assert.equal(await reconciler.runOnce(), 'skipped_not_eligible');
    assert.equal(api.calls.length, 0);

    const missing = openLedger({ dbPath: path.join(t.dir, 'none', 'search-usage.sqlite'), now: t.clock.now });
    const unhealthy = createTavilyReconciler({ ledger: missing, apiKey: SYNTHETIC_KEYS.tavily, logger: silentLogger, fetchFn: api.fn, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    assert.equal(await unhealthy.runOnce(), 'skipped_not_eligible');
    assert.equal(api.calls.length, 0);
  } finally {
    t.ledger.close();
    t.cleanup();
  }
});

test('reconciler: single-flight in one process and a lease across two ledger handles', async () => {
  const t = setup();
  try {
    attestTavily(t.ledger);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = fakeFetch(async () => {
      await gate;
      return { status: 200, body: goodUsage() } as never;
    });
    const timers = manualTimers();
    const make = (ledger: UsageLedger) =>
      createTavilyReconciler({ ledger, apiKey: SYNTHETIC_KEYS.tavily, logger: silentLogger, now: t.clock.now, fetchFn: api.fn, setTimer: timers.setTimer, clearTimer: timers.clearTimer });

    const first = make(t.ledger);
    const a = first.runOnce();
    const b = first.runOnce();
    assert.equal(await b, 'skipped_in_flight');
    assert.equal(first.status().running, true);

    // A second process (its own connection to the same ledger file) sees the lease.
    const otherLedger = openLedger({ dbPath: t.dbPath, now: t.clock.now });
    try {
      const second = make(otherLedger);
      assert.equal(await second.runOnce(), 'skipped_lease');
      release();
      assert.equal(((await a) as { kind: string }).kind, 'confirmed_off');
      assert.equal(api.calls.length, 1, 'one request between both processes');

      assert.equal(await second.runOnce(), 'skipped_lease', 'the lease holds for 10 minutes');
      t.clock.advance(AUTO_RECONCILE_LEASE_MS + 1);
      assert.equal(((await second.runOnce()) as { kind: string }).kind, 'confirmed_off');
      assert.equal(api.calls.length, 2);
    } finally {
      otherLedger.close();
    }
  } finally {
    t.ledger.close();
    t.cleanup();
  }
});

test('reconciler: schedule, back-off, unref and stop', async () => {
  const t = setup();
  try {
    attestTavily(t.ledger);
    let status = 503;
    const api = fakeFetch(() => ({ status, body: goodUsage() }));
    const timers = manualTimers();
    const reconciler = createTavilyReconciler({
      ledger: t.ledger,
      apiKey: SYNTHETIC_KEYS.tavily,
      logger: silentLogger,
      now: t.clock.now,
      random: () => 0,
      fetchFn: api.fn,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer
    });
    reconciler.start();
    reconciler.start();
    assert.equal(timers.pending.length, 1, 'start is idempotent');
    assert.equal(timers.pending[0].ms, 2_000, 'no fresh report: first run within seconds');
    assert.equal(timers.pending[0].unrefed, true, 'never keeps the process alive');
    assert.equal(api.calls.length, 0, 'start itself sends nothing');

    const fire = async () => {
      const timer = timers.pending.at(-1)!;
      timer.callback();
      // Let runOnce and its rescheduling settle.
      for (let i = 0; i < 20 && timers.pending.at(-1) === timer; i += 1) await new Promise((r) => setImmediate(r));
    };

    const expected = [...AUTO_RECONCILE_BACKOFF_MS, AUTO_RECONCILE_BACKOFF_MS.at(-1)!];
    for (const delay of expected) {
      t.clock.advance(AUTO_RECONCILE_LEASE_MS + 1);
      await fire();
      assert.equal(timers.pending.at(-1)!.ms, delay);
    }
    assert.equal(reconciler.status().consecutiveFailures, expected.length);

    status = 200;
    t.clock.advance(AUTO_RECONCILE_LEASE_MS + 1);
    await fire();
    assert.equal(timers.pending.at(-1)!.ms, AUTO_RECONCILE_INTERVAL_MS, 'success: next run in 12 h (+ jitter)');
    assert.equal(reconciler.status().consecutiveFailures, 0);
    assert.equal(reconciler.status().lastOutcome, 'confirmed_off');
    assert.ok(reconciler.status().lastSuccessAt);

    reconciler.stop();
    assert.equal(timers.pending.at(-1)!.cleared, true);
    assert.equal(reconciler.status().nextRunAt, null);
    assert.equal(reconciler.status().enabled, false);

    // A restart with a fresh report waits until about 12 h after it.
    const restarted = createTavilyReconciler({
      ledger: t.ledger,
      apiKey: SYNTHETIC_KEYS.tavily,
      logger: silentLogger,
      now: t.clock.now,
      random: () => 0,
      fetchFn: api.fn,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer
    });
    t.clock.advance(60 * 60 * 1000);
    restarted.start();
    assert.equal(timers.pending.at(-1)!.ms, AUTO_RECONCILE_INTERVAL_MS - 60 * 60 * 1000);
    restarted.stop();
  } finally {
    t.ledger.close();
    t.cleanup();
  }
});

test('reconciler: logs carry outcome kinds and numbers, never the key or the response body', async () => {
  const t = setup();
  try {
    attestTavily(t.ledger);
    const recording = recordingLogger();
    const responses: Array<{ status: number; body: unknown }> = [
      { status: 200, body: goodUsage() },
      { status: 200, body: `{"secret":"${SYNTHETIC_KEYS.tavily}"` },
      { status: 401, body: { detail: `invalid key ${SYNTHETIC_KEYS.tavily}` } },
      { status: 503, body: {} },
      { status: 200, body: (() => { const u = goodUsage(); u.account.paygo_limit = 10; return u; })() }
    ];
    let i = 0;
    const api = fakeFetch(() => responses[i++]);
    const timers = manualTimers();
    const reconciler = createTavilyReconciler({
      ledger: t.ledger,
      apiKey: SYNTHETIC_KEYS.tavily,
      logger: recording.logger,
      now: t.clock.now,
      fetchFn: api.fn,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer
    });
    for (let n = 0; n < responses.length; n += 1) {
      await reconciler.runOnce();
      t.clock.advance(AUTO_RECONCILE_LEASE_MS + 1);
    }
    assert.equal(api.calls.length, responses.length);
    assert.equal(api.calls[0].headers.Authorization, `Bearer ${SYNTHETIC_KEYS.tavily}`, 'the key goes only in the header');
    const logged = JSON.stringify(recording.lines);
    assert.ok(!logged.includes(SYNTHETIC_KEYS.tavily));
    assert.ok(!logged.includes('tvly-'));
    assert.ok(!logged.includes('secret'));
    assert.match(logged, /ENABLED/);
    assert.equal(recording.lines.length, responses.length, 'one line per run');
  } finally {
    t.ledger.close();
    t.cleanup();
  }
});

test('reconciler wiring: created only for an enabled Tavily; never started under the test runner unless asked', async () => {
  const { createSearchServices } = await import('../src/search/web-search.js');
  const { searchTestConfig } = await import('./search-app-helpers.js');
  const t = setup();
  try {
    attestTavily(t.ledger);
    const base = { SEARXNG_BASE_URL: 'http://127.0.0.1:9', WEB_SEARCH_EXA_ENABLED: 'true', EXA_API_KEY: SYNTHETIC_KEYS.exa };
    let calls = 0;
    const meterFetchFn: typeof fetch = async () => {
      calls += 1;
      throw new Error('no network in this test');
    };

    const exaOnly = createSearchServices(searchTestConfig(base), silentLogger, { ledger: t.ledger, meterFetchFn, searxngEngineUsage: null });
    assert.equal(exaOnly.tavilyReconciler, undefined, 'Tavily disabled: no reconciler, no timer');
    exaOnly.close();

    const withTavily = searchTestConfig({ ...base, WEB_SEARCH_TAVILY_ENABLED: 'true', TAVILY_API_KEY: SYNTHETIC_KEYS.tavily });
    const idle = createSearchServices(withTavily, silentLogger, { ledger: t.ledger, meterFetchFn, searxngEngineUsage: null });
    assert.ok(idle.tavilyReconciler);
    assert.equal(idle.tavilyReconciler.status().nextRunAt, null, 'not started under the test runner');
    idle.close();

    const timers = manualTimers();
    const started = createSearchServices(withTavily, silentLogger, {
      ledger: t.ledger,
      meterFetchFn,
      searxngEngineUsage: null,
      tavilyReconciler: { setTimer: timers.setTimer, clearTimer: timers.clearTimer }
    });
    assert.equal(timers.pending.length, 1);
    started.close();
    assert.equal(timers.pending[0].cleared, true, 'close() stops the timer');
    assert.equal(started.tavilyReconciler?.status().enabled, false);
    assert.equal(calls, 0);

    const disabled = createSearchServices(withTavily, silentLogger, { ledger: t.ledger, meterFetchFn, searxngEngineUsage: null, tavilyReconciler: null });
    assert.equal(disabled.tavilyReconciler, undefined);
    disabled.close();
  } finally {
    t.ledger.close();
    t.cleanup();
  }
});

test('reconciler (review fixes): an oversized body, a redirect or a clock step back never keeps an older confirmation', async () => {
  const t = setup();
  try {
    attestTavily(t.ledger);
    const meter = meterFor(t.ledger, t.clock.now);
    const base = { ledger: t.ledger, apiKey: SYNTHETIC_KEYS.tavily, now: t.clock.now };
    const good = fakeFetch(() => ({ status: 200, body: goodUsage() }));
    const confirm = async () => {
      assert.equal((await reconcileTavily({ ...base, fetchFn: good.fn })).kind, 'confirmed_off');
      assert.deepEqual(meter.usable('tavily'), { usable: true });
    };

    await confirm();
    const huge = 'x'.repeat(2 * 1024 * 1024);
    for (const status of [200, 401]) {
      const out = await reconcileTavily({ ...base, fetchFn: fakeFetch(() => ({ status, body: huge })).fn });
      assert.equal(out.kind, 'unconfirmed', `oversized body at ${status}`);
      assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' });
      await confirm();
    }

    const redirect: typeof fetch = async (_input, init) => {
      assert.equal(init?.redirect, 'manual', 'redirects are never followed with the key');
      return new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/usage' } });
    };
    assert.equal((await reconcileTavily({ ...base, fetchFn: redirect })).kind, 'unconfirmed');
    assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' });

    // The clock steps back 5 s between a confirmation and a newer malformed answer.
    await confirm();
    t.clock.advance(-5_000);
    await reconcileTavily({ ...base, fetchFn: fakeFetch(() => ({ status: 200, body: '{' })).fn });
    assert.equal(t.ledger.latestReport('tavily')?.paygoConfirmedOff, false, 'the newest write wins, not the newest timestamp');
    assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' });

    // A confirmation stamped well ahead of this clock is not trusted as fresh.
    t.clock.advance(60 * 60 * 1000);
    await confirm();
    t.clock.advance(-60 * 60 * 1000);
    assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' });
  } finally {
    t.ledger.close();
    t.cleanup();
  }
});

test('lease (review fix): a lease stamped slightly in the future still counts as held', async () => {
  const t = setup();
  try {
    assert.equal(t.ledger.claimLease('job', AUTO_RECONCILE_LEASE_MS), true);
    t.clock.advance(-60_000);
    assert.equal(t.ledger.claimLease('job', AUTO_RECONCILE_LEASE_MS), false, 'clock stepped back 1 min: still held');
    t.clock.advance(-24 * 60 * 60 * 1000);
    assert.equal(t.ledger.claimLease('job', AUTO_RECONCILE_LEASE_MS), true, 'a lease far in the future is taken over');
  } finally {
    t.ledger.close();
    t.cleanup();
  }
});
