import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { METERED_PROVIDERS, type MeteredProviderName } from './config.js';

/**
 * Machine-wide usage ledger for credit-metered search providers
 * (docs/web-search/10-metered-providers.md#ledger).
 *
 * - One fixed production path, shared by every checkout, worktree, test instance and CLI process.
 *   Tests must pass an explicit temporary path; the default path is refused under the test runner.
 * - Fail closed: a missing, lost, corrupted, unwritable or wrongly-permissioned ledger is reported as
 *   unhealthy and every metered provider is disabled. It is never created, repaired or replaced
 *   automatically; `initLedger` and `recoverLedger` are explicit owner steps.
 * - Reservations are committed before dispatch inside BEGIN IMMEDIATE and count immediately. Nothing
 *   releases a reservation automatically, so a crash keeps the full amount counted.
 * - Stores integers, timestamps, provider names, outcome classes, provider request ids and a hash of the
 *   client address. Never query text, URLs, titles, excerpts or key values.
 */

export const SCHEMA_VERSION = '1';
export const WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BUSY_TIMEOUT_MS = 5_000;

export type LedgerHealth =
  | { readonly state: 'healthy' }
  | { readonly state: 'ledger_missing' | 'ledger_lost' | 'ledger_unhealthy'; readonly detail: string };

export type RowState = 'reserved' | 'settled' | 'released' | 'uncertain';

export type BlockReason = 'quota_exhausted' | 'auth' | 'unexpected_cost' | 'paygo_enabled' | 'pricing_changed';

export interface ActiveBlock {
  readonly reason: BlockReason;
  readonly createdAt: number;
  readonly until?: number;
}

export interface ReportInput {
  readonly periodStart: number;
  readonly periodEnd: number;
  /** Account-wide usage for the period, in the provider's unit. */
  readonly used: number;
  /** When the provider's data was current (e.g. Brave data_refreshed_at); usage after it may be missing. */
  readonly effectiveAt: number;
  /** Tavily: true only when paygo fields were present and zero and the plan limit is within the free plan. */
  readonly paygoConfirmedOff?: boolean;
  readonly planLimit?: number;
  readonly source: string;
}

export interface StoredReport extends ReportInput {
  readonly fetchedAt: number;
}

export interface Verification {
  readonly attestedAt: number;
  readonly safeguards: boolean;
  readonly terms: boolean;
  readonly usageFloor: number;
}

export interface ReserveRequest {
  readonly provider: MeteredProviderName;
  readonly amount: number;
  readonly toolCallId: string;
  readonly clientKey: string;
  /** Local allowance for the rolling 31-day window. */
  readonly windowLimit: number;
  readonly dailyLimit: number;
  readonly clientDailyLimit: number;
  /** safetyFraction × free allowance, checked against a current provider report when one exists. */
  readonly accountLimit: number;
  readonly reportLagMs: number;
}

export type ReserveResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: 'budget_exhausted' | 'daily_cap' | 'client_cap' | 'account_cap' };

export interface UsageFigures {
  readonly windowUsed: number;
  readonly dayUsed: number;
  readonly uncertainAmount: number;
  readonly reservedAmount: number;
  readonly uncertainCount: number;
  readonly oldestInWindow?: number;
}

export interface LedgerPaths {
  readonly db: string;
  readonly marker: string;
  readonly dir: string;
}

export function defaultLedgerPaths(): LedgerPaths {
  // The account's home directory from the user database, not $HOME: changing an environment variable
  // must not silently select a second ledger (a second budget).
  const dir = path.join(os.userInfo().homedir, '.local', 'state', 'web-fetch-mcp');
  return { dir, db: path.join(dir, 'search-usage.sqlite'), marker: path.join(dir, 'ledger.id') };
}

export function ledgerPathsFor(dbPath: string): LedgerPaths {
  const dir = path.dirname(dbPath);
  return { dir, db: dbPath, marker: path.join(dir, 'ledger.id') };
}

/**
 * Resolves the ledger location. The production path is fixed (no environment override): a second path
 * would be a second budget. Tests must pass a temporary path; the default is refused under the test runner.
 */
