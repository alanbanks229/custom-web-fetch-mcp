import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { runEngineUsage } from '../src/cli/searxng-engine-usage.js';
import {
  ALL_REQUESTS_KEY,
  ALL_REQUESTS_LIMIT,
  ARXIV_LIMIT,
  CROSSREF_LIMIT,
  DOCKER_HUB_LIMIT,
  engineLimit,
  FYND_LIMIT,
  GITHUB_LIMIT,
  HACKERNEWS_LIMIT,
  knownEnginesFor,
  MWMBL_LIMIT,
  NPM_LIMIT,
  OPENALEX_LIMIT,
  PUBMED_LIMIT,
  STACKOVERFLOW_LIMIT,
  UNKNOWN_ENGINE_LIMIT,
  WIKIDATA_LIMIT,
  WIKIPEDIA_LIMIT,
  type EngineLimit
} from '../src/search/engine-limits.js';
import {
  defaultEngineUsagePath,
  defaultEngineUsageStore,
  ENGINE_USAGE_FILE,
  EngineUsageError,
  openEngineUsageStore,
  resolveEngineUsagePath,
  type EngineUsageStore
} from '../src/search/engine-usage.js';
import { defaultLedgerPaths } from '../src/search/ledger.js';
import { SEARXNG_MIN_INTERVAL_MS, SEARXNG_WINDOW_MAX, TtlCache } from '../src/search/limits.js';
import { createSearxngProvider } from '../src/search/searxng-provider.js';
import { SearchProviderError, type SearchProviderResponse, type SearchRequest } from '../src/search/types.js';
import { createSearxngExecutor, createSearchServices, searxngFailureToToolError } from '../src/search/web-search.js';
import { searchTestConfig, callTool, startSearchApp } from './search-app-helpers.js';
import { fakeClock, sendJson, silentLogger, startMockSearxng, type MockSearxng } from './search-helpers.js';

// ── Fixtures ──────────────────────────────────────────────────────────────────────────────────

const LIVE_CONFIG = {
  version: '2026.12.12+test',
  engines: [
    { name: 'mwmbl', categories: ['general'], enabled: true },
    { name: 'wikipedia', categories: ['general'], enabled: true },
    { name: 'wikidata', categories: ['general'], enabled: true },
    { name: 'fynd', categories: ['general'], enabled: true },
    { name: 'duckduckgo', categories: ['general'], enabled: false },
    { name: 'github', categories: ['it', 'repos'], enabled: true },
    { name: 'stackoverflow', categories: ['it', 'q&a'], enabled: true },
    { name: 'npm', categories: ['it', 'packages'], enabled: true },
    { name: 'docker hub', categories: ['it', 'packages'], enabled: true },
    { name: 'hackernews', categories: ['it'], enabled: true },
    { name: 'arxiv', categories: ['science'], enabled: true },
    { name: 'crossref', categories: ['science'], enabled: true },
    { name: 'openalex', categories: ['science'], enabled: true },
    { name: 'pubmed', categories: ['science'], enabled: true }
  ]
};
const GENERAL = ['mwmbl', 'wikipedia', 'wikidata', 'fynd'];
const ONE_RESULT = { results: [{ url: 'https://nodejs.org/api/fs.html', title: 'File system', content: 'fs', engines: ['mwmbl'], positions: [1] }] };
const REQUEST: SearchRequest = { query: 'node fs readFile', category: 'general', queryIndex: 0 };
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);
const FAR = Number.MAX_SAFE_INTEGER;

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'wfm-engine-usage-'));
}

