import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { runSearchUsage } from '../src/cli/search-usage.js';
import { openLedger } from '../src/search/ledger.js';
import { createMeter } from '../src/search/meter.js';
import { loadPricing } from '../src/search/pricing.js';
import { loadFixture, silentLogger } from './search-helpers.js';
import { json, startMockApi, SYNTHETIC_KEYS } from './search-meter-helpers.js';

const run = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN_KEY = 'bsk_synthetic_admin_000001';

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wfm-cli-'));
  const db = path.join(dir, 'state', 'search-usage.sqlite');
  const lines: string[] = [];
  const env: NodeJS.ProcessEnv = {
    NODE_TEST_CONTEXT: 'child',
    WEB_SEARCH_BRAVE_ENABLED: 'true',
    BRAVE_SEARCH_API_KEY: SYNTHETIC_KEYS.brave,
    WEB_SEARCH_EXA_ENABLED: 'true',
    EXA_API_KEY: SYNTHETIC_KEYS.exa,
    WEB_SEARCH_TAVILY_ENABLED: 'true',
    TAVILY_API_KEY: SYNTHETIC_KEYS.tavily,
    BRAVE_ADMIN_API_KEY: ADMIN_KEY
  };
  let fetches = 0;
  const noNetwork: typeof fetch = async () => {
    fetches += 1;
    throw new Error('no network expected');
  };
  const cli = (args: string[], extra: { fetchFn?: typeof fetch; env?: NodeJS.ProcessEnv } = {}) =>
    runSearchUsage([...args, '--ledger', db], {
      env: { ...env, ...extra.env },
      io: { out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`) },
      fetchFn: extra.fetchFn ?? noNetwork
    });
  const meter = () =>
    createMeter({
      ledger: openLedger({ dbPath: db }),
      pricing: loadPricing(),
      keys: { ...SYNTHETIC_KEYS },
      allowances: { brave: 4_500_000, exa: 9_000_000, tavily: 900 },
      dailyFraction: 0.1,
      logger: silentLogger
    });
  return { dir, db, lines, cli, meter, fetches: () => fetches, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('search:usage: init, attest and record-external; local summaries make no network call', async () => {
  const t = setup();
  try {
    assert.equal(await t.cli(['summary']), 0);
    assert.deepEqual(t.lines, [], 'one-line summary prints nothing while no ledger exists');
    assert.equal(await t.cli([]), 0);
    assert.match(t.lines.join('\n'), /Usage ledger: ledger_missing/);

    assert.equal(await t.cli(['init']), 0);
    assert.equal(await t.cli(['init']), 1, 'init refuses to replace');
    assert.deepEqual(t.meter().usable('brave'), { usable: false, reason: 'unverified' });

    assert.equal(await t.cli(['attest', 'brave', '--safeguards', '--usage', '0.10']), 1, '--terms is required');
    assert.equal(await t.cli(['attest', 'brave', '--safeguards', '--terms', '--usage', '0.10']), 0);
    assert.equal(await t.cli(['attest', 'tavily', '--safeguards', '--terms', '--usage', '3']), 0);
    assert.equal(await t.cli(['attest', 'tavily', '--safeguards', '--terms', '--usage', '0.5']), 1, 'credits are whole numbers');
    assert.equal(await t.cli(['record-external', 'brave', '0.25', '--note', 'manual curl test']), 0);
    assert.deepEqual(t.meter().usable('brave'), { usable: true });
    assert.deepEqual(t.meter().usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' });

    t.lines.length = 0;
    assert.equal(await t.cli([]), 0);
    const report = t.lines.join('\n');
    assert.match(report, /brave: usable/);
    assert.match(report, /used \$0\.350 \(est\.\)/, 'attested floor + external usage');
    assert.match(report, /tavily: not usable \(paygo_unconfirmed\)/);
    assert.match(report, /used 3 credits \(est\.\)/);
    assert.match(report, /exa: not usable \(unverified\)/);
    assert.match(report, /provider-reported: not supported/);

    t.lines.length = 0;
    assert.equal(await t.cli(['summary']), 0);
    assert.equal(t.lines.length, 1);
    assert.match(t.lines[0], /^Metered search \(local ledger\): brave \$4\.150 left \(est\.\) \| exa not usable \(unverified\) \| tavily not usable \(paygo_unconfirmed\)$/);
    assert.equal(t.fetches(), 0, 'summaries never touch the network');
  } finally {
    t.cleanup();
  }
});

test('search:usage --reconcile: Brave admin and Tavily usage are recorded; pay-as-you-go must be confirmed off', async () => {
  const t = setup();
  const api = await startMockApi();
  try {
    await t.cli(['init']);
    await t.cli(['attest', 'tavily', '--safeguards', '--terms', '--usage', '0']);
    let tavilyUsage: any = loadFixture('tavily-usage.json');
    api.respond((req, res) => {
      if (req.path === '/admin/v1/usage') {
        return json(res, 200, {
          object: 'list',
          data: [{ starting_at: 'x', ending_at: 'y', results: [{ api_key_id: 'k1', requests: 40 }, { api_key_id: 'k2', requests: 2 }] }],
          data_refreshed_at: new Date(Date.now() - 6 * 60 * 1000).toISOString()
        });
      }
      return json(res, 200, tavilyUsage);
    });

    assert.equal(await t.cli(['--reconcile', '--test-base-url', api.baseUrl], { fetchFn: fetch }), 0);
    const out = t.lines.join('\n');
    assert.match(out, /brave: 42 requests this calendar month \(provider-reported, all keys on the plan\)/);
    assert.match(out, /tavily: 15 of 1000 plan credits used .* pay-as-you-go confirmed off/);
    assert.match(out, /exa: reconciliation not supported/);
    const admin = api.requests.find((r) => r.path === '/admin/v1/usage');
    assert.equal(admin?.headers.authorization, `Bearer ${ADMIN_KEY}`);
    assert.equal(admin?.headers['api-version'], '2026-12-07');
    assert.equal(api.requests.find((r) => r.path === '/usage')?.headers.authorization, `Bearer ${SYNTHETIC_KEYS.tavily}`);
    assert.ok(!api.requests.some((r) => r.path.includes('search')), 'reconciliation never runs a search');
    assert.deepEqual(t.meter().usable('tavily'), { usable: true });

    tavilyUsage = structuredClone(tavilyUsage);
    tavilyUsage.account.paygo_limit = 50;
    t.lines.length = 0;
    assert.equal(await t.cli(['--reconcile', '--test-base-url', api.baseUrl], { fetchFn: fetch }), 0);
    assert.match(t.lines.join('\n'), /pay-as-you-go ON — Tavily blocked/);
    assert.deepEqual(t.meter().usable('tavily'), { usable: false, reason: 'paygo_enabled' });

    const everything = t.lines.join('\n');
    for (const key of [...Object.values(SYNTHETIC_KEYS), ADMIN_KEY]) assert.ok(!everything.includes(key), 'key printed');
  } finally {
    await api.close();
    t.cleanup();
  }
});

test('search:usage: missing paygo fields are not confirmation; recover leaves providers unverified', async () => {
  const t = setup();
  const api = await startMockApi();
  try {
    await t.cli(['init']);
    await t.cli(['attest', 'tavily', '--safeguards', '--terms', '--usage', '0']);
    const usage: any = loadFixture('tavily-usage.json');
    delete usage.account.paygo_limit;
    api.respond((_req, res) => json(res, 200, usage));
    await t.cli(['--reconcile', '--test-base-url', api.baseUrl], { fetchFn: fetch, env: { BRAVE_ADMIN_API_KEY: '' } });
    assert.match(t.lines.join('\n'), /NOT confirmed off — Tavily stays unusable/);
    assert.deepEqual(t.meter().usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' });

    rmSync(t.db);
    for (const suffix of ['-wal', '-shm']) rmSync(t.db + suffix, { force: true });
    assert.equal(await t.cli(['attest', 'brave', '--safeguards', '--terms', '--usage', '0']), 1, 'lost ledger refuses writes');
    assert.equal(await t.cli(['recover']), 0);
    assert.deepEqual(t.meter().usable('tavily'), { usable: false, reason: 'unverified' });
  } finally {
    await api.close();
    t.cleanup();
  }
});

test('search:usage --reconcile: a null paygo_limit on the Researcher plan counts only with an attestation, while fresh, and never with PayGo usage', async () => {
  const t = setup();
  const api = await startMockApi();
  const DAY = 24 * 60 * 60 * 1000;
  let clock = Date.UTC(2026, 11, 19, 10, 0, 0);
  const quiet = { out: () => undefined, err: () => undefined };
  const local = (args: string[]) => runSearchUsage([...args, '--ledger', t.db], { env: { NODE_TEST_CONTEXT: 'child' }, io: quiet, now: () => clock });
  const reconcile = () =>
    runSearchUsage(['--reconcile', '--test-base-url', api.baseUrl, '--ledger', t.db], {
      env: { NODE_TEST_CONTEXT: 'child', WEB_SEARCH_TAVILY_ENABLED: 'true', TAVILY_API_KEY: SYNTHETIC_KEYS.tavily },
      io: { out: (l) => t.lines.push(l), err: (l) => t.lines.push(`ERR ${l}`) },
      fetchFn: fetch,
      now: () => clock
    });
  const ledgerAt = () => openLedger({ dbPath: t.db, now: () => clock });
  const meterAt = () =>
    createMeter({
      ledger: ledgerAt(),
      pricing: loadPricing(),
      keys: { tavily: SYNTHETIC_KEYS.tavily },
      allowances: { brave: 4_500_000, exa: 9_000_000, tavily: 900 },
      dailyFraction: 0.1,
      logger: silentLogger,
      now: () => clock
    });
  try {
    const usage: any = loadFixture('tavily-usage.json');
    usage.account.paygo_limit = null;
    usage.account.plan_usage = 0;
    api.respond((_req, res) => json(res, 200, usage));
    assert.equal(await local(['init']), 0);

    // 1. No owner attestation yet: null is not confirmation.
    assert.equal(await reconcile(), 0);
    assert.match(t.lines.join('\n'), /NOT confirmed off — paygo_limit is null; attest Tavily first/);
    assert.equal(ledgerAt().latestReport('tavily')?.paygoConfirmedOff, false);
    assert.deepEqual(meterAt().usable('tavily'), { usable: false, reason: 'unverified' });

    // 2. With the attestation: confirmed, recorded under its own source, and usable.
    clock += 60_000;
    assert.equal(await local(['attest', 'tavily', '--safeguards', '--terms', '--usage', '0']), 0);
    assert.deepEqual(meterAt().usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' }, 'the earlier unconfirmed report does not count');
    clock += 60_000;
    t.lines.length = 0;
    assert.equal(await reconcile(), 0);
    assert.match(t.lines.join('\n'), /confirmed off \(paygo_limit null on the free Researcher plan, paygo_usage 0, owner attestation on record\)/);
    const report = ledgerAt().latestReport('tavily');
    assert.equal(report?.paygoConfirmedOff, true);
    assert.equal(report?.source, 'tavily_usage_null_limit_researcher');
    assert.deepEqual(meterAt().usable('tavily'), { usable: true });

    // 3. Stale: more than 24 h without a new reconciliation makes Tavily unusable again.
    clock += DAY + 60_000;
    assert.deepEqual(meterAt().usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' });

    // 4. Positive PayGo usage alongside a null limit: blocked as paygo_enabled.
    usage.account.paygo_usage = 2;
    t.lines.length = 0;
    assert.equal(await reconcile(), 0);
    assert.match(t.lines.join('\n'), /pay-as-you-go ON — Tavily blocked/);
    assert.deepEqual(meterAt().usable('tavily'), { usable: false, reason: 'paygo_enabled' });

    // 5. A malformed response is a failed reconciliation. Since the owner's 2026-12-20 safeguard it
    //    also records an unconfirmed report, so the newest report can never be an older confirmation.
    api.respond((_req, res) => json(res, 200, { account: 'nope' }));
    clock += 60_000;
    t.lines.length = 0;
    assert.equal(await reconcile(), 1);
    assert.match(t.lines.join('\n'), /tavily: reconciliation failed/);
    const latest = ledgerAt().latestReport('tavily');
    assert.equal(latest?.paygoConfirmedOff, false);
    assert.equal(latest?.source, 'tavily_usage_malformed');
    assert.equal(latest?.fetchedAt, clock);

    assert.ok(!t.lines.join('\n').includes(SYNTHETIC_KEYS.tavily), 'key printed');
  } finally {
    await api.close();
    t.cleanup();
  }
});

test('search:usage: test-only options are refused outside the test runner', async () => {
  const lines: string[] = [];
  const code = await runSearchUsage(['summary', '--ledger', '/tmp/x.sqlite'], {
    env: {},
    io: { out: (l) => lines.push(l), err: (l) => lines.push(l) }
  });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /for tests only/);
});

test('search:usage: the real entry point runs as a script (no ledger → one-line summary prints nothing)', async () => {
  const t = setup();
  try {
    const { stdout, stderr } = await run(process.execPath, ['--no-warnings', '--import', 'tsx', 'src/cli/search-usage.ts', 'summary', '--ledger', t.db], {
      cwd: REPO,
      env: { ...process.env, NODE_TEST_CONTEXT: 'child', DOTENV_CONFIG_PATH: path.join(t.dir, 'no.env') }
    });
    assert.equal(stdout, '');
    assert.equal(stderr, '');
  } finally {
    t.cleanup();
  }
});