export function resolveLedgerPaths(dbPath?: string): LedgerPaths {
  if (dbPath) {
    return ledgerPathsFor(path.resolve(dbPath));
  }

  if (process.env.NODE_TEST_CONTEXT) {
    throw new Error('The production usage ledger may not be opened from the test runner; pass a temporary path.');
  }

  return defaultLedgerPaths();
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE requests (
  id TEXT PRIMARY KEY,
  tool_call_id TEXT,
  provider TEXT NOT NULL,
  client_key TEXT,
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'released', 'uncertain')),
  reserved_amount INTEGER NOT NULL CHECK (reserved_amount >= 0),
  settled_amount INTEGER CHECK (settled_amount IS NULL OR settled_amount >= 0),
  provider_reported_cost INTEGER,
  outcome TEXT,
  provider_request_id TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX requests_provider_created ON requests (provider, created_at);
CREATE TABLE blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  until INTEGER,
  key_fingerprint TEXT,
  pricing_verified_on TEXT
);
CREATE TABLE reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  used INTEGER NOT NULL,
  effective_at INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  paygo_confirmed_off INTEGER,
  plan_limit INTEGER,
  source TEXT NOT NULL
);
CREATE TABLE verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  attested_at INTEGER NOT NULL,
  safeguards INTEGER NOT NULL,
  terms INTEGER NOT NULL,
  usage_floor INTEGER NOT NULL
);
`;

/** Creates a new ledger and its marker. Refuses if either already exists. Owner step. */
export function initLedger(options: { dbPath?: string; now?: () => number } = {}): { id: string; paths: LedgerPaths } {
  const paths = resolveLedgerPaths(options.dbPath);
  if (existsSync(paths.db) || existsSync(paths.marker)) {
    throw new LedgerError('A usage ledger or its marker already exists here; init refuses to replace it.');
  }

  const id = randomUUID();
  createDatabase(paths, id, options.now ?? Date.now);
  writeMarker(paths, id);
  return { id, paths };
}

/**
 * Recreates a lost ledger bound to the existing marker. Every provider starts unverified, so the owner
 * must attest current account usage again before any metered request. Owner step.
 */
export function recoverLedger(options: { dbPath?: string; now?: () => number } = {}): { id: string; paths: LedgerPaths } {
  const paths = resolveLedgerPaths(options.dbPath);
  if (!existsSync(paths.marker)) {
    throw new LedgerError('No ledger marker exists; use init for a first-time setup.');
  }

  if (existsSync(paths.db)) {
    throw new LedgerError('A ledger database exists; recover only replaces a missing one. Move it aside first if it is damaged.');
  }

  const id = readFileSync(paths.marker, 'utf8').trim();
  if (!/^[0-9a-f-]{36}$/.test(id)) {
    throw new LedgerError('The ledger marker is unreadable.');
  }

  createDatabase(paths, id, options.now ?? Date.now);
  return { id, paths };
}

function createDatabase(paths: LedgerPaths, id: string, now: () => number): void {
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  chmodSync(paths.dir, 0o700);
  // Create the file with owner-only permissions before SQLite opens it.
  closeSync(openSync(paths.db, 'wx', 0o600));
  const db = new DatabaseSync(paths.db);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(SCHEMA);
    const insert = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    insert.run('schema_version', SCHEMA_VERSION);
    insert.run('ledger_id', id);
    insert.run('created_at', String(now()));
  } finally {
    db.close();
  }

  chmodSync(paths.db, 0o600);
}

function writeMarker(paths: LedgerPaths, id: string): void {
  writeFileSync(paths.marker, `${id}\n`, { mode: 0o600, flag: 'wx' });
}

export interface UsageLedger {
  readonly paths: LedgerPaths;
  health(): LedgerHealth;
  reserve(request: ReserveRequest): ReserveResult;
  markDispatched(id: string): void;
  settle(id: string, settlement: { amount: number; outcome: string; providerRequestId?: string; providerReportedCost?: number }): void;
  release(id: string, outcome: string): void;
  markUncertain(id: string, outcome: string): void;
  recordExternal(provider: MeteredProviderName, amount: number, outcome?: string): void;
  block(provider: MeteredProviderName, reason: BlockReason, options?: { until?: number; keyFingerprint?: string; pricingVerifiedOn?: string }): void;
  activeBlock(provider: MeteredProviderName, context: { keyFingerprint?: string; pricingVerifiedOn: string }): ActiveBlock | undefined;
  recordReport(provider: MeteredProviderName, report: ReportInput): void;
  latestReport(provider: MeteredProviderName): StoredReport | undefined;
  /**
   * Cross-process single-flight for periodic jobs (Tavily reconciliation): true and the lease is
   * taken when no process took it within `ttlMs`; false otherwise or when the ledger is not usable.
   */
  claimLease(name: string, ttlMs: number): boolean;
  attest(provider: MeteredProviderName, attestation: { safeguards: boolean; terms: boolean; usageFloor: number }): void;
  verification(provider: MeteredProviderName): Verification | undefined;
  usage(provider: MeteredProviderName, clientKey?: string): UsageFigures;
  /** Reads a request row; for tests and diagnostics only. Contains no secrets. */
  row(id: string): Record<string, unknown> | undefined;
  close(): void;
}

class UnhealthyLedger implements UsageLedger {
  constructor(
    readonly paths: LedgerPaths,
    private readonly state: Exclude<LedgerHealth, { state: 'healthy' }>
  ) {}

  health(): LedgerHealth {
    return this.state;
  }

  private refuse(): never {
    throw new LedgerError(`Usage ledger is not usable (${this.state.state}).`);
  }

  reserve(): ReserveResult {
    return this.refuse();
  }
  markDispatched(): void {
    this.refuse();
  }
  settle(): void {
    this.refuse();
  }
  release(): void {
    this.refuse();
  }
  markUncertain(): void {
    this.refuse();
  }
  recordExternal(): void {
    this.refuse();
  }
  block(): void {
    this.refuse();
  }
  activeBlock(): ActiveBlock | undefined {
    return undefined;
  }
  recordReport(): void {
    this.refuse();
  }
  latestReport(): StoredReport | undefined {
    return undefined;
  }
  claimLease(): boolean {
    return false;
  }
  attest(): void {
    this.refuse();
  }
  verification(): Verification | undefined {
    return undefined;
  }
  usage(): UsageFigures {
    return { windowUsed: 0, dayUsed: 0, uncertainAmount: 0, reservedAmount: 0, uncertainCount: 0 };
  }
  row(): Record<string, unknown> | undefined {
    return undefined;
  }
  close(): void {}
}

/** Opens the ledger. Never creates, repairs or replaces anything; problems are reported through health(). */
export function openLedger(options: { dbPath?: string; now?: () => number } = {}): UsageLedger {
  const paths = resolveLedgerPaths(options.dbPath);
  const now = options.now ?? Date.now;
  const unhealthy = (state: 'ledger_missing' | 'ledger_lost' | 'ledger_unhealthy', detail: string) =>
    new UnhealthyLedger(paths, { state, detail });

  if (!existsSync(paths.db)) {
    return existsSync(paths.marker)
      ? unhealthy('ledger_lost', 'the ledger database is missing but its marker exists; run search:usage -- recover, then attest')
      : unhealthy('ledger_missing', 'no usage ledger; run search:usage -- init, then attest');
  }

  const permissionProblem = checkPermissions(paths);
  if (permissionProblem) {
    return unhealthy('ledger_unhealthy', permissionProblem);
  }

  if (!existsSync(paths.marker)) {
    return unhealthy('ledger_lost', 'the ledger marker is missing');
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(paths.db);
  } catch {
    return unhealthy('ledger_unhealthy', 'the ledger could not be opened');
  }

  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const check = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
    if (!check || Object.values(check)[0] !== 'ok') {
      db.close();
      return unhealthy('ledger_unhealthy', 'integrity check failed');
    }

    const meta = new Map(
      (db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value])
    );
    if (meta.get('schema_version') !== SCHEMA_VERSION) {
      db.close();
      return unhealthy('ledger_unhealthy', 'unknown ledger schema version');
    }

    const markerId = readFileSync(paths.marker, 'utf8').trim();
    if (meta.get('ledger_id') !== markerId) {
      db.close();
      return unhealthy('ledger_lost', 'the ledger does not match its marker (replaced or restored from elsewhere)');
    }

    db.exec('PRAGMA journal_mode = WAL');
    // Proves the file is writable without changing anything (BEGIN IMMEDIATE alone succeeds on a
    // read-only file; only an actual write fails).
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec("UPDATE meta SET value = value WHERE key = 'schema_version'");
    } finally {
      db.exec('ROLLBACK');
    }
  } catch {
    try {
      db.close();
    } catch {
      // ignore
    }
    return unhealthy('ledger_unhealthy', 'the ledger is damaged or not writable');
  }

  return new SqliteLedger(db, paths, now);
}

function checkPermissions(paths: LedgerPaths): string | undefined {
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    for (const [target, label] of [
      [paths.dir, 'directory'],
      [paths.db, 'file']
    ] as const) {
      const stat = statSync(target);
      if (uid !== undefined && stat.uid !== uid) {
        return `the ledger ${label} is not owned by this user`;
      }

      if ((stat.mode & 0o077) !== 0) {
        return `the ledger ${label} is accessible by other users (expected owner-only permissions)`;
      }
    }
  } catch {
    return 'the ledger could not be inspected';
  }

  return undefined;
}

const COUNTED = "state IN ('reserved', 'settled', 'uncertain')";
const AMOUNT = 'COALESCE(settled_amount, reserved_amount)';

class SqliteLedger implements UsageLedger {
  private unhealthyDetail: string | undefined;

  constructor(
    private readonly db: DatabaseSync,
    readonly paths: LedgerPaths,
    private readonly now: () => number
  ) {}

  health(): LedgerHealth {
    return this.unhealthyDetail ? { state: 'ledger_unhealthy', detail: this.unhealthyDetail } : { state: 'healthy' };
  }

  /** Any failed write marks the ledger unhealthy for the rest of the process (fail closed). */
  private write<T>(operation: () => T): T {
    if (this.unhealthyDetail) {
      throw new LedgerError(`Usage ledger is not usable (${this.unhealthyDetail}).`);
    }

    try {
      return operation();
    } catch (error) {
      this.unhealthyDetail = 'a ledger write failed';
      throw new LedgerError(`Usage ledger write failed: ${error instanceof Error ? error.name : 'error'}`);
    }
  }

  reserve(request: ReserveRequest): ReserveResult {
    return this.write(() => {
      const at = this.now();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const sum = (where: string, ...params: Array<string | number>) =>
          Number(
            (this.db.prepare(`SELECT COALESCE(SUM(${AMOUNT}), 0) AS total FROM requests WHERE provider = ? AND ${COUNTED} ${where}`).get(
              request.provider,
              ...params
            ) as { total: number }).total
          );

        const windowUsed = sum('AND created_at > ?', at - WINDOW_MS);
        if (windowUsed + request.amount > request.windowLimit) {
          this.db.exec('ROLLBACK');
          return { ok: false, reason: 'budget_exhausted' } as const;
        }

        const dayStart = Math.floor(at / DAY_MS) * DAY_MS;
        if (sum('AND created_at >= ?', dayStart) + request.amount > request.dailyLimit) {
          this.db.exec('ROLLBACK');
          return { ok: false, reason: 'daily_cap' } as const;
        }

        if (sum('AND created_at >= ? AND client_key = ?', dayStart, request.clientKey) + request.amount > request.clientDailyLimit) {
          this.db.exec('ROLLBACK');
          return { ok: false, reason: 'client_cap' } as const;
        }

        const report = this.latestReportRow(request.provider);
        if (report && report.periodStart <= at && at < report.periodEnd) {
          const since = sum('AND created_at > ?', report.effectiveAt - request.reportLagMs);
          if (report.used + since + request.amount > request.accountLimit) {
            this.db.exec('ROLLBACK');
            return { ok: false, reason: 'account_cap' } as const;
          }
        }

        const id = randomUUID();
        this.db
          .prepare(
            `INSERT INTO requests (id, tool_call_id, provider, client_key, created_at, state, reserved_amount, updated_at)
             VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?)`
          )
          .run(id, request.toolCallId, request.provider, request.clientKey, at, request.amount, at);
        this.db.exec('COMMIT');
        return { ok: true, id } as const;
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw error;
      }
    });
  }

  markDispatched(id: string): void {
    this.write(() => {
      const result = this.db
        .prepare("UPDATE requests SET dispatched_at = ?, updated_at = ? WHERE id = ? AND state = 'reserved'")
        .run(this.now(), this.now(), id);
      if (Number(result.changes) !== 1) throw new Error('no reserved row');
    });
  }

  settle(id: string, settlement: { amount: number; outcome: string; providerRequestId?: string; providerReportedCost?: number }): void {
    this.write(() => {
      const result = this.db
        .prepare(
          `UPDATE requests SET state = 'settled', settled_amount = ?, outcome = ?, provider_request_id = ?, provider_reported_cost = ?, updated_at = ?
           WHERE id = ? AND state = 'reserved'`
        )
        .run(
          Math.max(0, Math.round(settlement.amount)),
          settlement.outcome,
          settlement.providerRequestId?.slice(0, 120) ?? null,
          settlement.providerReportedCost ?? null,
          this.now(),
          id
        );
      if (Number(result.changes) !== 1) throw new Error('no reserved row');
    });
  }

  release(id: string, outcome: string): void {
    this.write(() => {
      const result = this.db
        .prepare("UPDATE requests SET state = 'released', settled_amount = 0, outcome = ?, updated_at = ? WHERE id = ? AND state = 'reserved'")
        .run(outcome, this.now(), id);
      if (Number(result.changes) !== 1) throw new Error('no reserved row');
    });
  }

  markUncertain(id: string, outcome: string): void {
    this.write(() => {
      const result = this.db
        .prepare("UPDATE requests SET state = 'uncertain', outcome = ?, updated_at = ? WHERE id = ? AND state = 'reserved'")
        .run(outcome, this.now(), id);
      if (Number(result.changes) !== 1) throw new Error('no reserved row');
    });
  }

  recordExternal(provider: MeteredProviderName, amount: number, outcome = 'external'): void {
    if (!Number.isInteger(amount) || amount < 0) {
      throw new LedgerError('External usage must be a non-negative integer in the provider unit.');
    }

    this.write(() => {
      const at = this.now();
      this.db
        .prepare(
          `INSERT INTO requests (id, provider, created_at, state, reserved_amount, settled_amount, outcome, updated_at)
           VALUES (?, ?, ?, 'settled', ?, ?, ?, ?)`
        )
        .run(randomUUID(), provider, at, amount, amount, outcome.slice(0, 60), at);
    });
  }

  block(
    provider: MeteredProviderName,
    reason: BlockReason,
    options: { until?: number; keyFingerprint?: string; pricingVerifiedOn?: string } = {}
  ): void {
    this.write(() => {
      this.db
        .prepare(
          'INSERT INTO blocks (provider, reason, created_at, until, key_fingerprint, pricing_verified_on) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(provider, reason, this.now(), options.until ?? null, options.keyFingerprint ?? null, options.pricingVerifiedOn ?? null);
    });
  }

  /**
   * Each block clears only by its own rule; there is no manual unblock:
   * - quota_exhausted: when `until` passes (the 2nd of the next month, 00:00 UTC).
   * - auth: when the configured key differs from the one that failed.
   * - unexpected_cost / pricing_changed: a newer pricing verifiedOn AND a newer owner attestation.
   * - paygo_enabled: the above AND a newer Tavily report confirming pay-as-you-go is off.
   */
  activeBlock(provider: MeteredProviderName, context: { keyFingerprint?: string; pricingVerifiedOn: string }): ActiveBlock | undefined {
    const rows = this.db
      .prepare('SELECT reason, created_at, until, key_fingerprint, pricing_verified_on FROM blocks WHERE provider = ? ORDER BY created_at DESC')
      .all(provider) as Array<{ reason: BlockReason; created_at: number; until: number | null; key_fingerprint: string | null; pricing_verified_on: string | null }>;
    const at = this.now();
    const verification = this.verification(provider);
    const report = this.latestReport(provider);

    for (const row of rows) {
      const block: ActiveBlock = { reason: row.reason, createdAt: row.created_at, ...(row.until !== null ? { until: row.until } : {}) };
      switch (row.reason) {
        case 'quota_exhausted':
          if (row.until === null || at < row.until) return block;
          break;
        case 'auth':
          if (!context.keyFingerprint || context.keyFingerprint === row.key_fingerprint) return block;
          break;
        case 'unexpected_cost':
        case 'pricing_changed':
        case 'paygo_enabled': {
          const pricingNewer = row.pricing_verified_on !== null && context.pricingVerifiedOn > row.pricing_verified_on;
          const attestedAfter = verification !== undefined && verification.attestedAt > row.created_at;
          const paygoCleared =
            row.reason !== 'paygo_enabled' ||
            (report !== undefined && report.fetchedAt > row.created_at && report.paygoConfirmedOff === true);
          if (!(pricingNewer && attestedAfter && paygoCleared)) return block;
          break;
        }
        default:
          return block; // unknown reasons stay active
      }
    }

    return undefined;
  }

  recordReport(provider: MeteredProviderName, report: ReportInput): void {
    this.write(() => {
      this.db
        .prepare(
          `INSERT INTO reports (provider, period_start, period_end, used, effective_at, fetched_at, paygo_confirmed_off, plan_limit, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          provider,
          report.periodStart,
          report.periodEnd,
          Math.max(0, Math.round(report.used)),
          report.effectiveAt,
          this.now(),
          report.paygoConfirmedOff === undefined ? null : report.paygoConfirmedOff ? 1 : 0,
          report.planLimit ?? null,
          report.source.slice(0, 60)
        );
    });
  }

  /**
   * The most recently written report (insertion order, not `fetched_at`): a clock that steps back
   * must never let an older confirmation outrank a newer unsafe answer (owner safeguard 1).
   */
  private latestReportRow(provider: MeteredProviderName): StoredReport | undefined {
    const row = this.db
      .prepare(
        `SELECT period_start, period_end, used, effective_at, fetched_at, paygo_confirmed_off, plan_limit, source
         FROM reports WHERE provider = ? ORDER BY id DESC LIMIT 1`
      )
      .get(provider) as
      | { period_start: number; period_end: number; used: number; effective_at: number; fetched_at: number; paygo_confirmed_off: number | null; plan_limit: number | null; source: string }
      | undefined;
    if (!row) return undefined;
    return {
      periodStart: row.period_start,
      periodEnd: row.period_end,
      used: row.used,
      effectiveAt: row.effective_at,
      fetchedAt: row.fetched_at,
      ...(row.paygo_confirmed_off !== null ? { paygoConfirmedOff: row.paygo_confirmed_off === 1 } : {}),
      ...(row.plan_limit !== null ? { planLimit: row.plan_limit } : {}),
      source: row.source
    };
  }

  latestReport(provider: MeteredProviderName): StoredReport | undefined {
    return this.latestReportRow(provider);
  }

  claimLease(name: string, ttlMs: number): boolean {
    if (this.unhealthyDetail) return false;
    const key = `lease:${name}`;
    return this.write(() => {
      const at = this.now();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
        const last = row ? Number(row.value) : Number.NaN;
        // Held when taken within `ttlMs` either way: a lease stamped slightly in the future (a clock
        // that stepped back) still counts as held; one far in the future is taken over.
        if (Number.isFinite(last) && Math.abs(at - last) < ttlMs) {
          this.db.exec('ROLLBACK');
          return false;
        }
        this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(at));
        this.db.exec('COMMIT');
        return true;
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // already rolled back
        }
        throw error;
      }
    });
  }

  attest(provider: MeteredProviderName, attestation: { safeguards: boolean; terms: boolean; usageFloor: number }): void {
    if (!attestation.safeguards || !attestation.terms) {
      throw new LedgerError('Attestation requires both --safeguards and --terms.');
    }

    if (!Number.isInteger(attestation.usageFloor) || attestation.usageFloor < 0) {
      throw new LedgerError('--usage must be a non-negative integer in the provider unit.');
    }

    this.write(() => {
      const at = this.now();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db
          .prepare('INSERT INTO verifications (provider, attested_at, safeguards, terms, usage_floor) VALUES (?, ?, 1, 1, ?)')
          .run(provider, at, attestation.usageFloor);
        if (attestation.usageFloor > 0) {
          this.db
            .prepare(
              `INSERT INTO requests (id, provider, created_at, state, reserved_amount, settled_amount, outcome, updated_at)
               VALUES (?, ?, ?, 'settled', ?, ?, 'attested_usage', ?)`
            )
            .run(randomUUID(), provider, at, attestation.usageFloor, attestation.usageFloor, at);
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  verification(provider: MeteredProviderName): Verification | undefined {
    const row = this.db
      .prepare('SELECT attested_at, safeguards, terms, usage_floor FROM verifications WHERE provider = ? ORDER BY attested_at DESC, id DESC LIMIT 1')
      .get(provider) as { attested_at: number; safeguards: number; terms: number; usage_floor: number } | undefined;
    return row
      ? { attestedAt: row.attested_at, safeguards: row.safeguards === 1, terms: row.terms === 1, usageFloor: row.usage_floor }
      : undefined;
  }

  usage(provider: MeteredProviderName, clientKey?: string): UsageFigures {
    const at = this.now();
    const dayStart = Math.floor(at / DAY_MS) * DAY_MS;
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN ${COUNTED} AND created_at > ? THEN ${AMOUNT} END), 0) AS window_used,
           COALESCE(SUM(CASE WHEN ${COUNTED} AND created_at >= ? ${clientKey ? 'AND client_key = ?' : ''} THEN ${AMOUNT} END), 0) AS day_used,
           COALESCE(SUM(CASE WHEN state = 'uncertain' AND created_at > ? THEN reserved_amount END), 0) AS uncertain_amount,
           COALESCE(SUM(CASE WHEN state = 'uncertain' AND created_at > ? THEN 1 END), 0) AS uncertain_count,
           COALESCE(SUM(CASE WHEN state = 'reserved' AND created_at > ? THEN reserved_amount END), 0) AS reserved_amount,
           MIN(CASE WHEN ${COUNTED} AND created_at > ? THEN created_at END) AS oldest
         FROM requests WHERE provider = ?`
      )
      .get(
        ...([at - WINDOW_MS, dayStart, ...(clientKey ? [clientKey] : []), at - WINDOW_MS, at - WINDOW_MS, at - WINDOW_MS, at - WINDOW_MS, provider] as Array<
          string | number
        >)
      ) as { window_used: number; day_used: number; uncertain_amount: number; uncertain_count: number; reserved_amount: number; oldest: number | null };
    return {
      windowUsed: Number(row.window_used),
      dayUsed: Number(row.day_used),
      uncertainAmount: Number(row.uncertain_amount),
      uncertainCount: Number(row.uncertain_count),
      reservedAmount: Number(row.reserved_amount),
      ...(row.oldest !== null ? { oldestInWindow: Number(row.oldest) } : {})
    };
  }

  row(id: string): Record<string, unknown> | undefined {
    return this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}

/** Exhaustion blocks expire on the 2nd of the next month, 00:00 UTC: after any provider's monthly reset in any time zone. */
export function exhaustionBlockUntil(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 2, 0, 0, 0, 0);
}

export function isMeteredProvider(value: string): value is MeteredProviderName {
  return (METERED_PROVIDERS as readonly string[]).includes(value);
}