function tempStore(options: { now?: () => number; limits?: (engine: string) => EngineLimit } = {}) {
  const dir = tempDir();
  const dbPath = path.join(dir, 'state', ENGINE_USAGE_FILE);
  const store = openEngineUsageStore({ dbPath, ...options });
  return {
    dir,
    dbPath,
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** Limits with short spacing so provider tests run in real time. */
const fastLimits = (spacingMs = 20) => (engine: string): EngineLimit => ({ ...engineLimit(engine), minIntervalMs: spacingMs });

async function withMock(fn: (mock: MockSearxng, searches: () => URLSearchParams[]) => Promise<void>): Promise<void> {
  const mock = await startMockSearxng();
  mock.onConfig((_req, res) => sendJson(res, 200, LIVE_CONFIG));
  mock.onSearch((_req, res) => sendJson(res, 200, ONE_RESULT));
  try {
    await fn(mock, () => mock.requests.filter((r) => r.path === '/search' && r.form.has('q')).map((r) => r.form));
  } finally {
    await mock.close();
  }
}

function provider(mock: MockSearxng, engineUsage: EngineUsageStore, extra: Partial<Parameters<typeof createSearxngProvider>[0]> = {}) {
  return createSearxngProvider({ baseUrl: mock.baseUrl, userAgent: 'test', random: () => 0.5, engineUsage, ...extra });
}

const opts = (ms = 8_000, signal: AbortSignal = AbortSignal.timeout(ms)) => ({ signal, deadline: Date.now() + ms });
const usageOf = (store: EngineUsageStore, engine: string) => store.usage().find((row) => row.engine === engine);

// ── The limits table ──────────────────────────────────────────────────────────────────────────

test('engine limits: values keep the approved safety margins', () => {
  assert.equal(MWMBL_LIMIT.perMonth, 900);
  assert.ok(MWMBL_LIMIT.minIntervalMs >= 1_000);
  assert.ok((GITHUB_LIMIT.perMinute ?? Infinity) <= 9 && GITHUB_LIMIT.minIntervalMs >= 6_700);
  assert.equal(STACKOVERFLOW_LIMIT.perDay, 250);
  assert.ok(ARXIV_LIMIT.minIntervalMs >= 3_000);
  assert.ok(CROSSREF_LIMIT.minIntervalMs >= 1_000);
  assert.equal(OPENALEX_LIMIT.perDay, 80);
  assert.equal(PUBMED_LIMIT.upstreamPerSearch, 2);
  assert.ok(PUBMED_LIMIT.minIntervalMs >= 1_000);
  assert.ok((WIKIPEDIA_LIMIT.perMinute ?? Infinity) <= 100 && (WIKIDATA_LIMIT.perMinute ?? Infinity) <= 100);
  assert.equal(FYND_LIMIT.perDay, 200);
  assert.equal(HACKERNEWS_LIMIT.perHour, 5_000);
  assert.ok((NPM_LIMIT.perMinute ?? Infinity) <= 30 && (DOCKER_HUB_LIMIT.perMinute ?? Infinity) <= 30);
  assert.deepEqual(engineLimit('some-new-engine'), UNKNOWN_ENGINE_LIMIT);
  assert.ok(UNKNOWN_ENGINE_LIMIT.minIntervalMs >= 1_000 && UNKNOWN_ENGINE_LIMIT.perDay === 500);
  assert.equal(engineLimit('constructor'), UNKNOWN_ENGINE_LIMIT, 'no prototype lookups');
  assert.equal(ALL_REQUESTS_LIMIT.minIntervalMs, SEARXNG_MIN_INTERVAL_MS);
  assert.equal(ALL_REQUESTS_LIMIT.perHour, SEARXNG_WINDOW_MAX);
  for (const limit of [MWMBL_LIMIT, GITHUB_LIMIT, ARXIV_LIMIT, CROSSREF_LIMIT, PUBMED_LIMIT, NPM_LIMIT, UNKNOWN_ENGINE_LIMIT]) {
    assert.ok(limit.minIntervalMs >= 1_000);
  }
  assert.deepEqual(knownEnginesFor('general'), GENERAL);
  assert.deepEqual(knownEnginesFor('news'), []);
});

// ── Store: paths, permissions, fail closed ────────────────────────────────────────────────────

test('engine usage: the fixed path is refused under the test runner; the default store is in memory', () => {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  assert.throws(() => resolveEngineUsagePath(), /test runner/);
  assert.throws(() => openEngineUsageStore(), /test runner/);
  assert.equal(path.dirname(defaultEngineUsagePath()), defaultLedgerPaths().dir);
  assert.notEqual(defaultEngineUsagePath(), defaultLedgerPaths().db, 'never the ledger file');
  const store = defaultEngineUsageStore();
  try {
    assert.equal(store.location, ':memory:');
    assert.deepEqual(store.health(), { ok: true });
  } finally {
    store.close();
  }
});

test('engine usage: created with owner-only permissions (dir 0700, file 0600)', () => {
  const t = tempStore();
  try {
    assert.deepEqual(t.store.health(), { ok: true });
    assert.equal(statSync(path.dirname(t.dbPath)).mode & 0o777, 0o700);
    assert.equal(statSync(t.dbPath).mode & 0o777, 0o600);
  } finally {
    t.cleanup();
  }
});

test('engine usage: losing a creation race to another process (EEXIST) still opens the store', () => {
  const t = tempStore();
  const realExistsSync = fs.existsSync;
  try {
    t.store.close();
    // The other process created the file between this process's existence check and its 'wx' open.
    fs.existsSync = ((target: fs.PathLike) => (String(target) === t.dbPath ? false : realExistsSync(target))) as typeof fs.existsSync;
    syncBuiltinESMExports();
    const second = openEngineUsageStore({ dbPath: t.dbPath });
    try {
      assert.deepEqual(second.health(), { ok: true });
      assert.equal(second.reserve({ engines: ['mwmbl'], deadline: FAR, minRequestMs: 0 }).ok, true);
    } finally {
      second.close();
    }
  } finally {
    fs.existsSync = realExistsSync;
    syncBuiltinESMExports();
    t.cleanup();
  }
});

test('engine usage: an unusable store fails closed (wrong permissions, unwritable, garbage)', () => {
  const dir = tempDir();
  try {
    const open = path.join(dir, 'open');
    mkdirSync(open, { mode: 0o700 });
    writeFileSync(path.join(open, ENGINE_USAGE_FILE), '', { mode: 0o644 });
    chmodSync(path.join(open, ENGINE_USAGE_FILE), 0o644);
    const loose = openEngineUsageStore({ dbPath: path.join(open, ENGINE_USAGE_FILE) });
    assert.equal(loose.health().ok, false);
    assert.throws(() => loose.reserve({ engines: ['mwmbl'], deadline: FAR, minRequestMs: 0 }), EngineUsageError);

    const garbage = path.join(dir, 'garbage');
    mkdirSync(garbage, { mode: 0o700 });
    writeFileSync(path.join(garbage, ENGINE_USAGE_FILE), 'not a database at all, just text '.repeat(200), { mode: 0o600 });
    const damaged = openEngineUsageStore({ dbPath: path.join(garbage, ENGINE_USAGE_FILE) });
    assert.equal(damaged.health().ok, false);

    const readOnly = path.join(dir, 'ro');
    const t = openEngineUsageStore({ dbPath: path.join(readOnly, ENGINE_USAGE_FILE) });
    t.close();
    chmodSync(path.join(readOnly, ENGINE_USAGE_FILE), 0o400);
    const unwritable = openEngineUsageStore({ dbPath: path.join(readOnly, ENGINE_USAGE_FILE) });
    assert.equal(unwritable.health().ok, false);
    assert.throws(() => unwritable.record('mwmbl', 1), EngineUsageError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('engine usage: a write that fails (locked by another process past the busy timeout) is refused, then recovers', async () => {
  const t = tempStore();
  const { DatabaseSync } = await import('node:sqlite');
  const holder = new DatabaseSync(t.dbPath);
  try {
    holder.exec('BEGIN IMMEDIATE');
    assert.throws(() => t.store.reserve({ engines: ['mwmbl'], deadline: FAR, minRequestMs: 0 }), EngineUsageError);
    assert.equal(t.store.health().ok, false);
    holder.exec('ROLLBACK');
    assert.ok(t.store.reserve({ engines: ['mwmbl'], deadline: FAR, minRequestMs: 0 }).ok);
    assert.deepEqual(t.store.health(), { ok: true });
  } finally {
    holder.close();
    t.cleanup();
  }
});

// ── Store: spacing, quotas, windows ───────────────────────────────────────────────────────────

test('engine usage: per-engine spacing books the next slot after each engine\'s interval', () => {
  const clock = fakeClock(T0);
  const t = tempStore({ now: clock.now });
  try {
    const first = t.store.reserve({ engines: ['github', 'npm'], deadline: FAR, minRequestMs: 0 });
    assert.ok(first.ok);
    assert.equal(first.slot, T0);
    clock.advance(1_500);
    const second = t.store.reserve({ engines: ['github', 'npm'], deadline: FAR, minRequestMs: 0 });
    assert.ok(second.ok);
    assert.equal(second.slot, T0 + GITHUB_LIMIT.minIntervalMs, 'waits for the slowest included engine');
    const npmOnly = t.store.reserve({ engines: ['npm'], deadline: FAR, minRequestMs: 0 });
    assert.ok(npmOnly.ok);
    assert.equal(npmOnly.slot, second.slot + NPM_LIMIT.minIntervalMs, 'npm was charged at the shared slot');
    const arxiv = t.store.reserve({ engines: ['arxiv'], deadline: FAR, minRequestMs: 0 });
    assert.ok(arxiv.ok);
    assert.equal(arxiv.slot, npmOnly.slot + ALL_REQUESTS_LIMIT.minIntervalMs, 'global spacing applies to every request');
    const arxivAgain = t.store.reserve({ engines: ['arxiv'], deadline: FAR, minRequestMs: 0 });
    assert.ok(arxivAgain.ok);
    assert.equal(arxivAgain.slot, arxiv.slot + ARXIV_LIMIT.minIntervalMs);
  } finally {
    t.cleanup();
  }
});

test('engine usage: an engine whose wait passes the deadline is dropped; all dropped → spacing refusal with retryAfter', () => {
  const clock = fakeClock(T0);
  const t = tempStore({ now: clock.now });
  try {
    assert.ok(t.store.reserve({ engines: ['github', 'npm'], deadline: FAR, minRequestMs: 0 }).ok);
    clock.advance(2_000);
    const dropped = t.store.reserve({ engines: ['github', 'npm'], deadline: T0 + 5_000, minRequestMs: 1_000 });
    assert.ok(dropped.ok);
    assert.deepEqual(dropped.included, ['npm']);
    assert.deepEqual(dropped.skipped.map((s) => [s.engine, s.reason]), [['github', 'spacing']]);
    assert.equal(dropped.slot, T0 + 2_000);
    assert.equal(usageOf(t.store, 'github')?.minute, 1, 'a dropped engine is not charged');

    const none = t.store.reserve({ engines: ['github'], deadline: T0 + 3_000, minRequestMs: 1_000 });
    assert.equal(none.ok, false);
    if (!none.ok) {
      assert.equal(none.reason, 'spacing');
      assert.equal(none.retryAfterMs, T0 + GITHUB_LIMIT.minIntervalMs - (T0 + 2_000));
    }
  } finally {
    t.cleanup();
  }
});

test('engine usage: exhausted day and month quotas exclude the engine; the rest still run', () => {
  const clock = fakeClock(T0);
  const t = tempStore({ now: clock.now });
  try {
    t.store.seed('mwmbl', 900);
    t.store.record('stackoverflow', 250);
    clock.advance(60_000);
    const general = t.store.reserve({ engines: GENERAL, deadline: FAR, minRequestMs: 0 });
    assert.ok(general.ok);
    assert.deepEqual(general.included, ['wikipedia', 'wikidata', 'fynd']);
    assert.deepEqual(general.skipped, [{ engine: 'mwmbl', reason: 'quota', availableAt: Date.UTC(2027, 0, 1) }]);

    const it = t.store.reserve({ engines: ['stackoverflow', 'npm'], deadline: FAR, minRequestMs: 0 });
    assert.ok(it.ok);
    assert.deepEqual(it.included, ['npm']);
    assert.deepEqual(it.skipped, [{ engine: 'stackoverflow', reason: 'quota', availableAt: Date.UTC(2026, 11, 17) }]);

    const only = t.store.reserve({ engines: ['mwmbl', 'stackoverflow'], deadline: FAR, minRequestMs: 0 });
    assert.equal(only.ok, false);
    if (!only.ok) {
      assert.equal(only.reason, 'quota');
      assert.equal(only.retryAfterMs, Date.UTC(2026, 11, 17) - clock.now(), 'the soonest engine to free up');
    }
  } finally {
    t.cleanup();
  }
});

test('engine usage: rolling minute quota frees exactly when the oldest charge leaves the window', () => {
  const clock = fakeClock(T0);
  const t = tempStore({ now: clock.now, limits: (engine) => ({ ...engineLimit(engine), minIntervalMs: 0 }) });
  try {
    for (let i = 0; i < 9; i += 1) {
      assert.ok(t.store.reserve({ engines: ['github'], deadline: FAR, minRequestMs: 0 }).ok);
      clock.advance(1_000);
    }
    const full = t.store.reserve({ engines: ['github'], deadline: FAR, minRequestMs: 0 });
    assert.equal(full.ok, false);
    if (!full.ok) assert.equal(full.retryAfterMs, T0 + 60_000 - clock.now());
    clock.set(T0 + 60_000);
    assert.ok(t.store.reserve({ engines: ['github'], deadline: FAR, minRequestMs: 0 }).ok);
  } finally {
    t.cleanup();
  }
});

test('engine usage: the global hourly cap refuses every engine', () => {
  const clock = fakeClock(T0);
  const t = tempStore({ now: clock.now });
  try {
    t.store.record('unlisted-a', 300);
    clock.advance(1_000);
    const refused = t.store.reserve({ engines: ['npm'], deadline: FAR, minRequestMs: 0 });
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.reason, 'quota');
      assert.equal(refused.retryAfterMs, 60 * 60_000 - 1_000);
    }
    assert.equal(usageOf(t.store, ALL_REQUESTS_KEY)?.hour, 300);
  } finally {
    t.cleanup();
  }
});

test('engine usage: PubMed is charged two upstream requests per search', () => {
  const clock = fakeClock(T0);
  const t = tempStore({ now: clock.now });
  try {
    assert.ok(t.store.reserve({ engines: ['pubmed', 'arxiv'], deadline: FAR, minRequestMs: 0 }).ok);
    assert.equal(usageOf(t.store, 'pubmed')?.day, 2);
    assert.equal(usageOf(t.store, 'arxiv')?.day, 1);
    t.store.record('pubmed', 3);
    assert.equal(usageOf(t.store, 'pubmed')?.day, 8);
  } finally {
    t.cleanup();
  }
});

test('engine usage: day and month roll over at UTC midnight and on the 1st', () => {
  const clock = fakeClock(Date.UTC(2026, 11, 31, 23, 59, 0));
  const t = tempStore({ now: clock.now });
  try {
    t.store.seed('mwmbl', 899);
    assert.ok(t.store.reserve({ engines: ['mwmbl', 'openalex'], deadline: FAR, minRequestMs: 0 }).ok);
    t.store.record('openalex', 79);
    clock.advance(30_000);
    const full = t.store.reserve({ engines: ['mwmbl', 'openalex'], deadline: FAR, minRequestMs: 0 });
    assert.equal(full.ok, false);
    if (!full.ok) assert.equal(full.retryAfterMs, 30_000, 'both free at 00:00 UTC on the 1st');
    assert.deepEqual(
      [usageOf(t.store, 'mwmbl')?.day, usageOf(t.store, 'mwmbl')?.month, usageOf(t.store, 'openalex')?.day],
      [1, 900, 80],
      'a seed counts toward the month only'
    );

    clock.set(Date.UTC(2027, 0, 1, 0, 0, 1));
    const next = t.store.reserve({ engines: ['mwmbl', 'openalex'], deadline: FAR, minRequestMs: 0 });
    assert.ok(next.ok);
    assert.deepEqual(next.included, ['mwmbl', 'openalex']);
    assert.deepEqual([usageOf(t.store, 'mwmbl')?.month, usageOf(t.store, 'openalex')?.day], [1, 1]);

    clock.set(Date.UTC(2027, 1, 3));
    assert.ok(t.store.reserve({ engines: ['npm'], deadline: FAR, minRequestMs: 0 }).ok);
    assert.equal(usageOf(t.store, 'mwmbl'), undefined, 'rows older than the month and the last day are pruned');
  } finally {
    t.cleanup();
  }
});

test('engine usage: persists across a new store instance and is shared by two instances on one file', () => {
  const clock = fakeClock(T0);
  const t = tempStore({ now: clock.now });
  try {
    assert.ok(t.store.reserve({ engines: ['github'], deadline: FAR, minRequestMs: 0 }).ok);
    const other = openEngineUsageStore({ dbPath: t.dbPath, now: clock.now });
    try {
      const second = other.reserve({ engines: ['github'], deadline: FAR, minRequestMs: 0 });
      assert.ok(second.ok);
      assert.equal(second.slot, T0 + GITHUB_LIMIT.minIntervalMs, 'the other instance sees the first booking');
      const third = t.store.reserve({ engines: ['github'], deadline: FAR, minRequestMs: 0 });
      assert.ok(third.ok);
      assert.equal(third.slot, T0 + 2 * GITHUB_LIMIT.minIntervalMs);
    } finally {
      other.close();
    }

    t.store.close();
    const reopened = openEngineUsageStore({ dbPath: t.dbPath, now: clock.now });
    try {
      assert.equal(usageOf(reopened, 'github')?.minute, 3);
      const fourth = reopened.reserve({ engines: ['github'], deadline: FAR, minRequestMs: 0 });
      assert.ok(fourth.ok);
      assert.equal(fourth.slot, T0 + 3 * GITHUB_LIMIT.minIntervalMs, 'spacing survives a restart');
    } finally {
      reopened.close();
    }
  } finally {
    t.cleanup();
  }
});

// ── Provider ──────────────────────────────────────────────────────────────────────────────────

test('provider: sends engines= from /config and no categories (SearXNG would add category engines)', async () => {
  await withMock(async (mock, searches) => {
    const t = tempStore({ limits: fastLimits() });
    try {
      const p = provider(mock, t.store);
      await p.search(REQUEST, opts());
      await p.search({ ...REQUEST, query: 'http client', category: 'it' }, opts());
      const [general, it] = searches();
      assert.equal(general?.get('engines'), GENERAL.join(','));
      assert.equal(general?.has('categories'), false);
      assert.equal(it?.get('engines'), 'github,stackoverflow,npm,docker hub,hackernews');
      assert.equal(it?.has('categories'), false);
      assert.equal(general?.get('q'), 'node fs readFile');

      // A category with no enabled engine: SearXNG runs nothing, so categories= stays and nothing is charged.
      const before = usageOf(t.store, ALL_REQUESTS_KEY)?.hour;
      await p.search({ ...REQUEST, query: 'election', category: 'news' }, opts());
      assert.equal(searches()[2]?.get('categories'), 'news');
      assert.equal(searches()[2]?.has('engines'), false);
      assert.equal(usageOf(t.store, ALL_REQUESTS_KEY)?.hour, before);
    } finally {
      t.cleanup();
    }
  });
});

test('provider: /config unavailable → the known engines of the category are charged and named', async () => {
  await withMock(async (mock, searches) => {
    mock.onConfig((_req, res) => sendJson(res, 500, {}));
    const t = tempStore({ limits: fastLimits() });
    try {
      await provider(mock, t.store).search({ ...REQUEST, category: 'science' }, opts());
      assert.equal(searches()[0]?.get('engines'), 'arxiv,crossref,openalex,pubmed');
      assert.equal(usageOf(t.store, 'pubmed')?.minute, 2);
    } finally {
      t.cleanup();
    }
  });
});

test('provider: each HTTP attempt is charged, retries included, never refunded', async () => {
  await withMock(async (mock, searches) => {
    let calls = 0;
    mock.onSearch((_req, res) => {
      calls += 1;
      if (calls === 1) sendJson(res, 503, {});
      else sendJson(res, 200, ONE_RESULT);
    });
    const t = tempStore({ limits: fastLimits() });
    try {
      await provider(mock, t.store).search(REQUEST, opts());
      assert.equal(searches().length, 2);
      for (const engine of GENERAL) assert.equal(usageOf(t.store, engine)?.minute, 2, engine);
      assert.equal(usageOf(t.store, ALL_REQUESTS_KEY)?.minute, 2);

      mock.onSearch((_req, res) => sendJson(res, 400, {}));
      await assert.rejects(provider(mock, t.store).search({ ...REQUEST, query: 'bad' }, opts()));
      assert.equal(usageOf(t.store, 'mwmbl')?.minute, 3, 'a failed attempt still counts');
    } finally {
      t.cleanup();
    }
  });
});

test('provider: a retry the engine limits do not allow keeps the original failure', async () => {
  await withMock(async (mock, searches) => {
    mock.onSearch((_req, res) => sendJson(res, 503, {}));
    const t = tempStore({ limits: (engine) => ({ ...engineLimit(engine), minIntervalMs: 0, perMinute: 1 }) });
    try {
      const error = await provider(mock, t.store).search(REQUEST, opts()).catch((e: unknown) => e);
      assert.ok(error instanceof SearchProviderError);
      assert.equal(error.kind, 'server_error');
      assert.equal(searches().length, 1);
    } finally {
      t.cleanup();
    }
  });
});

test('provider: a cache hit charges nothing', async () => {
  await withMock(async (mock, searches) => {
    const t = tempStore({ limits: fastLimits() });
    try {
      const p = provider(mock, t.store, { cache: new TtlCache<SearchProviderResponse>(60_000, 10) });
      await p.search(REQUEST, opts());
      const hit = await p.search(REQUEST, opts());
      assert.equal(hit.diagnostics.cached, true);
      assert.equal(searches().length, 1);
      assert.equal(usageOf(t.store, 'mwmbl')?.minute, 1);
    } finally {
      t.cleanup();
    }
  });
});

test('provider: an answer that left engines out is not cached (they may be available again soon)', async () => {
  await withMock(async (mock, searches) => {
    const t = tempStore({ limits: (engine) => ({ ...engineLimit(engine), minIntervalMs: engine === 'wikidata' ? 60_000 : 20 }) });
    try {
      const p = provider(mock, t.store, { cache: new TtlCache<SearchProviderResponse>(60_000, 10) });
      await p.search(REQUEST, opts());
      const reduced = await p.search({ ...REQUEST, query: 'second' }, opts(5_000));
      assert.deepEqual(reduced.diagnostics.enginesSkipped, [{ engine: 'wikidata', reason: 'spacing' }]);
      const again = await p.search({ ...REQUEST, query: 'second' }, opts(5_000));
      assert.notEqual(again.diagnostics.cached, true);
      assert.equal(searches().length, 3, 'the reduced answer was not served from the cache');
      const full = await p.search(REQUEST, opts());
      assert.equal(full.diagnostics.cached, true, 'a complete answer is still cached');
      assert.equal(searches().length, 3);
    } finally {
      t.cleanup();
    }
  });
});

test('provider: every engine excluded → local_rate_limit (engines) → SEARCH_RATE_LIMITED with retryAfter; nothing sent', async () => {
  await withMock(async (mock, searches) => {
    const t = tempStore();
    try {
      t.store.seed('mwmbl', 900);
      t.store.record('fynd', 200);
      const limited = openEngineUsageStore({
        dbPath: t.dbPath,
        limits: (engine) => (engine === 'wikipedia' || engine === 'wikidata' ? { ...engineLimit(engine), perMinute: 0 } : engineLimit(engine))
      });
      try {
        const error = await provider(mock, limited).search(REQUEST, opts()).catch((e: unknown) => e);
        assert.ok(error instanceof SearchProviderError);
        assert.equal(error.kind, 'local_rate_limit');
        assert.equal(error.limit, 'engines');
        assert.ok((error.retryAfterMs ?? 0) > 0 && (error.retryAfterMs ?? 0) <= 60_000, String(error.retryAfterMs));
        assert.equal(searches().length, 0);
        const tool = searxngFailureToToolError(error, { markUnavailable() {}, markMisconfigured() {} } as never);
        assert.equal(tool.type, 'SEARCH_RATE_LIMITED');
        assert.equal(tool.retryable, true);
        assert.equal(tool.info.scope, 'engines');
        assert.match(String(tool.info.retryAfterSeconds), /^\d+$/);
        assert.match(tool.message, /rate limit/);
      } finally {
        limited.close();
      }
    } finally {
      t.cleanup();
    }
  });
});

test('provider: an unusable store refuses the request (fail closed) → SEARCH_UNAVAILABLE', async () => {
  await withMock(async (mock, searches) => {
    const dir = tempDir();
    try {
      writeFileSync(path.join(dir, ENGINE_USAGE_FILE), '', { mode: 0o644 });
      chmodSync(path.join(dir, ENGINE_USAGE_FILE), 0o644);
      chmodSync(dir, 0o700);
      const broken = openEngineUsageStore({ dbPath: path.join(dir, ENGINE_USAGE_FILE) });
      const error = await provider(mock, broken).search(REQUEST, opts()).catch((e: unknown) => e);
      assert.ok(error instanceof SearchProviderError);
      assert.equal(error.kind, 'not_usable');
      assert.equal(searches().length, 0);
      let marked = false;
      const tool = searxngFailureToToolError(error, { markUnavailable: () => (marked = true), markMisconfigured: () => (marked = true) } as never);
      assert.equal(tool.type, 'SEARCH_UNAVAILABLE');
      assert.deepEqual(tool.info, { state: 'unavailable', reason: 'engine_usage_store' });
      assert.match(tool.message, /quotas cannot be honoured/);
      assert.equal(marked, false, 'SearXNG itself is not marked down');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('provider: spacing waits in real time; an engine that cannot fit the deadline is dropped and reported', async () => {
  await withMock(async (mock, searches) => {
    const t = tempStore({ limits: (engine) => ({ ...engineLimit(engine), minIntervalMs: engine === 'wikidata' ? 60_000 : 150 }) });
    try {
      const p = provider(mock, t.store);
      await p.search(REQUEST, opts());
      const started = Date.now();
      const second = await p.search({ ...REQUEST, query: 'second' }, opts(5_000));
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 120, `waited for spacing (${elapsed} ms)`);
      assert.equal(searches()[1]?.get('engines'), 'mwmbl,wikipedia,fynd');
      assert.deepEqual(second.diagnostics.enginesSkipped, [{ engine: 'wikidata', reason: 'spacing' }]);
    } finally {
      t.cleanup();
    }
  });
});

test('provider: abort during the spacing wait rejects with the reason and leaves no timer or listener', async () => {
  await withMock(async (mock, searches) => {
    const t = tempStore({ limits: (engine) => ({ ...engineLimit(engine), minIntervalMs: 5_000 }) });
    try {
      const p = provider(mock, t.store);
      await p.search(REQUEST, opts());
      const controller = new AbortController();
      const timersBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
      const pending = p.search({ ...REQUEST, query: 'second' }, { signal: controller.signal, deadline: Date.now() + 20_000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(getEventListeners(controller.signal, 'abort').length >= 1, 'waiting on the signal');
      controller.abort(new Error('cancelled'));
      await assert.rejects(pending, /cancelled/);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      const timersAfter = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
      assert.ok(timersAfter <= timersBefore, `no timer left behind (${timersBefore} → ${timersAfter})`);
      assert.equal(searches().length, 1, 'the aborted request was never sent');
      assert.equal(usageOf(t.store, 'mwmbl')?.minute, 2, 'the booked slot stays charged');
    } finally {
      t.cleanup();
    }
  });
});

// ── Executor note and service wiring ──────────────────────────────────────────────────────────

test('executor: skipped engines become one short note naming them and the reason', async () => {
  await withMock(async (mock) => {
    const t = tempStore();
    try {
      t.store.seed('mwmbl', 900);
      const readiness = { current: () => ({ kind: 'ready' }), markReady() {}, markUnavailable() {}, markMisconfigured() {} } as never;
      const run = await createSearxngExecutor(provider(mock, t.store), readiness)(
        { queries: ['node fs readFile'], category: 'general', includeDomains: [], excludeDomains: [] } as never,
        { signal: AbortSignal.timeout(8_000), deadline: Date.now() + 8_000 } as never
      );
      assert.deepEqual(run.notes, ['Some search engines were left out to stay within their rate limits: mwmbl (quota).']);
    } finally {
      t.cleanup();
    }
  });
});

test('services: web_search uses the injected engine store (engines= sent, usage recorded, note returned)', async () => {
  await withMock(async (mock, searches) => {
    const t = tempStore();
    try {
      t.store.seed('mwmbl', 900);
      const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
      const services = createSearchServices(config, silentLogger, { now: fakeClock().now, searxngEngineUsage: t.store });
      const app = await startSearchApp(config, services);
      try {
        const result = await callTool(app.baseUrl, 'web_search', { query: 'node fs readFile', mode: 'discovery' });
        assert.equal(result.structuredContent?.ok, true, JSON.stringify(result));
        assert.equal(searches()[0]?.get('engines'), 'wikipedia,wikidata,fynd');
        assert.ok((result.structuredContent.diagnostics.notes as string[]).some((note) => note.includes('mwmbl (quota)')));
        assert.equal(usageOf(t.store, 'wikipedia')?.minute, 1);
      } finally {
        await app.stop();
      }
    } finally {
      t.cleanup();
    }
  });
});

test('services: an unusable engine store refuses SearXNG searches with SEARCH_UNAVAILABLE', async () => {
  await withMock(async (mock, searches) => {
    const dir = tempDir();
    try {
      writeFileSync(path.join(dir, ENGINE_USAGE_FILE), '', { mode: 0o666 });
      chmodSync(path.join(dir, ENGINE_USAGE_FILE), 0o666);
      const broken = openEngineUsageStore({ dbPath: path.join(dir, ENGINE_USAGE_FILE) });
      const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin });
      const services = createSearchServices(config, silentLogger, { now: fakeClock().now, searxngEngineUsage: broken });
      const app = await startSearchApp(config, services);
      try {
        const result = await callTool(app.baseUrl, 'web_search', { query: 'node fs readFile', mode: 'discovery' });
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result), /SEARCH_UNAVAILABLE/);
        assert.match(JSON.stringify(result), /engine_usage_store/);
        assert.equal(searches().length, 0);
        const health = (await (await fetch(`${app.baseUrl}/health/search`)).json()) as { searxng: { engineUsage?: string } };
        assert.equal(health.searxng.engineUsage, 'not_usable');
      } finally {
        await app.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── CLI ───────────────────────────────────────────────────────────────────────────────────────

test('search:engine-usage: --seed, --record and the usage table; --db is test-only', () => {
  const dir = tempDir();
  const db = path.join(dir, 'state', ENGINE_USAGE_FILE);
  const lines: string[] = [];
  const errors: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => errors.push(line) };
  const env = { NODE_TEST_CONTEXT: 'child' };
  const clock = fakeClock(T0);
  try {
    assert.equal(runEngineUsage(['--db', db], { env, io, now: clock.now }), 0);
    assert.ok(lines.some((line) => line.includes('No usage recorded')));

    assert.equal(runEngineUsage(['--db', db, '--seed', 'mwmbl=120'], { env, io, now: clock.now }), 0);
    assert.equal(runEngineUsage(['--db', db, '--record', 'mwmbl=1', '--record', 'docker hub=1', '--record', 'pubmed=1'], { env, io, now: clock.now }), 0);
    lines.length = 0;
    assert.equal(runEngineUsage(['--db', db], { env, io, now: clock.now }), 0);
    const row = (engine: string) => lines.find((line) => line.startsWith(`${engine} `)) ?? '';
    assert.match(row('mwmbl'), /\b1\/-\s+1\/-\s+1\/-\s+121\/900\b/);
    assert.match(row('docker hub'), /\b1\/30\b/);
    assert.match(row('pubmed'), /\b2\/-/);
    assert.ok(existsSync(db));

    assert.equal(runEngineUsage(['--db', db, '--seed', 'mwmbl=abc'], { env, io }), 2);
    assert.equal(runEngineUsage(['--db', db, '--seed', 'mwmbl=0'], { env, io }), 2);
    assert.equal(runEngineUsage(['--db', db, 'extra'], { env, io }), 2);
    assert.equal(runEngineUsage(['--db', db], { env: {}, io }), 2, '--db is refused outside the test runner');
    assert.ok(errors.some((line) => line.includes('--db exists for tests only')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
