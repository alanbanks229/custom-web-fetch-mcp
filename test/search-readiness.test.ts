import test from 'node:test';
import assert from 'node:assert/strict';

import { createReadiness } from '../src/search/readiness.js';
import type { ProbeResult, SearchProvider } from '../src/search/types.js';
import { fakeClock, recordingLogger, silentLogger } from './search-helpers.js';

function fakeProvider(initial: ProbeResult = { kind: 'ready' }) {
  let next: ProbeResult | Error = initial;
  let probes = 0;
  let describes = 0;
  const pending: Array<() => void> = [];
  let hold = false;
  const provider: SearchProvider = {
    name: 'searxng',
    search: async () => {
      throw new Error('not used');
    },
    probe: async () => {
      probes += 1;
      if (hold) {
        await new Promise<void>((resolve) => pending.push(resolve));
      }
      if (next instanceof Error) throw next;
      return next;
    },
    describe: async () => {
      describes += 1;
      return { engines: [] };
    }
  };
  return {
    provider,
    set: (value: ProbeResult | Error) => {
      next = value;
    },
    hold: (value: boolean) => {
      hold = value;
    },
    release: () => pending.splice(0).forEach((resolve) => resolve()),
    probes: () => probes,
    describes: () => describes
  };
}

test('readiness: starts as starting; first refresh probes; cached within TTL; expiry re-probes', async () => {
  const clock = fakeClock();
  const fake = fakeProvider();
  const readiness = createReadiness({ provider: fake.provider, logger: silentLogger, now: clock.now });
  assert.deepEqual(readiness.current(), { kind: 'starting' });

  assert.deepEqual(await readiness.refreshIfStale(), { kind: 'ready' });
  assert.equal(fake.probes(), 1);
  assert.equal(readiness.current().checkedAt, clock.now());

  clock.advance(29_999);
  await readiness.refreshIfStale();
  assert.equal(fake.probes(), 1, 'ready TTL is 30 s');

  clock.advance(1);
  await readiness.refreshIfStale();
  assert.equal(fake.probes(), 2);

  fake.set({ kind: 'unavailable', reason: 'unreachable' });
  clock.advance(30_000);
  assert.deepEqual(await readiness.refreshIfStale(), { kind: 'unavailable', reason: 'unreachable' });
  clock.advance(4_999);
  await readiness.refreshIfStale();
  assert.equal(fake.probes(), 3, 'not-ready TTL is 5 s');
  clock.advance(1);
  await readiness.refreshIfStale();
  assert.equal(fake.probes(), 4);
});

test('readiness: 20 concurrent callers share one probe', async () => {
  const fake = fakeProvider();
  fake.hold(true);
  const readiness = createReadiness({ provider: fake.provider, logger: silentLogger, now: fakeClock().now });
  const calls = Array.from({ length: 20 }, (_, i) => (i % 2 ? readiness.refreshIfStale() : readiness.ensureReady()));
  await new Promise((resolve) => setImmediate(resolve));
  fake.release();
  const results = await Promise.all(calls);
  assert.equal(fake.probes(), 1);
  assert.ok(results.every((r) => r.kind === 'ready'));
});

test('readiness: ensureReady does not probe when ready, and probes inside the 5 s TTL when not ready (single-flight)', async () => {
  const clock = fakeClock();
  const fake = fakeProvider();
  const readiness = createReadiness({ provider: fake.provider, logger: silentLogger, now: clock.now });
  await readiness.ensureReady();
  assert.equal(fake.probes(), 1);
  await readiness.ensureReady();
  assert.equal(fake.probes(), 1, 'ready → no probe');

  fake.set({ kind: 'unavailable', reason: 'timeout' });
  readiness.markUnavailable('timeout');
  await readiness.ensureReady();
  assert.equal(fake.probes(), 2);
  clock.advance(1_000);
  fake.hold(true);
  const a = readiness.ensureReady();
  const b = readiness.ensureReady();
  await new Promise((resolve) => setImmediate(resolve));
  fake.release();
  await Promise.all([a, b]);
  assert.equal(fake.probes(), 3, 'inside the not-ready TTL ensureReady still probes, once');
});

test('readiness: passive markUnavailable forces the next refresh to probe', async () => {
  const clock = fakeClock();
  const fake = fakeProvider();
  const readiness = createReadiness({ provider: fake.provider, logger: silentLogger, now: clock.now });
  await readiness.refreshIfStale();
  readiness.markUnavailable('unreachable');
  assert.equal(readiness.current().kind, 'unavailable');
  await readiness.refreshIfStale();
  assert.equal(fake.probes(), 2);
  assert.equal(readiness.current().kind, 'ready');
});

test('readiness: a late probe result does not clobber a newer passive signal', async () => {
  const fake = fakeProvider({ kind: 'unavailable', reason: 'timeout' });
  fake.hold(true);
  const readiness = createReadiness({ provider: fake.provider, logger: silentLogger, now: fakeClock().now });
  const pending = readiness.refreshIfStale();
  await new Promise((resolve) => setImmediate(resolve));
  readiness.markReady(); // a search succeeded meanwhile
  fake.release();
  await pending;
  assert.equal(readiness.current().kind, 'ready');
});

test('readiness: each probe outcome maps to the state; a throwing probe means unreachable', async () => {
  const outcomes: Array<[ProbeResult | Error, unknown]> = [
    [{ kind: 'ready' }, { kind: 'ready' }],
    [{ kind: 'misconfigured', reason: 'json_disabled' }, { kind: 'misconfigured', reason: 'json_disabled' }],
    [{ kind: 'misconfigured', reason: 'unexpected_response' }, { kind: 'misconfigured', reason: 'unexpected_response' }],
    [{ kind: 'unavailable', reason: 'timeout' }, { kind: 'unavailable', reason: 'timeout' }],
    [new Error('boom'), { kind: 'unavailable', reason: 'unreachable' }]
  ];
  for (const [outcome, expected] of outcomes) {
    const fake = fakeProvider();
    fake.set(outcome);
    const readiness = createReadiness({ provider: fake.provider, logger: silentLogger, now: fakeClock().now });
    assert.deepEqual(await readiness.refreshIfStale(), expected);
  }
});

test('readiness: transitions are logged once; describe() starts on each transition to ready', async () => {
  const clock = fakeClock();
  const fake = fakeProvider();
  const { lines, logger } = recordingLogger();
  const readiness = createReadiness({ provider: fake.provider, logger, now: clock.now });
  await readiness.refreshIfStale();
  clock.advance(31_000);
  await readiness.refreshIfStale(); // still ready: no new log
  readiness.markReady();
  assert.equal(lines.filter((l) => l.level === 'info').length, 1);
  assert.equal(fake.describes(), 1);

  readiness.markUnavailable('unreachable');
  readiness.markUnavailable('unreachable');
  assert.equal(lines.filter((l) => l.level === 'warn').length, 1);
  assert.deepEqual(lines.find((l) => l.level === 'warn')?.meta, { provider: 'searxng', state: 'unavailable', reason: 'unreachable' });

  await readiness.refreshIfStale();
  assert.equal(lines.filter((l) => l.level === 'info').length, 2);
  assert.equal(fake.describes(), 2);
});
