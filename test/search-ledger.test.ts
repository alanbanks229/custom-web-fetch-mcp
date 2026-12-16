import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

import {
  defaultLedgerPaths,
  exhaustionBlockUntil,
  initLedger,
  openLedger,
  recoverLedger,
  WINDOW_MS,
  type ReserveRequest
} from '../src/search/ledger.js';
import { fakeClock } from './search-helpers.js';

const run = promisify(execFile);
const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'ledger-worker.ts');

function tempLedger(): { dir: string; db: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wfm-ledger-'));
  const db = path.join(dir, 'state', 'search-usage.sqlite');
  return { dir, db, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function request(overrides: Partial<ReserveRequest> = {}): ReserveRequest {
  return {
    provider: 'brave',
    amount: 5_000,
    toolCallId: 'call-1',
    clientKey: 'client-a',
    windowLimit: 4_500_000,
    dailyLimit: 450_000,
    clientDailyLimit: 225_000,
    accountLimit: 4_500_000,
    reportLagMs: 15 * 60 * 1000,
    ...overrides
  };
}

const mode = (file: string) => statSync(file).mode & 0o777;
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

test('ledger: the production path is fixed and refused under the test runner', () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'the test runner sets NODE_TEST_CONTEXT');
  assert.throws(() => openLedger(), /may not be opened from the test runner/);
  assert.throws(() => initLedger(), /may not be opened from the test runner/);
  assert.equal(defaultLedgerPaths().db, path.join(os.userInfo().homedir, '.local', 'state', 'web-fetch-mcp', 'search-usage.sqlite'));
});

test('ledger: init creates owner-only files and refuses to replace them; missing → ledger_missing', () => {
  const t = tempLedger();
  try {
    assert.deepEqual(openLedger({ dbPath: t.db }).health().state, 'ledger_missing');
    const { paths } = initLedger({ dbPath: t.db });
    assert.equal(mode(paths.db), 0o600);
    assert.equal(mode(paths.marker), 0o600);
    assert.equal(mode(paths.dir), 0o700);
    assert.throws(() => initLedger({ dbPath: t.db }), /already exists/);

    rmSync(paths.db);
    assert.throws(() => initLedger({ dbPath: t.db }), /already exists/, 'marker alone also blocks init');

    const ledger = openLedger({ dbPath: t.db });
    assert.equal(ledger.health().state, 'ledger_lost');
    assert.throws(() => ledger.reserve(request()), /not usable/);
  } finally {
    t.cleanup();
  }
});

test('ledger: recover binds a fresh database to the marker; every provider starts unverified', () => {
  const t = tempLedger();
  try {
    const clock = fakeClock();
    initLedger({ dbPath: t.db, now: clock.now });
    let ledger = openLedger({ dbPath: t.db, now: clock.now });
    ledger.attest('brave', { safeguards: true, terms: true, usageFloor: 0 });
    ledger.reserve(request());
    ledger.close();

    rmSync(t.db); // unexpected deletion
    for (const suffix of ['-wal', '-shm']) rmSync(t.db + suffix, { force: true });
    assert.equal(openLedger({ dbPath: t.db }).health().state, 'ledger_lost');
    assert.throws(() => recoverLedger({ dbPath: path.join(t.dir, 'other', 'x.sqlite') }), /No ledger marker/);

    recoverLedger({ dbPath: t.db, now: clock.now });
    ledger = openLedger({ dbPath: t.db, now: clock.now });
    assert.equal(ledger.health().state, 'healthy');
    for (const provider of ['brave', 'exa', 'tavily'] as const) {
      assert.equal(ledger.verification(provider), undefined, `${provider} must be unverified after recover`);
    }
    assert.throws(() => recoverLedger({ dbPath: t.db }), /exists/);
    ledger.close();
  } finally {
    t.cleanup();
  }
});

