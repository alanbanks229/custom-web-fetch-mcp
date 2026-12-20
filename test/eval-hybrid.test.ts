import assert from 'node:assert/strict';
import dns from 'node:dns';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadTasks, type EvalTask } from '../eval/common.js';
import {
  answerCounts,
  buildHybridMeter,
  computeG4H,
  EXA_REQUEST_CAP,
  EXA_VERIFIED_RESERVATION,
  exaCapacity,
  HYBRID_DAILY_FRACTION,
  hybridMain,
  ledgerActivity,
  prepareHybrid,
  runHybrid,
  selectHybridTasks,
  settledDocuments,
  earlierHybridOutputs,
  hybridLedgerRows,
  type ArmRecord,
  type HybridArm,
  type HybridDeps,
  type HybridPlan,
  type StoredMetrics,
  type TaskRecord
} from '../eval/hybrid.js';
import type { Replay } from '../eval/score.js';
import { RefusalError } from '../eval/snapshot.js';
import type { DocumentService, RetrievedDocument } from '../src/services/document.js';
import { loadSearchConfig, type EnabledSearchConfig } from '../src/search/config.js';
import { openEngineUsageStore } from '../src/search/engine-usage.js';
import type { RetrievalResult } from '../src/search/retrieval.js';
import { initLedger, openLedger, type UsageLedger } from '../src/search/ledger.js';
import { createMeter, type Meter } from '../src/search/meter.js';
import { loadPricing, type Pricing } from '../src/search/pricing.js';
import type { SearchCandidate, SearchProvider } from '../src/search/types.js';
import { silentLogger } from './search-helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXA_KEY = 'synthetic-exa-key-for-hybrid-0042';
const BRAVE_KEY = 'synthetic-brave-key-for-hybrid-0043';
const TAVILY_KEY = 'tvly-synthetic-key-for-hybrid-0044';
/** Everything Exa returns in these tests carries one of these markers; none may reach a file or a log. */
const EXA_HOST = 'exa-private-marker.example.com';
const EXA_MARKERS = [EXA_HOST, 'EXATITLEMARKER', 'EXAHIGHLIGHTMARKER', 'EXAPAGEMARKER'];
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const DATE = '2026-12-20';

const pricing = (): Pricing => {
  const loaded = loadPricing();
  assert.ok(loaded.ok);
  return loaded.pricing;
};

function enabledSearch(): EnabledSearchConfig {
  const config = loadSearchConfig({ WEB_SEARCH_ENABLED: 'true', HOST: '127.0.0.1' });
  assert.ok(config.enabled);
  return config;
}

const exaEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ WEB_SEARCH_EXA_ENABLED: 'true', EXA_API_KEY: EXA_KEY, ...extra });