test('ledger: id mismatch (a database from elsewhere) → ledger_lost', () => {
  const a = tempLedger();
  const b = tempLedger();
  try {
    initLedger({ dbPath: a.db });
    initLedger({ dbPath: b.db });
    writeFileSync(path.join(path.dirname(a.db), 'ledger.id'), readFileSync(path.join(path.dirname(b.db), 'ledger.id')));
    assert.equal(openLedger({ dbPath: a.db }).health().state, 'ledger_lost');
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test('ledger: corrupted file, unknown schema, wrong permissions and read-only file are unhealthy and never rewritten', () => {
  const t = tempLedger();
  try {
    initLedger({ dbPath: t.db });

    chmodSync(t.db, 0o644);
    assert.match(JSON.stringify(openLedger({ dbPath: t.db }).health()), /ledger_unhealthy.*other users/);
    chmodSync(t.db, 0o600);
    chmodSync(path.dirname(t.db), 0o755);
    assert.equal(openLedger({ dbPath: t.db }).health().state, 'ledger_unhealthy');
    chmodSync(path.dirname(t.db), 0o700);

    chmodSync(t.db, 0o400);
    assert.match(JSON.stringify(openLedger({ dbPath: t.db }).health()), /not writable/);
    // SQLite gives its -wal/-shm side files the main file's mode, so a read-only incident leaves them
    // read-only too and the ledger stays unhealthy (fail closed) until the owner restores all three.
    chmodSync(t.db, 0o600);
    assert.equal(openLedger({ dbPath: t.db }).health().state, 'ledger_unhealthy');
    for (const suffix of ['-wal', '-shm']) if (existsSync(t.db + suffix)) chmodSync(t.db + suffix, 0o600);

    const good = openLedger({ dbPath: t.db });
    assert.equal(good.health().state, 'healthy');
    good.close();

    // Unknown schema version.
    const raw = new DatabaseSync(t.db);
    raw.exec("UPDATE meta SET value = '999' WHERE key = 'schema_version'");
    raw.close();
    assert.match(JSON.stringify(openLedger({ dbPath: t.db }).health()), /schema/);

    // Corruption: garbage over the header.
    for (const suffix of ['-wal', '-shm']) rmSync(t.db + suffix, { force: true });
    const bytes = readFileSync(t.db);
    bytes.fill(0x41, 0, 4096);
    writeFileSync(t.db, bytes);
    chmodSync(t.db, 0o600);
    const before = sha(t.db);
    assert.equal(openLedger({ dbPath: t.db }).health().state, 'ledger_unhealthy');
    assert.equal(sha(t.db), before, 'an unhealthy ledger is never rewritten');
    assert.ok(existsSync(t.db));
  } finally {
    t.cleanup();
  }
});

test('ledger: reservations count immediately; rolling 31-day window, daily and per-client caps', () => {
  const t = tempLedger();
  try {
    const clock = fakeClock();
    initLedger({ dbPath: t.db, now: clock.now });
    const ledger = openLedger({ dbPath: t.db, now: clock.now });

    const limits = { windowLimit: 30_000, dailyLimit: 20_000, clientDailyLimit: 10_000, accountLimit: 1_000_000 };
    assert.ok(ledger.reserve(request(limits)).ok);
    assert.ok(ledger.reserve(request(limits)).ok);
    assert.deepEqual(ledger.reserve(request(limits)), { ok: false, reason: 'client_cap' });
    assert.ok(ledger.reserve(request({ ...limits, clientKey: 'client-b' })).ok);
    assert.ok(ledger.reserve(request({ ...limits, clientKey: 'client-c' })).ok);
    assert.deepEqual(ledger.reserve(request({ ...limits, clientKey: 'client-d' })), { ok: false, reason: 'daily_cap' });
    assert.equal(ledger.usage('brave').windowUsed, 20_000);

    clock.advance(24 * 60 * 60 * 1000);
    assert.ok(ledger.reserve(request({ ...limits, clientKey: 'client-e' })).ok);
    assert.ok(ledger.reserve(request({ ...limits, clientKey: 'client-e' })).ok);
    assert.deepEqual(ledger.reserve(request({ ...limits, clientKey: 'client-f' })), { ok: false, reason: 'budget_exhausted' });

    clock.advance(WINDOW_MS - 24 * 60 * 60 * 1000 - 1);
    assert.deepEqual(ledger.reserve(request({ ...limits, clientKey: 'client-g' })), { ok: false, reason: 'budget_exhausted' });
    clock.advance(2);
    assert.ok(ledger.reserve(request({ ...limits, clientKey: 'client-g' })).ok, 'first day left the rolling window');
    ledger.close();
  } finally {
    t.cleanup();
  }
});

test('ledger: settle / release / uncertain, external usage and attested floors, persistence across reopen', () => {
  const t = tempLedger();
  try {
    const clock = fakeClock();
    initLedger({ dbPath: t.db, now: clock.now });
    let ledger = openLedger({ dbPath: t.db, now: clock.now });
    const a = ledger.reserve(request());
    const b = ledger.reserve(request());
    const c = ledger.reserve(request());
    assert.ok(a.ok && b.ok && c.ok);
    ledger.markDispatched(a.id);
    ledger.settle(a.id, { amount: 5_000, outcome: 'ok' });
    ledger.release(b.id, 'http_422');
    ledger.markUncertain(c.id, 'timeout');
    assert.throws(() => ledger.settle(a.id, { amount: 1, outcome: 'ok' }), /write failed/, 'a settled row cannot be settled again');
    assert.equal(ledger.health().state, 'ledger_unhealthy', 'a failed write marks the ledger unhealthy for the process');
    ledger.close();

    ledger = openLedger({ dbPath: t.db, now: clock.now });
    assert.equal(ledger.health().state, 'healthy', 'a reopened healthy file is fine');
    const usage = ledger.usage('brave');
    assert.equal(usage.windowUsed, 10_000, 'settled + uncertain count; released does not');
    assert.equal(usage.uncertainCount, 1);

    ledger.recordExternal('brave', 25_000);
    ledger.attest('brave', { safeguards: true, terms: true, usageFloor: 50_000 });
    assert.equal(ledger.usage('brave').windowUsed, 85_000);
    assert.throws(() => ledger.attest('brave', { safeguards: true, terms: false, usageFloor: 0 }), /--terms/);
    assert.ok(ledger.verification('brave'));
    assert.equal(ledger.verification('exa'), undefined);
    assert.doesNotMatch(JSON.stringify(ledger.row(a.id)), /query|http/i);
    ledger.close();
  } finally {
    t.cleanup();
  }
});

test('ledger: a provider report raises the account check once, with lag, and a stale period is ignored', () => {
  const t = tempLedger();
  try {
    const clock = fakeClock(Date.UTC(2026, 11, 16, 12));
    initLedger({ dbPath: t.db, now: clock.now });
    const ledger = openLedger({ dbPath: t.db, now: clock.now });
    const lag = 15 * 60 * 1000;
    const req = (extra: Partial<ReserveRequest> = {}) =>
      request({ provider: 'tavily', amount: 1, windowLimit: 900, dailyLimit: 900, clientDailyLimit: 900, accountLimit: 900, reportLagMs: lag, ...extra });

    // Ten local requests, then the clock moves 2 hours.
    for (let i = 0; i < 10; i += 1) assert.ok(ledger.reserve(req()).ok);
    clock.advance(2 * 60 * 60 * 1000);

    // Report: 895 used account-wide (includes the ten above and other apps), current at now - 5 min.
    ledger.recordReport('tavily', {
      periodStart: Date.UTC(2026, 11, 1),
      periodEnd: Date.UTC(2027, 0, 1),
      used: 895,
      effectiveAt: clock.now() - 5 * 60 * 1000,
      source: 'tavily_usage'
    });
    // Local check alone would allow up to 900 - 10; the account check allows 900 - 895 = 5.
    for (let i = 0; i < 5; i += 1) assert.ok(ledger.reserve(req()).ok, `request ${i} within the account check`);
    assert.deepEqual(ledger.reserve(req()), { ok: false, reason: 'account_cap' });
    assert.equal(ledger.usage('tavily').windowUsed, 15, 'the report never lowers or replaces the local count');

    // A report for a past period is ignored.
    ledger.recordReport('tavily', {
      periodStart: Date.UTC(2026, 10, 1),
      periodEnd: Date.UTC(2026, 11, 1),
      used: 900,
      effectiveAt: Date.UTC(2026, 10, 30),
      source: 'tavily_usage'
    });
    assert.ok(ledger.reserve(req()).ok);
    ledger.close();
  } finally {
    t.cleanup();
  }
});

test('ledger: each block clears only by its own rule', () => {
  const t = tempLedger();
  try {
    const clock = fakeClock(Date.UTC(2026, 11, 16, 12));
    initLedger({ dbPath: t.db, now: clock.now });
    const ledger = openLedger({ dbPath: t.db, now: clock.now });
    const ctx = { keyFingerprint: 'aaaa', pricingVerifiedOn: '2026-12-16' };

    assert.equal(exhaustionBlockUntil(Date.UTC(2026, 11, 16, 12)), Date.UTC(2027, 0, 2));
    assert.equal(exhaustionBlockUntil(Date.UTC(2026, 0, 31, 23)), Date.UTC(2026, 1, 2));

    ledger.block('brave', 'quota_exhausted', { until: exhaustionBlockUntil(clock.now()) });
    assert.equal(ledger.activeBlock('brave', ctx)?.reason, 'quota_exhausted');
    clock.set(Date.UTC(2027, 0, 1, 23, 59));
    assert.equal(ledger.activeBlock('brave', ctx)?.reason, 'quota_exhausted', 'still blocked on the 1st in UTC');
    clock.set(Date.UTC(2027, 0, 2));
    assert.equal(ledger.activeBlock('brave', ctx), undefined);

    ledger.block('exa', 'auth', { keyFingerprint: 'aaaa' });
    assert.equal(ledger.activeBlock('exa', ctx)?.reason, 'auth', 'same key stays blocked after restart');
    assert.equal(ledger.activeBlock('exa', { ...ctx, keyFingerprint: 'bbbb' }), undefined, 'a changed key clears it');

    ledger.block('tavily', 'unexpected_cost', { pricingVerifiedOn: '2026-12-16' });
    clock.advance(1_000);
    ledger.attest('tavily', { safeguards: true, terms: true, usageFloor: 0 });
    assert.equal(ledger.activeBlock('tavily', ctx)?.reason, 'unexpected_cost', 'attestation alone does not clear it');
    assert.equal(ledger.activeBlock('tavily', { ...ctx, pricingVerifiedOn: '2026-12-20' }), undefined, 'newer pricing + newer attestation');

    ledger.block('tavily', 'paygo_enabled', { pricingVerifiedOn: '2026-12-20' });
    clock.advance(1_000);
    ledger.attest('tavily', { safeguards: true, terms: true, usageFloor: 0 });
    const later = { ...ctx, pricingVerifiedOn: '2026-12-21' };
    assert.equal(ledger.activeBlock('tavily', later)?.reason, 'paygo_enabled', 'needs a fresh clean report too');
    ledger.recordReport('tavily', {
      periodStart: 0,
      periodEnd: 1,
      used: 0,
      effectiveAt: clock.now(),
      paygoConfirmedOff: false,
      source: 'tavily_usage'
    });
    assert.equal(ledger.activeBlock('tavily', later)?.reason, 'paygo_enabled', 'a report that does not confirm paygo off keeps it');
    clock.advance(1_000);
    ledger.recordReport('tavily', {
      periodStart: 0,
      periodEnd: 1,
      used: 0,
      effectiveAt: clock.now(),
      paygoConfirmedOff: true,
      planLimit: 1000,
      source: 'tavily_usage'
    });
    assert.equal(ledger.activeBlock('tavily', later), undefined);
    assert.equal(typeof (ledger as unknown as Record<string, unknown>).unblock, 'undefined', 'no generic unblock exists');
    ledger.close();
  } finally {
    t.cleanup();
  }
});

test('ledger: a process killed after reserving (before dispatch) leaves the amount counted', async () => {
  const t = tempLedger();
  try {
    initLedger({ dbPath: t.db });
    const child = run(process.execPath, ['--import', 'tsx', WORKER, 'crash', t.db, '14000'], {
      env: { ...process.env, LEDGER_WORKER: '1' }
    });
    await assert.rejects(child, (error: { signal?: string; stdout?: string }) => error.signal === 'SIGKILL' && /reserved/.test(error.stdout ?? ''));
    const ledger = openLedger({ dbPath: t.db });
    assert.equal(ledger.health().state, 'healthy');
    const usage = ledger.usage('tavily');
    assert.equal(usage.windowUsed, 14_000);
    assert.equal(usage.reservedAmount, 14_000, 'the row stays reserved, never auto-released');
    ledger.close();
  } finally {
    t.cleanup();
  }
});

test('ledger: 2 processes × 25 concurrent reservations against a limit of 30 admit exactly 30', async () => {
  const t = tempLedger();
  try {
    initLedger({ dbPath: t.db });
    const env = { ...process.env, LEDGER_WORKER: '1' };
    const [a, b] = await Promise.all([
      run(process.execPath, ['--import', 'tsx', WORKER, 'race', t.db, '25', '30'], { env }),
      run(process.execPath, ['--import', 'tsx', WORKER, 'race', t.db, '25', '30'], { env })
    ]);
    const admitted = Number(a.stdout.trim()) + Number(b.stdout.trim());
    assert.equal(admitted, 30);
    const ledger = openLedger({ dbPath: t.db });
    assert.equal(ledger.usage('tavily').windowUsed, 30);
    ledger.close();
  } finally {
    t.cleanup();
  }
});