function tempDirs() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'eval-hybrid-'));
  const ledgerPath = path.join(dir, 'state', 'search-usage.sqlite');
  return {
    dir,
    ledgerPath,
    engineUsagePath: path.join(dir, 'state', 'searxng-engine-usage.sqlite'),
    privateDir: path.join(dir, 'private'),
    snapshotsDir: path.join(dir, 'snapshots'),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

function attestedLedger(dbPath: string, options: { attest?: boolean } = {}): UsageLedger {
  initLedger({ dbPath });
  const ledger = openLedger({ dbPath });
  if (options.attest !== false) ledger.attest('exa', { safeguards: true, terms: true, usageFloor: 0 });
  return ledger;
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

/** Makes every outbound path throw (and records attempts) while `run` executes. */
async function withoutNetwork<T>(run: () => Promise<T>): Promise<{ value: T; attempts: string[] }> {
  const attempts: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalConnect = net.Socket.prototype.connect;
  const originalLookup = dns.lookup;
  globalThis.fetch = (async (input: unknown) => {
    attempts.push(`fetch ${String(input)}`);
    throw new Error('network disabled in this test');
  }) as typeof fetch;
  net.Socket.prototype.connect = function connect(...args: unknown[]) {
    attempts.push(`connect ${JSON.stringify(args[0])}`);
    throw new Error('network disabled in this test');
  } as typeof net.Socket.prototype.connect;
  (dns as { lookup: unknown }).lookup = (...args: unknown[]) => {
    attempts.push(`lookup ${String(args[0])}`);
    throw new Error('network disabled in this test');
  };
  try {
    return { value: await run(), attempts };
  } finally {
    globalThis.fetch = originalFetch;
    net.Socket.prototype.connect = originalConnect;
    (dns as { lookup: unknown }).lookup = originalLookup;
  }
}

// ── Fakes ────────────────────────────────────────────────────────────────────────────────────

function task(id: string, overrides: Partial<EvalTask> = {}): EvalTask {
  return {
    id,
    category: 'software_docs',
    query: `widget ${id} default timeout`,
    args: {},
    expectSources: [`s0.example.org/${id.toLowerCase()}`],
    answerPatterns: ['default timeout is 30 seconds'],
    timeSensitive: false,
    split: 'heldout',
    labelStatus: 'frozen',
    set: 'core',
    ...overrides
  };
}

const paragraph = (topic: string, n: number) => Array.from({ length: n }, (_, i) => `Paragraph ${i} explains the widget ${topic} in some detail for the reader of this page.`).join('\n\n');

function page(url: string, markdown: string): RetrievedDocument {
  return {
    requestedUrl: url,
    finalUrl: url,
    title: 'Page',
    markdown,
    contentType: 'text/html',
    contentKind: 'html',
    statusCode: 200,
    fetchedAt: '2026-12-20T12:00:00.000Z',
    contentBytes: markdown.length,
    truncated: false,
    quality: { chars: markdown.length, thin: false },
    timings: { fetchMs: 1, convertMs: 1 }
  };
}

/** Pages for every URL: SearXNG pages carry the answer; Exa pages carry the page marker. */
function fakeDocuments(delay: (url: string) => number = () => 0): { service: DocumentService; calls: Map<string, number> } {
  const calls = new Map<string, number>();
  const service: DocumentService = async (request) => {
    calls.set(request.url, (calls.get(request.url) ?? 0) + 1);
    const ms = delay(request.url);
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
    // A per-URL tag keeps fixture pages distinct, so document dedupe (M6-T3) does not merge them.
    const tag = `v${[...request.url].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)}`;
    const distinct = Array.from({ length: 80 }, (_, i) => `${tag}w${i}`).join(' ');
    if (request.url.includes(EXA_HOST)) {
      return page(request.url, `# Exa page\n\n${paragraph('EXAPAGEMARKER', 3)}\n\nThe widget default timeout is 30 seconds according to EXAPAGEMARKER.\n\n${distinct}`);
    }
    return page(request.url, `# Widget\n\n${paragraph('timeout', 4)}\n\nThe widget default timeout is 30 seconds unless configured.\n\n${paragraph('history', 2)}\n\n${distinct}`);
  };
  return { service, calls };
}

function fakeSearxng(options: { fail?: (query: string) => boolean } = {}): SearchProvider {
  return {
    name: 'searxng',
    probe: async () => ({ kind: 'ready' }),
    describe: async () => ({ engines: [] }),
    async search(request) {
      if (options.fail?.(request.query)) {
        return {
          candidates: [],
          diagnostics: { provider: 'searxng', enginesResponded: [], enginesUnresponsive: [{ engine: 'duckduckgo', reason: 'captcha' }], latencyMs: 1, timeRangeApplied: false }
        };
      }
      const id = /widget (\S+) /.exec(request.query)?.[1]?.toLowerCase() ?? 'x';
      const candidates: SearchCandidate[] = [0, 1, 2].map((i) => ({
        url: `https://s${i}.example.org/${id}`,
        title: `Widget docs ${i}`,
        snippet: 'Widget reference.',
        engines: ['duckduckgo'],
        positions: [i + 1],
        category: request.category,
        queryIndex: request.queryIndex
      }));
      return { candidates, diagnostics: { provider: 'searxng', enginesResponded: ['duckduckgo'], enginesUnresponsive: [], latencyMs: 1, timeRangeApplied: false } };
    }
  };
}

type ExaReply = { status: number; body?: unknown };
const exaOk = (id: string): ExaReply => ({
  status: 200,
  body: {
    requestId: `req-${id}`,
    results: [0, 1].map((i) => ({
      url: `https://${EXA_HOST}/${id}/r${i}`,
      title: `EXATITLEMARKER ${i}`,
      highlights: [`EXAHIGHLIGHTMARKER: the widget default timeout is 30 seconds (${i}).`],
      publishedDate: '2026-12-01T00:00:00.000Z'
    })),
    costDollars: { total: 0.004 }
  }
});

/** The production meter over a temporary ledger; the fetch seam answers for Exa and records every URL. */
function exaMeter(ledger: UsageLedger, reply: (call: number) => ExaReply, dailyFraction = 0.05): { meter: Meter; urls: string[] } {
  const urls: string[] = [];
  const fetchFn = (async (input: URL | string) => {
    urls.push(String(input));
    const { status, body } = reply(urls.length);
    return new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const meter = createMeter({
    ledger,
    pricing: { ok: true, pricing: pricing() },
    keys: { exa: EXA_KEY },
    allowances: { brave: 4_500_000, exa: 9_000_000, tavily: 900 },
    dailyFraction,
    logger: silentLogger,
    fetchFn
  });
  return { meter, urls };
}

interface Harness {
  readonly dirs: ReturnType<typeof tempDirs>;
  readonly ledger: UsageLedger;
  readonly urls: string[];
  readonly calls: Map<string, number>;
  readonly logs: string[];
  readonly sleeps: number[];
  readonly observed: { taskId: string; arm: HybridArm; replay: Replay }[];
  run(tasks: readonly EvalTask[]): ReturnType<typeof runHybrid>;
}

function harness(
  options: { reply?: (call: number) => ExaReply; dailyFraction?: number; searxng?: SearchProvider; budgetTest?: boolean; deadlineMs?: number; delay?: (url: string) => number } = {}
): Harness {
  const dirs = tempDirs();
  const ledger = attestedLedger(dirs.ledgerPath);
  const { meter, urls } = exaMeter(ledger, options.reply ?? ((call) => exaOk(`t${call}`)), options.dailyFraction);
  const docs = fakeDocuments(options.delay);
  const logs: string[] = [];
  const sleeps: number[] = [];
  const observed: Harness['observed'] = [];
  const deps: HybridDeps = {
    searxng: options.searxng ?? fakeSearxng(),
    meter,
    ledger,
    pricing: pricing(),
    documentService: docs.service,
    search: options.deadlineMs ? { ...enabledSearch(), deadlineMs: options.deadlineMs } : enabledSearch(),
    documents: { requestTimeoutMs: 30_000, maxFetchBytes: 10 * 1024 * 1024 },
    logger: silentLogger,
    engines: { version: 'test', engines: [] },
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (line) => logs.push(line),
    budgetPropertyTest: () => options.budgetTest ?? true,
    observe: (taskId, arm, replay) => observed.push({ taskId, arm, replay })
  };
  return {
    dirs,
    ledger,
    urls,
    calls: docs.calls,
    logs,
    sleeps,
    observed,
    run: (tasks) =>
      runHybrid(deps, {
        tasks,
        date: DATE,
        reportJson: path.join(dirs.privateDir, `${DATE}-hybrid.json`),
        reportMd: path.join(dirs.privateDir, `${DATE}-hybrid.md`),
        reviewSheet: path.join(dirs.privateDir, `${DATE}-review-sheet.md`),
        snapshotDir: path.join(dirs.snapshotsDir, `${DATE}-hybrid-s`)
      })
  };
}

const coreTasks = (n: number) => Array.from({ length: n }, (_, i) => task(`T-${i + 1}`));

// ── Selection and refusals ───────────────────────────────────────────────────────────────────

test('selection: 30 core held-out tasks without NA-2 and NA-3 plus 18 supplementary held-out tasks; anything else is refused', () => {
  const core = loadTasks({ set: 'core' });
  const supplementary = loadTasks({ set: 'supplementary' });
  const selected = selectHybridTasks(core, supplementary);
  assert.equal(selected.length, 48);
  assert.equal(selected.filter((t) => t.set === 'core').length, 30);
  assert.equal(selected.filter((t) => t.set === 'supplementary').length, 18);
  assert.ok(selected.every((t) => t.split === 'heldout' && t.labelStatus === 'frozen'));
  assert.ok(!selected.some((t) => t.id === 'NA-2' || t.id === 'NA-3'));

  assert.throws(() => selectHybridTasks(core, supplementary.slice(1).filter((t) => t.id !== 'X-EX-2')), RefusalError);
  assert.throws(() => selectHybridTasks(core.filter((t) => t.id !== 'NA-2'), supplementary), /NA-2/);
  assert.throws(() => selectHybridTasks([...core, task('EXTRA-1')], supplementary), /30 core/);
  const draft = core.map((t) => (t.id === 'SD-2' ? { ...t, labelStatus: 'reviewed' as const } : t));
  assert.throws(() => selectHybridTasks(draft, supplementary), /not frozen: SD-2/);
});

test('cap math: daily fraction 0.043 gives a per-client cap of exactly 48 reservations, not 49, so --check passes the capacity check', () => {
  const capacity = exaCapacity(9_000_000);
  assert.equal(HYBRID_DAILY_FRACTION, 0.043);
  // The same floating-point expressions as the meter (meter.ts dailyLimit, clientDailyLimit):
  // floor(9,000,000 × 0.043) is 386,999 (the product is 386,999.99999999994; exactly 387,000).
  const meterDaily = Math.floor(9_000_000 * HYBRID_DAILY_FRACTION);
  const meterClient = Math.floor(meterDaily / 2);
  assert.equal(meterDaily, 386_999);
  assert.equal(meterClient, 193_499);
  assert.equal(capacity.dailyCap, meterDaily);
  assert.equal(capacity.clientCap, meterClient);
  // The per-client cap (half the daily cap) binds: 48 × 4,000 = 192,000 fits, 49 × 4,000 = 196,000 does not.
  assert.ok(48 * EXA_VERIFIED_RESERVATION <= meterClient && 49 * EXA_VERIFIED_RESERVATION > meterClient);
  assert.equal(capacity.requestsByClientCap, 48);
  assert.equal(capacity.requestsByDailyCap, 96);
  assert.equal(capacity.requests, 48);
  assert.equal(capacity.requests, EXA_REQUEST_CAP, 'the ledger holds exactly the in-process cap');
  assert.equal(EXA_REQUEST_CAP * EXA_VERIFIED_RESERVATION, 192_000, 'owner-approved: at most 48 requests, $0.192');

  // --check at the pre-registered fraction passes the capacity check and returns a plan.
  const dirs = tempDirs();
  try {
    const plan = prepareHybrid(['--check'], exaEnv(), { now: () => NOW, privateDir: dirs.privateDir, snapshotsDir: dirs.snapshotsDir }) as HybridPlan;
    assert.equal(plan.mode, 'check');
    assert.equal(plan.dailyFraction, 0.043);
    assert.deepEqual(plan.capacity, capacity);
  } finally {
    dirs.cleanup();
  }

  // The earlier fraction 0.0215: daily cap 193,499 (48 reservations), but the per-client cap holds
  // only 24, so the plan is refused.
  const earlier = exaCapacity(9_000_000, 0.0215);
  // floor(9,000,000 × 0.0215) in floating point is 193,499 (the exact product is 193,500): still 48 × 4,000 and not 49.
  assert.equal(earlier.dailyCap, 193_499);
  assert.equal(earlier.requestsByDailyCap, 48);
  assert.ok(48 * 4_000 <= earlier.dailyCap && 49 * 4_000 > earlier.dailyCap);
  // The ledger also caps one client at half the daily limit (meter.ts clientDailyLimit).
  assert.equal(earlier.clientCap, 96_749);
  assert.equal(earlier.requestsByClientCap, 24);
  assert.equal(earlier.requests, 24);

  const isolated = tempDirs(); // keep the real eval/private (the completed run) out of this check
  assert.throws(
    () => prepareHybrid(['--check'], exaEnv(), { now: () => NOW, dailyFraction: 0.0215, privateDir: isolated.privateDir, snapshotsDir: isolated.snapshotsDir }),
    (error: Error) => error instanceof RefusalError && /per-client daily cap/.test(error.message) && /holds only 24/.test(error.message) && !error.message.includes(EXA_KEY)
  );
  isolated.cleanup();
  assert.equal(exaCapacity(9_000_000, 0.043).requests, 48, 'a fraction whose per-client half holds 48');
});

test('cap math: at the pre-registered fraction the production meter and ledger accept 48 Exa requests from one client and refuse the 49th', async () => {
  const dirs = tempDirs();
  const ledger = attestedLedger(dirs.ledgerPath);
  try {
    const { meter, urls } = exaMeter(ledger, (call) => exaOk(`cap${call}`), HYBRID_DAILY_FRACTION);
    const dispatch = (i: number) =>
      meter.dispatch(
        { provider: 'exa', query: `cap check ${i}`, type: 'lite', numResults: 10, highlightsMaxCharacters: 2_000 },
        { signal: new AbortController().signal, deadline: Date.now() + 60_000, toolCallId: `cap-${i}`, clientKey: 'cap-client' }
      );
    for (let i = 1; i <= 48; i += 1) await dispatch(i);
    assert.equal(urls.length, 48);
    await assert.rejects(dispatch(49), (error: Error & { kind?: string; reason?: string }) => error.kind === 'budget_exhausted' && error.reason === 'client_cap');
    assert.equal(urls.length, 48, 'the 49th request is never sent');
  } finally {
    ledger.close();
    dirs.cleanup();
  }
});

test('prepareHybrid refusals: flags, Exa not enabled, non-loopback SearXNG, late in the UTC day, outputs already present', () => {
  const dirs = tempDirs();
  try {
    const opts = { now: () => NOW, dailyFraction: 0.05, privateDir: dirs.privateDir, snapshotsDir: dirs.snapshotsDir };
    assert.throws(() => prepareHybrid([], exaEnv(), opts), /exactly one of --check or --run/);
    assert.throws(() => prepareHybrid(['--check', '--run'], exaEnv(), opts), /exactly one/);
    assert.throws(() => prepareHybrid(['--retry'], exaEnv(), opts), /Unknown option/);
    assert.throws(() => prepareHybrid(['--check'], {}, opts), /Exa is not enabled/);
    assert.throws(() => prepareHybrid(['--check'], exaEnv({ SEARXNG_BASE_URL: 'http://10.0.0.5:3003' }), opts), /loopback|127\.0\.0\.0/);
    assert.throws(() => prepareHybrid(['--check'], exaEnv(), { ...opts, now: () => Date.UTC(2026, 11, 20, 23, 0) }), /UTC day/);
    const plan = prepareHybrid(['--run'], exaEnv(), opts) as HybridPlan;
    assert.equal(plan.mode, 'run');
    assert.equal(plan.tasks.length, 48);
    assert.equal(plan.date, DATE);
    mkdirSync(plan.snapshotDir, { recursive: true });
    assert.throws(() => prepareHybrid(['--run'], exaEnv(), opts), /already exists/);
  } finally {
    dirs.cleanup();
  }
});

test('Brave and Tavily are never constructed, even with their keys and flags set', () => {
  const dirs = tempDirs();
  try {
    const env = exaEnv({ WEB_SEARCH_BRAVE_ENABLED: 'true', BRAVE_SEARCH_API_KEY: BRAVE_KEY, WEB_SEARCH_TAVILY_ENABLED: 'true', TAVILY_API_KEY: TAVILY_KEY });
    // Temporary output dirs: the real eval/private holds the one completed run, which the
    // one-run-in-all guard (correctly) refuses to repeat.
    const plan = prepareHybrid(['--check'], env, { now: () => NOW, dailyFraction: 0.05, privateDir: dirs.privateDir, snapshotsDir: dirs.snapshotsDir }) as HybridPlan;
    assert.equal(plan.search.metered.brave.enabled, false, 'the Brave key never reaches the config loader');
    assert.equal(plan.search.metered.tavily.enabled, false);
    assert.equal(plan.search.metered.exa.enabled, true);
    const ledger = attestedLedger(dirs.ledgerPath);
    const meter = buildHybridMeter(plan, ledger, silentLogger);
    assert.deepEqual(meter.enabledProviders(), ['exa']);
    assert.deepEqual(meter.usable('brave'), { usable: false, reason: 'disabled' });
    assert.deepEqual(meter.usable('tavily'), { usable: false, reason: 'disabled' });
    ledger.close();

    // Structurally: the module imports neither adapter, nor the router or the service factory that build them.
    const source = readFileSync(path.join(ROOT, 'eval', 'hybrid.ts'), 'utf8');
    for (const forbidden of ['brave-provider', 'tavily-provider', 'createBraveProvider', 'createTavilyProvider', 'createSearchServices', 'createRoutedExecutor']) {
      assert.ok(!source.includes(forbidden), forbidden);
    }
  } finally {
    dirs.cleanup();
  }
});

test('--check runs every refusal check, contacts nothing and writes nothing', async () => {
  const dirs = tempDirs();
  try {
    attestedLedger(dirs.ledgerPath).close();
    const before = ledgerActivity(dirs.ledgerPath, 0, Number.MAX_SAFE_INTEGER);
    const logs: string[] = [];
    const env = exaEnv({ BRAVE_SEARCH_API_KEY: BRAVE_KEY, WEB_SEARCH_BRAVE_ENABLED: 'true' });
    const options = { now: () => NOW, dailyFraction: 0.05, privateDir: dirs.privateDir, snapshotsDir: dirs.snapshotsDir, ledgerPath: dirs.ledgerPath, engineUsagePath: dirs.engineUsagePath, log: (line: string) => logs.push(line) };
    const { value, attempts } = await withoutNetwork(() => hybridMain(['--check'], env, options));
    assert.equal(value, 0, logs.join('\n'));
    assert.deepEqual(attempts, []);
    assert.match(logs.join('\n'), /Check only: every refusal check passed/);
    assert.match(logs.join('\n'), /Engine usage store: absent/);
    assert.ok(!logs.join('\n').includes(EXA_KEY) && !logs.join('\n').includes(BRAVE_KEY));
    assert.equal(existsSync(dirs.privateDir), false);
    assert.equal(existsSync(dirs.snapshotsDir), false);
    assert.equal(existsSync(dirs.engineUsagePath), false, 'the engine usage store is not created by --check');
    assert.deepEqual(ledgerActivity(dirs.ledgerPath, 0, Number.MAX_SAFE_INTEGER), before);

    // An existing engine store is checked read-only: not a byte, timestamp or sidecar file changes.
    openEngineUsageStore({ dbPath: dirs.engineUsagePath }).close();
    const stateDir = path.dirname(dirs.engineUsagePath);
    const engineFiles = () => readdirSync(stateDir).filter((name) => name.startsWith(path.basename(dirs.engineUsagePath))).sort();
    const listing = engineFiles();
    const bytes = readFileSync(dirs.engineUsagePath);
    const mtime = statSync(dirs.engineUsagePath).mtimeMs;
    const again = await withoutNetwork(() => hybridMain(['--check'], env, options));
    assert.equal(again.value, 0, logs.join('\n'));
    assert.deepEqual(again.attempts, []);
    assert.match(logs.join('\n'), /Engine usage store: present, checked read-only/);
    assert.deepEqual(engineFiles(), listing, 'no -wal or -shm file appears');
    assert.deepEqual(listing, [path.basename(dirs.engineUsagePath)]);
    assert.ok(readFileSync(dirs.engineUsagePath).equals(bytes));
    assert.equal(statSync(dirs.engineUsagePath).mtimeMs, mtime);

    // A store with another schema version is refused by --check as it would be by --run.
    const other = openEngineUsageStore({ dbPath: dirs.engineUsagePath });
    other.close();
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(dirs.engineUsagePath);
    raw.exec("UPDATE meta SET value = '99' WHERE key = 'schema_version'");
    raw.close();
    assert.equal(await hybridMain(['--check'], env, options), 2);
    assert.match(logs.at(-1) ?? '', /engine usage store is not usable \(unknown engine usage store schema version\)/);
  } finally {
    dirs.cleanup();
  }
});

test('--check refuses when the ledger already has Exa usage today or Exa is not usable', async () => {
  const dirs = tempDirs();
  try {
    const logs: string[] = [];
    const options = { now: () => NOW, dailyFraction: 0.05, privateDir: dirs.privateDir, snapshotsDir: dirs.snapshotsDir, ledgerPath: dirs.ledgerPath, engineUsagePath: dirs.engineUsagePath, log: (line: string) => logs.push(line) };
    const unverified = attestedLedger(dirs.ledgerPath, { attest: false });
    unverified.close();
    assert.equal(await hybridMain(['--check'], exaEnv(), options), 2);
    assert.match(logs.at(-1) ?? '', /Exa is not usable \(unverified\)/);

    const ledger = openLedger({ dbPath: dirs.ledgerPath, now: () => NOW });
    ledger.attest('exa', { safeguards: true, terms: true, usageFloor: 0 });
    ledger.recordExternal('exa', 4_000);
    ledger.close();
    assert.equal(await hybridMain(['--check'], exaEnv(), options), 2);
    assert.match(logs.at(-1) ?? '', /already has 1 Exa row\(s\) today/);

    assert.equal(await hybridMain(['--check'], exaEnv(), { ...options, ledgerPath: path.join(dirs.dir, 'none', 'x.sqlite') }), 2);
    assert.match(logs.at(-1) ?? '', /ledger is not usable \(ledger_missing/);
  } finally {
    dirs.cleanup();
  }
});

test('one G4-H run in all: outputs of a run on an earlier day, or its ledger rows, refuse a new run', async () => {
  const dirs = tempDirs();
  try {
    const opts = { now: () => NOW, dailyFraction: 0.05, privateDir: dirs.privateDir, snapshotsDir: dirs.snapshotsDir };
    assert.ok(prepareHybrid(['--run'], exaEnv(), opts));
    for (const [dir, name] of [
      [dirs.privateDir, '2026-12-18-hybrid.json'],
      [dirs.privateDir, '2026-12-18-review-sheet.md'],
      [dirs.snapshotsDir, '2026-12-18-hybrid-s']
    ] as const) {
      mkdirSync(dir, { recursive: true });
      const target = path.join(dir, name);
      if (name.endsWith('-s')) mkdirSync(target);
      else writeFileSync(target, '{}');
      assert.deepEqual(earlierHybridOutputs(dirs.privateDir, dirs.snapshotsDir), [target]);
      assert.throws(() => prepareHybrid(['--run'], exaEnv(), opts), /an earlier hybrid run already exists[\s\S]*one capped run/);
      assert.throws(() => prepareHybrid(['--check'], exaEnv(), opts), /an earlier hybrid run already exists/);
      rmSync(target, { recursive: true });
    }
    // Ordinary snapshots and reports do not count.
    mkdirSync(path.join(dirs.snapshotsDir, '2026-12-19'), { recursive: true });
    assert.deepEqual(earlierHybridOutputs(dirs.privateDir, dirs.snapshotsDir), []);
  } finally {
    dirs.cleanup();
  }

  // Ledger rows of an earlier run (outputs deleted, a later UTC day) still refuse.
  const h = harness();
  try {
    await h.run(coreTasks(1));
    assert.equal(hybridLedgerRows(h.dirs.ledgerPath), 1);
    const logs: string[] = [];
    const later = Date.UTC(2027, 0, 5, 12, 0, 0);
    const code = await hybridMain(['--check'], exaEnv(), {
      now: () => later,
      dailyFraction: 0.05,
      privateDir: path.join(h.dirs.dir, 'fresh-private'),
      snapshotsDir: path.join(h.dirs.dir, 'fresh-snapshots'),
      ledgerPath: h.dirs.ledgerPath,
      engineUsagePath: h.dirs.engineUsagePath,
      log: (line) => logs.push(line)
    });
    assert.equal(code, 2);
    assert.match(logs.at(-1) ?? '', /already has 1 row\(s\) from an earlier hybrid run/);
  } finally {
    h.ledger.close();
    h.dirs.cleanup();
  }
});

// ── The run (fakes only) ─────────────────────────────────────────────────────────────────────

test('run: one Exa request per task, at most 48, paced at least 10 s apart; tasks past the cap are not run', async () => {
  const h = harness();
  try {
    const output = await h.run(coreTasks(50));
    assert.equal(h.urls.length, EXA_REQUEST_CAP);
    assert.ok(h.urls.every((url) => new URL(url).origin === 'https://api.exa.ai'), 'only Exa was ever called');
    assert.equal(output.exa.dispatches, 48);
    assert.equal(output.stopped, 'exa_cap');
    assert.equal(output.complete, false);
    assert.deepEqual(output.tasks.slice(48).map((t) => t.arms.X.status), ['not_run', 'not_run']);
    assert.ok(output.tasks.slice(0, 48).every((t) => t.arms.X.status === 'ok' && t.arms.X.exa?.dispatched));
    assert.equal(h.sleeps.length, 47);
    assert.ok(h.sleeps.every((ms) => ms > 9_000 && ms <= 10_000), JSON.stringify(h.sleeps.slice(0, 3)));
    const activity = ledgerActivity(h.dirs.ledgerPath, 0, Number.MAX_SAFE_INTEGER);
    assert.equal(activity.exa.rows, 48);
    assert.equal(activity.exa.counted, 192_000);
    assert.equal(output.verdict.criteria[4].pass, true, output.verdict.criteria[4].detail);
    assert.equal(output.verdict.pass, false, 'an incomplete run never passes');
  } finally {
    h.ledger.close();
    h.dirs.cleanup();
  }
});

test('run: no retry of any kind; a 5xx is an exa_failure for that task, a 429 stops the run', async () => {
  const replies: ExaReply[] = [{ status: 500, body: { error: 'boom' } }, exaOk('b'), { status: 429, body: { error: 'slow down' } }, exaOk('d')];
  const h = harness({ reply: (call) => replies[call - 1] });
  try {
    const output = await h.run(coreTasks(5));
    assert.equal(h.urls.length, 3, 'one request per task, never repeated');
    assert.deepEqual(output.tasks.map((t) => t.arms.X.status), ['exa_failure', 'ok', 'exa_failure', 'not_run', 'not_run']);
    assert.equal(output.tasks[0].arms.X.exa?.failure, 'server_error:http_500');
    assert.equal(output.tasks[2].arms.X.exa?.failure, 'rate_limited:http_429');
    assert.equal(output.stopped, 'rate_limited:http_429');
    // S and H still ran for the failed tasks.
    assert.equal(output.tasks[0].arms.S.status, 'ok');
    assert.equal(output.tasks[0].arms.H.status, 'ok');
    assert.equal(output.tasks[3].arms.S.status, 'not_run');
  } finally {
    h.ledger.close();
    h.dirs.cleanup();
  }
});

test('run: a 402 stops the run at once', async () => {
  const h = harness({ reply: () => ({ status: 402, body: { tag: 'NO_MORE_CREDITS' } }) });
  try {
    const output = await h.run(coreTasks(3));
    assert.equal(h.urls.length, 1);
    assert.equal(output.stopped, 'quota_exhausted:http_402');
    assert.deepEqual(output.tasks.map((t) => t.arms.X.status), ['exa_failure', 'not_run', 'not_run']);
  } finally {
    h.ledger.close();
    h.dirs.cleanup();
  }
});

test('run: a ledger refusal (daily or per-client cap) stops the run before anything is sent', async () => {
  // A daily cap below one reservation: refused by the meter, nothing dispatched.
  const tiny = harness({ dailyFraction: 0.0001 });
  try {
    const output = await tiny.run(coreTasks(2));
    assert.equal(tiny.urls.length, 0);
    assert.equal(output.stopped, 'budget_exhausted:daily_cap');
    assert.equal(output.tasks[0].arms.X.exa?.dispatched, false);
  } finally {
    tiny.ledger.close();
    tiny.dirs.cleanup();
  }

  // At the earlier fraction 0.0215, the ledger's per-client cap refuses the 25th request.
  const real = harness({ dailyFraction: 0.0215 });
  try {
    const output = await real.run(coreTasks(26));
    assert.equal(real.urls.length, 24);
    assert.equal(output.stopped, 'budget_exhausted:client_cap');
    assert.equal(output.tasks[24].arms.X.status, 'exa_failure');
    assert.equal(output.tasks[25].arms.X.status, 'not_run');
  } finally {
    real.ledger.close();
    real.dirs.cleanup();
  }

  // At the pre-registered fraction 0.043 the ledger holds all 48: the in-process cap stops the run,
  // never a ledger refusal.
  const approved = harness({ dailyFraction: HYBRID_DAILY_FRACTION });
  try {
    const output = await approved.run(coreTasks(50));
    assert.equal(approved.urls.length, 48);
    assert.equal(output.stopped, 'exa_cap');
    assert.ok(output.tasks.slice(0, 48).every((t) => t.arms.X.status === 'ok'));
    assert.deepEqual(output.tasks.slice(48).map((t) => t.arms.X.status), ['not_run', 'not_run']);
  } finally {
    approved.ledger.close();
    approved.dirs.cleanup();
  }
});

test('run: every URL is fetched once per task and all arms see the same converted document', async () => {
  const h = harness();
  try {
    await h.run([task('T-1'), task('T-2')]);
    assert.ok(h.calls.size > 0);
    for (const [url, n] of h.calls) assert.equal(n, 1, url);
    for (const id of ['T-1', 'T-2']) {
      const byArm = new Map<HybridArm, Map<string, RetrievedDocument>>();
      for (const entry of h.observed.filter((o) => o.taskId === id)) {
        byArm.set(entry.arm, new Map((entry.replay.reading?.retrieval?.pages ?? []).map((p) => [p.document.finalUrl, p.document])));
      }
      const s = byArm.get('S') as Map<string, RetrievedDocument>;
      const x = byArm.get('X') as Map<string, RetrievedDocument>;
      const hh = byArm.get('H') as Map<string, RetrievedDocument>;
      let shared = 0;
      for (const [url, document] of hh) {
        const other = s.get(url) ?? x.get(url);
        if (other) {
          shared += 1;
          assert.equal(document, other, `${id} ${url}: the same object in every arm`);
        }
      }
      assert.ok(shared >= 2, `${id}: H shares pages with S and X`);
    }
  } finally {
    h.ledger.close();
    h.dirs.cleanup();
  }
});

function outcomes(retrieval: RetrievalResult | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of retrieval?.pages ?? []) out.set(p.candidate.url, 'ok');
  for (const f of retrieval?.failures ?? []) out.set(f.candidate.url, f.failure);
  for (const d of retrieval?.duplicates ?? []) out.set(d.candidate.url, 'duplicate');
  return out;
}

test('run: a page S would have given up on under its deadline has the same outcome in every arm', async () => {
  // Deadline 3.5 s leaves a 1 s window before the 2.5 s ranking reserve. Read live, S stopped at its
  // window while the slow page (1.5 s) was still loading, and H, read later, got it from the cache.
  const slow = 'https://s2.example.org/t-1';
  const h = harness({ deadlineMs: 3_500, delay: (url) => (url === slow ? 1_500 : 0) });
  try {
    const output = await h.run([task('T-1')]);
    assert.equal(h.calls.get(slow), 1);
    const byArm = new Map(h.observed.map((o) => [o.arm, outcomes(o.replay.reading?.retrieval)]));
    const s = byArm.get('S') as Map<string, string>;
    const hh = byArm.get('H') as Map<string, string>;
    assert.equal(s.get(slow), 'ok', 'S reads the slow page');
    assert.equal(hh.get(slow), 'ok', 'H reads the same page');
    let both = 0;
    for (const [url, outcome] of s) {
      if (!hh.has(url)) continue;
      both += 1;
      assert.equal(hh.get(url), outcome, url);
    }
    assert.ok(both >= 3);
    assert.equal(output.tasks[0].arms.S.pagesRead, 3);
    assert.deepEqual(output.tasks[0].pages, { fetches: 5, late: 0, settled: true });
    // The S snapshot records the slow page as read, so eval:score replays the same outcome.
    const snapshot = JSON.parse(readFileSync(path.join(h.dirs.snapshotsDir, `${DATE}-hybrid-s`, 'T-1.json'), 'utf8'));
    assert.equal(snapshot.documents.find((d: { url: string }) => d.url === slow)?.ok, true);
  } finally {
    h.ledger.close();
    h.dirs.cleanup();
  }
});

test('retention: no Exa URL, host, title, highlight or page text is written to disk or the log; S is an ordinary snapshot', async () => {
  const h = harness();
  try {
    const supplementary = task('X-T-1', {
      set: 'supplementary',
      answerPatterns: [],
      expectSources: [],
      facets: [{ id: 'timeout', description: 'the default', patterns: ['30 seconds'] }],
      sourceMix: { types: ['official'], primaryDomains: ['s0.example.org'] }
    });
    const output = await h.run([task('T-1'), supplementary]);
    const files = filesUnder(h.dirs.dir).filter((file) => !file.includes(`${path.sep}state${path.sep}`));
    assert.ok(files.some((file) => file.endsWith(`${DATE}-hybrid.json`)));
    assert.ok(files.some((file) => file.endsWith(`${DATE}-hybrid.md`)));
    assert.ok(files.some((file) => file.endsWith(`${DATE}-review-sheet.md`)));
    assert.ok(files.some((file) => file.endsWith(path.join(`${DATE}-hybrid-s`, 'T-1.json'))));
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const marker of [...EXA_MARKERS, EXA_KEY]) assert.ok(!text.includes(marker), `${path.basename(file)} contains ${marker}`);
    }
    for (const line of h.logs) for (const marker of [...EXA_MARKERS, EXA_KEY]) assert.ok(!line.includes(marker), line);
    // The ledger stores no payload either (counts only; its rows hold no URL or text).
    const ledgerBytes = readFileSync(h.dirs.ledgerPath).toString('latin1');
    for (const marker of EXA_MARKERS) assert.ok(!ledgerBytes.includes(marker), marker);

    // X and H were scored in memory: the Exa pages made them answer-bearing.
    assert.equal(output.tasks[0].arms.X.variants?.['2500']?.C?.hasAnswer, true);
    // S snapshot: SearXNG candidates and pages only, in eval:snapshot's format.
    const snapshot = JSON.parse(readFileSync(path.join(h.dirs.snapshotsDir, `${DATE}-hybrid-s`, 'T-1.json'), 'utf8'));
    assert.equal(snapshot.status, 'ok');
    assert.ok(snapshot.documents.length > 0);
    assert.ok(snapshot.documents.every((d: { url: string }) => /^https:\/\/s\d\.example\.org\//.test(d.url)));
    const manifest = JSON.parse(readFileSync(path.join(h.dirs.snapshotsDir, `${DATE}-hybrid-s`, 'manifest.json'), 'utf8'));
    assert.equal(manifest.date, DATE);
    assert.deepEqual(manifest.tasks.map((t: { id: string }) => t.id), ['T-1', 'X-T-1']);
    // The review sheet has arm S passages with SearXNG URLs and blank fields.
    const sheet = readFileSync(path.join(h.dirs.privateDir, `${DATE}-review-sheet.md`), 'utf8');
    assert.match(sheet, /## X-T-1/);
    assert.match(sheet, /### 1\. https:\/\/s\d\.example\.org\/x-t-1/);
    assert.match(sheet, /- Relevance \(0-2\): \n- Authority \(ok\/weak\): /);
    assert.doesNotMatch(sheet, /## T-1/);
  } finally {
    h.ledger.close();
    h.dirs.cleanup();
  }
});

test('unsupported: a task unsupported on searxng is reported so for S only, and an S engine failure leaves H on Exa', async () => {
  const h = harness({ searxng: fakeSearxng({ fail: (query) => query.includes('N-1') }) });
  try {
    const news = task('N-1', { category: 'recent_news', unsupportedOn: ['searxng'] });
    const output = await h.run([news, task('T-2')]);
    const record = output.tasks[0];
    assert.equal(record.arms.S.unsupported, true);
    assert.equal(record.arms.X.unsupported, false);
    assert.equal(record.arms.H.unsupported, false);
    assert.equal(record.arms.S.status, 'engine_failure');
    assert.equal(record.arms.H.status, 'ok', 'X candidates keep H going');
    assert.equal(answerCounts(output.tasks, 'S').scorable, 1, 'only T-2 counts for S');
    assert.equal(answerCounts(output.tasks, 'H').scorable, 2);
    assert.match(readFileSync(path.join(h.dirs.privateDir, `${DATE}-hybrid.md`), 'utf8'), /\| core \| S \| 2 \| 1 \| 0 \| 0 \| 0 \| 1 \| N-1 \|/);
  } finally {
    h.ledger.close();
    h.dirs.cleanup();
  }
});

// ── Criteria ─────────────────────────────────────────────────────────────────────────────────

function metrics(hasAnswer: boolean, extra: Partial<StoredMetrics> = {}): StoredMetrics {
  return {
    hasAnswer,
    firstAnswerRank: hasAnswer ? 1 : null,
    rr: hasAnswer ? 1 : 0,
    ndcg5: 0,
    p5: 0,
    duplicateRate: 0,
    hosts: 1,
    estimated: 900,
    citation: { checked: 2, verbatim: 2, violations: [] },
    budget: { limit: 2_500, estimated: 900, measured: 900, ok: true },
    ...extra
  };
}

function arm(answers: Record<'A' | 'B' | 'C', boolean>, extra: Partial<StoredMetrics> = {}): ArmRecord {
  return {
    status: 'ok',
    unsupported: false,
    variants: { '2500': { A: metrics(answers.A, { citation: undefined }), B: metrics(answers.B, extra), C: metrics(answers.C, extra) } }
  };
}

function records(n: number, h: (i: number) => ArmRecord, s: (i: number) => ArmRecord): TaskRecord[] {
  return Array.from({ length: n }, (_, i) => ({ id: `T-${i}`, set: 'core', split: 'heldout', category: 'c', answerPatterns: 1, arms: { S: s(i), X: s(i), H: h(i) } }));
}

const cleanLedger = { brave: { rows: 0, counted: 0, byState: {} }, exa: { rows: 30, counted: 120_000, byState: { settled: 30 } }, tavily: { rows: 0, counted: 0, byState: {} } };

test('G4-H criteria: a passing run, and each criterion failing on its own', () => {
  // H: C on every task, A on 3 of 10, B on 5 of 10. S: C on 6.
  const h = (i: number) => arm({ A: i < 3, B: i < 5, C: true });
  const s = (i: number) => arm({ A: false, B: false, C: i < 6 });
  const base = { dispatches: 30, ledgerHealthy: true, activity: cleanLedger, budgetPropertyTest: true, complete: true };
  const pass = computeG4H({ ...base, tasks: records(10, h, s) });
  assert.deepEqual(pass.criteria.map((c) => c.pass), [true, true, true, true, true]);
  assert.equal(pass.pass, true);
  assert.match(pass.criteria[0].detail, /A 3, B 5, C 10/);

  // 1: C only 2 above B.
  const c1 = computeG4H({ ...base, tasks: records(10, (i) => arm({ A: i < 3, B: i < 8, C: true }), s) });
  assert.deepEqual(c1.criteria.map((c) => c.pass), [false, true, true, true, true]);
  assert.equal(c1.pass, false);
  // 2: combining hurt (S's C above H's C).
  const c2 = computeG4H({ ...base, tasks: records(10, (i) => arm({ A: false, B: false, C: i < 4 }), (i) => arm({ A: false, B: false, C: i < 6 })) });
  assert.equal(c2.criteria[1].pass, false);
  // 3: one passage not verbatim in one arm.
  const bad = (i: number) => arm({ A: i < 3, B: i < 5, C: true }, i === 0 ? { citation: { checked: 2, verbatim: 1, violations: [{ evidence: 'S1.p0', kind: 'page_passage', reason: 'not_verbatim' }] } } : {});
  assert.equal(computeG4H({ ...base, tasks: records(10, bad, s) }).criteria[2].pass, false);
  // 4: a result over budget, or the property test failing.
  const over = (i: number) => arm({ A: i < 3, B: i < 5, C: true }, i === 1 ? { budget: { limit: 2_500, estimated: 2_600, measured: 2_600, ok: false } } : {});
  assert.equal(computeG4H({ ...base, tasks: records(10, over, s) }).criteria[3].pass, false);
  assert.equal(computeG4H({ ...base, tasks: records(10, h, s), budgetPropertyTest: false }).criteria[3].pass, false);
  // 5: a Brave row, too much Exa, a stuck reservation, an unhealthy ledger, or no ledger reading.
  const ledgerCase = (activity: typeof cleanLedger | null, extra: Partial<typeof base> = {}) => computeG4H({ ...base, ...extra, tasks: records(10, h, s), activity }).criteria[4].pass;
  assert.equal(ledgerCase({ ...cleanLedger, brave: { rows: 1, counted: 5_000, byState: { settled: 1 } } }), false);
  assert.equal(ledgerCase({ ...cleanLedger, exa: { rows: 49, counted: 196_000, byState: { settled: 49 } } }, { dispatches: 49 }), false);
  assert.equal(ledgerCase({ ...cleanLedger, exa: { rows: 30, counted: 120_000, byState: { settled: 29, reserved: 1 } } }), false);
  assert.equal(ledgerCase(cleanLedger, { ledgerHealthy: false }), false);
  assert.equal(ledgerCase(null), false);
  // An incomplete run never passes, even when every criterion holds on what ran.
  assert.equal(computeG4H({ ...base, tasks: records(10, h, s), complete: false }).pass, false);
  // Failed tasks and tasks without answer patterns are outside the scope; unsupported tasks are not
  // (the plan excludes engine failures only and reports unsupported tasks separately).
  const scoped = records(10, h, s).map((t, i) =>
    i === 0
      ? { ...t, answerPatterns: 0 }
      : i === 1
        ? { ...t, arms: { ...t.arms, H: { ...t.arms.H, unsupported: true } } }
        : i === 2
          ? { ...t, arms: { ...t.arms, H: { status: 'engine_failure' as const, unsupported: false } } }
          : t
  );
  assert.equal(answerCounts(scoped, 'H').scorable, 8);
});

test('G4-H criteria: a task unsupported on S stays in S\'s count, so it cannot hand criterion 2 to H', () => {
  // S answers 6 of 10 in C, one of them (T-5) a task unsupported on searxng; H answers 5.
  const s = (i: number) => ({ ...arm({ A: false, B: false, C: i < 6 }), unsupported: i === 5 });
  const h = (i: number) => arm({ A: false, B: false, C: i < 5 });
  const verdict = computeG4H({ tasks: records(10, h, s), dispatches: 10, ledgerHealthy: true, activity: cleanLedger, budgetPropertyTest: true, complete: true });
  assert.equal(answerCounts(records(10, h, s), 'S').C, 6);
  assert.equal(verdict.criteria[1].pass, false, 'dropping T-5 from S would read 5 ≥ 5 and pass');
  assert.match(verdict.criteria[1].detail, /H C 5 \(of 10\) vs S C 6 \(of 10\)/);
  assert.match(verdict.criteria[1].detail, /H lost: T-5/);
  // Criteria 3 and 4 look at the unsupported task's results as well.
  const bad = (i: number) => ({ ...arm({ A: false, B: false, C: i < 6 }, i === 5 ? { citation: { checked: 2, verbatim: 1, violations: [{ evidence: 'S1.p0', kind: 'page_passage', reason: 'not_verbatim' }] } } : {}), unsupported: i === 5 });
  assert.equal(computeG4H({ tasks: records(10, h, bad), dispatches: 10, ledgerHealthy: true, activity: cleanLedger, budgetPropertyTest: true, complete: true }).criteria[2].pass, false);
});

test('G4-H criteria: an arm with no checked passage makes criterion 3 not evaluable, not a pass', () => {
  const s = (i: number) => arm({ A: false, B: false, C: i < 6 });
  const h = (i: number) => arm({ A: i < 3, B: i < 5, C: true });
  const tasks = records(10, h, s).map((t) => ({ ...t, arms: { ...t.arms, X: { status: 'exa_failure' as const, unsupported: false, failure: 'server_error:http_500' } } }));
  const verdict = computeG4H({ tasks, dispatches: 10, ledgerHealthy: true, activity: cleanLedger, budgetPropertyTest: true, complete: true });
  assert.equal(verdict.criteria[2].pass, false);
  assert.match(verdict.criteria[2].detail, /X n\/a \(no passage checked\)/);
  assert.match(verdict.criteria[2].detail, /not evaluable for X/);
  assert.equal(verdict.pass, false);
});

test('settledDocuments: one fetch per URL under a fixed timeout, independent of which caller asked first or gave up', async () => {
  const seen: { timeoutMs: number; signal?: AbortSignal }[] = [];
  const inner: DocumentService = async (request) => {
    seen.push({ timeoutMs: request.timeoutMs, signal: request.signal });
    return page(request.url, 'text');
  };
  const { service, fetches } = settledDocuments(inner, 4_000);
  const controller = new AbortController();
  const first = service({ url: 'https://a.example.org/', timeoutMs: 1_000, signal: controller.signal });
  controller.abort();
  const second = await service({ url: 'https://a.example.org/', timeoutMs: 1_000 });
  assert.equal(await first, second);
  assert.equal(seen.length, 1);
  assert.equal(fetches(), 1);
  assert.equal(seen[0].timeoutMs, 4_000, "the fixed page timeout, not the caller's remaining deadline");
  assert.notEqual(seen[0].signal, controller.signal, 'the shared fetch is not tied to one caller');
  assert.equal(seen[0].signal?.aborted, false);

  // A page that never answers settles as a timeout by its own bound, the same failure for every caller.
  const hanging = settledDocuments(() => new Promise<RetrievedDocument>(() => undefined), 20);
  const a = hanging.service({ url: 'https://b.example.org/', timeoutMs: 1 });
  const b = hanging.service({ url: 'https://b.example.org/', timeoutMs: 1 });
  assert.equal(a, b);
  await assert.rejects(a, /page timeout/);
  await hanging.settle();
  assert.equal(hanging.fetches(), 1);
});
