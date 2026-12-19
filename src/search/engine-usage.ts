import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ALL_REQUESTS_KEY, engineLimit, type EngineLimit } from './engine-limits.js';
import { defaultLedgerPaths } from './ledger.js';

/**
 * Persistent per-engine usage for the requests SearXNG makes on our behalf (spacing and quotas).
 *
 * - Its own SQLite file next to the usage ledger (never the ledger file). Shared by the MCP server,
 *   eval:snapshot and the CLI; every reservation runs inside BEGIN IMMEDIATE.
 * - A reservation picks the engines that are within quota, books a send slot that respects every
 *   included engine's spacing, and records the charge before the HTTP attempt. Charges are never
 *   refunded (a failed or aborted attempt still counts).
 * - Fail closed: if the store cannot be opened, every reservation throws; if a read or write fails,
 *   that reservation throws. Either way the SearXNG request is refused.
 * - Stores engine names, timestamps and counts only. Never query text.
 */

export const ENGINE_USAGE_FILE = 'searxng-engine-usage.sqlite';
export const ENGINE_USAGE_SCHEMA_VERSION = '1';
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const BUSY_TIMEOUT_MS = 5_000;

export class EngineUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineUsageError';
  }
}

export type SkipReason = 'quota' | 'spacing';

export interface SkippedEngine {
  readonly engine: string;
  readonly reason: SkipReason;
  /** When this engine could be included again (per the store clock). */
  readonly availableAt: number;
}

export interface ReserveInput {
  /** Engines SearXNG would run for this request. */
  readonly engines: readonly string[];
  /** Absolute time (store clock) by which the request must be sent and answered. */
  readonly deadline: number;
  /** An engine whose slot leaves less than this before the deadline is dropped. */
  readonly minRequestMs: number;
}

export type Reservation =
  | { readonly ok: true; readonly slot: number; readonly included: readonly string[]; readonly skipped: readonly SkippedEngine[] }
  | { readonly ok: false; readonly reason: SkipReason; readonly retryAfterMs: number; readonly skipped: readonly SkippedEngine[] };

export interface EngineUsageRow {
  readonly engine: string;
  readonly minute: number;
  readonly hour: number;
  readonly day: number;
  readonly month: number;
  readonly lastAt?: number;
  readonly limit: EngineLimit;
}

export type EngineUsageHealth = { readonly ok: true } | { readonly ok: false; readonly detail: string };

export interface EngineUsageStore {
  /** Database file, or ':memory:'. */
  readonly location: string;
  readonly now: () => number;
  health(): EngineUsageHealth;
  /** Chooses engines and records the charge for one HTTP attempt. Throws EngineUsageError when unusable. */
  reserve(input: ReserveInput): Reservation;
  /** Records searches made outside the server (e.g. scripts/search.sh engines), at the current time. */
  record(engine: string, searches: number): void;
  /** Records searches made earlier this UTC month, before the store existed (month window only). */
  seed(engine: string, searches: number): void;
  usage(): EngineUsageRow[];
  close(): void;
}

export interface EngineUsageOptions {
  /** Explicit file (tests and tools). Omitted: the fixed production path, refused under the test runner. */
  readonly dbPath?: string;
  /** In-memory store: enforces limits for this process only, persists nothing. */
  readonly memory?: boolean;
  readonly now?: () => number;
  /** Test seam: limits by engine name. */
  readonly limits?: (engine: string) => EngineLimit;
}

/** The fixed production path: the usage ledger's directory, a separate file. */
export function defaultEngineUsagePath(): string {
  return path.join(defaultLedgerPaths().dir, ENGINE_USAGE_FILE);
}

export function resolveEngineUsagePath(dbPath?: string): string {
  if (dbPath) return path.resolve(dbPath);
  if (process.env.NODE_TEST_CONTEXT) {
    throw new Error('The production engine usage store may not be opened from the test runner; pass a temporary path.');
  }

  return defaultEngineUsagePath();
}

/**
 * The store used when the caller does not pass one. Production: the fixed file. Under the test runner
 * the fixed path is refused, so this returns a private in-memory store (limits still enforced).
 */
export function defaultEngineUsageStore(options: { now?: () => number } = {}): EngineUsageStore {
  return process.env.NODE_TEST_CONTEXT ? openEngineUsageStore({ memory: true, ...options }) : openEngineUsageStore(options);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS charges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engine TEXT NOT NULL,
  at INTEGER NOT NULL,
  count INTEGER NOT NULL CHECK (count > 0),
  kind TEXT NOT NULL CHECK (kind IN ('request', 'external', 'seed'))
);
CREATE INDEX IF NOT EXISTS charges_engine_at ON charges (engine, at);
CREATE INDEX IF NOT EXISTS charges_at ON charges (at);
`;

/**
 * Opens (creating if needed) the store. The fixed-path refusal under the test runner throws; any other
 * problem returns a store whose health() is not ok and whose reserve() throws (fail closed).
 */
export function openEngineUsageStore(options: EngineUsageOptions = {}): EngineUsageStore {
  const location = options.memory ? ':memory:' : resolveEngineUsagePath(options.dbPath);
  const now = options.now ?? Date.now;
  const limits = options.limits ?? engineLimit;
  const unusable = (detail: string) => new UnusableStore(location, now, detail);

  if (!options.memory) {
    try {
      const dir = path.dirname(location);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
      }

      if (!existsSync(location)) {
        // Owner-only before SQLite opens it. EEXIST: another process created it first; the
        // permission check below still applies.
        try {
          closeSync(openSync(location, 'wx', 0o600));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
    } catch {
      return unusable('the engine usage store could not be created');
    }

    const problem = permissionProblem(location);
    if (problem) return unusable(problem);
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(location);
  } catch {
    return unusable('the engine usage store could not be opened');
  }

  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (!options.memory) db.exec('PRAGMA journal_mode = WAL');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(SCHEMA);
      db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('schema_version', ENGINE_USAGE_SCHEMA_VERSION);
      // Proves the file is writable.
      db.exec("UPDATE meta SET value = value WHERE key = 'schema_version'");
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
    if (version?.value !== ENGINE_USAGE_SCHEMA_VERSION) {
      db.close();
      return unusable('unknown engine usage store schema version');
    }
  } catch {
    try {
      db.close();
    } catch {
      // ignore
    }
    return unusable('the engine usage store is damaged or not writable');
  }

  return new SqliteEngineUsageStore(db, location, now, limits);
}

function permissionProblem(file: string): string | undefined {
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    for (const [target, label] of [
      [path.dirname(file), 'directory'],
      [file, 'file']
    ] as const) {
      const stat = statSync(target);
      if (uid !== undefined && stat.uid !== uid) return `the engine usage ${label} is not owned by this user`;
      if ((stat.mode & 0o077) !== 0) return `the engine usage ${label} is accessible by other users (expected owner-only permissions)`;
    }
  } catch {
    return 'the engine usage store could not be inspected';
  }

  return undefined;
}

export function utcDayStart(at: number): number {
  return Math.floor(at / DAY_MS) * DAY_MS;
}

export function utcMonthStart(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function utcNextMonthStart(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

class UnusableStore implements EngineUsageStore {
  constructor(
    readonly location: string,
    readonly now: () => number,
    private readonly detail: string
  ) {}

  health(): EngineUsageHealth {
    return { ok: false, detail: this.detail };
  }

  private refuse(): never {
    throw new EngineUsageError(`Engine usage store is not usable (${this.detail}).`);
  }

  reserve(): Reservation {
    return this.refuse();
  }
  record(): void {
    this.refuse();
  }
  seed(): void {
    this.refuse();
  }
  usage(): EngineUsageRow[] {
    return this.refuse();
  }
  close(): void {}
}

// Seeds count toward the month only; requests and external records count everywhere.
const NOT_SEED = "kind != 'seed'";
const SPACED = "kind IN ('request', 'external')";

class SqliteEngineUsageStore implements EngineUsageStore {
  private unusableDetail: string | undefined;

  constructor(
    private readonly db: DatabaseSync,
    readonly location: string,
    readonly now: () => number,
    private readonly limits: (engine: string) => EngineLimit
  ) {}

  health(): EngineUsageHealth {
    return this.unusableDetail ? { ok: false, detail: this.unusableDetail } : { ok: true };
  }

  /**
   * A failed read or write refuses that operation (fail closed) and is reported by health() until an
   * operation succeeds again (e.g. after a busy timeout from another process).
   */
  private guarded<T>(operation: () => T): T {
    try {
      const result = operation();
      this.unusableDetail = undefined;
      return result;
    } catch (error) {
      if (error instanceof EngineUsageError) throw error;
      this.unusableDetail = 'the last engine usage store read or write failed';
      throw new EngineUsageError(`Engine usage store failed: ${error instanceof Error ? error.name : 'error'}`);
    }
  }

  private transaction<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = body();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }
  }

  private sum(engine: string, since: number, where = NOT_SEED): number {
    const row = this.db
      .prepare(`SELECT COALESCE(SUM(count), 0) AS total FROM charges WHERE engine = ? AND at >= ? AND ${where}`)
      .get(engine, since) as { total: number };
    return Number(row.total);
  }

  private lastAt(engine: string): number | undefined {
    const row = this.db.prepare(`SELECT MAX(at) AS last FROM charges WHERE engine = ? AND ${SPACED}`).get(engine) as { last: number | null };
    return row.last === null ? undefined : Number(row.last);
  }

  /** When `charge` more would fit a rolling window again (undefined: fits now). */
  private rollingAvailableAt(engine: string, windowMs: number, max: number, charge: number, at: number): number | undefined {
    const rows = this.db
      .prepare(`SELECT at, count FROM charges WHERE engine = ? AND at > ? AND ${NOT_SEED} ORDER BY at ASC`)
      .all(engine, at - windowMs) as Array<{ at: number; count: number }>;
    let used = 0;
    for (const row of rows) used += Number(row.count);
    let excess = used + charge - max;
    if (excess <= 0) return undefined;
    for (const row of rows) {
      excess -= Number(row.count);
      if (excess <= 0) return Number(row.at) + windowMs;
    }
    return at + windowMs; // the charge alone exceeds the window maximum
  }

  /** When this engine's quotas allow `charge` more (undefined: allowed now). */
  private quotaAvailableAt(engine: string, limit: EngineLimit, charge: number, at: number): number | undefined {
    const blocked: number[] = [];
    if (limit.perMinute !== undefined) {
      const until = this.rollingAvailableAt(engine, MINUTE_MS, limit.perMinute, charge, at);
      if (until !== undefined) blocked.push(until);
    }
    if (limit.perHour !== undefined) {
      const until = this.rollingAvailableAt(engine, HOUR_MS, limit.perHour, charge, at);
      if (until !== undefined) blocked.push(until);
    }
    if (limit.perDay !== undefined && this.sum(engine, utcDayStart(at)) + charge > limit.perDay) {
      blocked.push(utcDayStart(at) + DAY_MS);
    }
    if (limit.perMonth !== undefined && this.sum(engine, utcMonthStart(at), '1 = 1') + charge > limit.perMonth) {
      blocked.push(utcNextMonthStart(at));
    }
    return blocked.length > 0 ? Math.max(...blocked) : undefined;
  }

  private prune(at: number): void {
    // Keeps the current UTC month and at least the last 24 hours.
    this.db.prepare('DELETE FROM charges WHERE at < ?').run(Math.min(utcMonthStart(at), at - DAY_MS));
  }

  private insert(engine: string, at: number, count: number, kind: 'request' | 'external' | 'seed'): void {
    this.db.prepare('INSERT INTO charges (engine, at, count, kind) VALUES (?, ?, ?, ?)').run(engine, at, count, kind);
  }

  reserve(input: ReserveInput): Reservation {
    return this.guarded(() =>
      this.transaction((): Reservation => {
        const at = this.now();
        this.prune(at);

        // Every request, whatever it names: global spacing and hourly cap.
        const globalLimit = this.limits(ALL_REQUESTS_KEY);
        const globalBlocked = this.quotaAvailableAt(ALL_REQUESTS_KEY, globalLimit, 1, at);
        if (globalBlocked !== undefined) {
          return { ok: false, reason: 'quota', retryAfterMs: Math.max(1, globalBlocked - at), skipped: [] };
        }
        const globalLast = this.lastAt(ALL_REQUESTS_KEY);
        const globalSlot = Math.max(at, globalLast === undefined ? at : globalLast + globalLimit.minIntervalMs);

        const included: { engine: string; slot: number; charge: number }[] = [];
        const skipped: SkippedEngine[] = [];
        for (const engine of new Set(input.engines)) {
          const limit = this.limits(engine);
          const charge = limit.upstreamPerSearch;
          const blockedUntil = this.quotaAvailableAt(engine, limit, charge, at);
          if (blockedUntil !== undefined) {
            skipped.push({ engine, reason: 'quota', availableAt: blockedUntil });
            continue;
          }

          const last = this.lastAt(engine);
          const slot = Math.max(globalSlot, last === undefined ? at : last + limit.minIntervalMs);
          if (slot + input.minRequestMs > input.deadline) {
            skipped.push({ engine, reason: 'spacing', availableAt: slot });
            continue;
          }

          included.push({ engine, slot, charge });
        }

        if (included.length === 0) {
          const soonest = skipped.length > 0 ? Math.min(...skipped.map((s) => s.availableAt)) : globalSlot;
          return {
            ok: false,
            reason: skipped.length > 0 && skipped.every((s) => s.reason === 'quota') ? 'quota' : 'spacing',
            retryAfterMs: Math.max(1, soonest - at),
            skipped
          };
        }

        const slot = Math.max(...included.map((entry) => entry.slot));
        this.insert(ALL_REQUESTS_KEY, slot, 1, 'request');
        for (const entry of included) this.insert(entry.engine, slot, entry.charge, 'request');
        return { ok: true, slot, included: included.map((entry) => entry.engine), skipped };
      })
    );
  }

  record(engine: string, searches: number): void {
    this.add(engine, searches, 'external');
  }

  seed(engine: string, searches: number): void {
    this.add(engine, searches, 'seed');
  }

  private add(engine: string, searches: number, kind: 'external' | 'seed'): void {
    if (!Number.isInteger(searches) || searches <= 0) throw new EngineUsageError('The count must be a positive integer.');
    if (!engine || engine.length > 60) throw new EngineUsageError('The engine name must be 1-60 characters.');
    this.guarded(() =>
      this.transaction(() => {
        const at = this.now();
        const count = searches * this.limits(engine).upstreamPerSearch;
        this.insert(engine, kind === 'seed' ? utcMonthStart(at) : at, count, kind);
        if (kind === 'external') this.insert(ALL_REQUESTS_KEY, at, searches, 'external');
      })
    );
  }

  usage(): EngineUsageRow[] {
    return this.guarded(() => {
      const at = this.now();
      const engines = (this.db.prepare('SELECT DISTINCT engine FROM charges ORDER BY engine').all() as Array<{ engine: string }>).map(
        (row) => row.engine
      );
      return engines.map((engine) => {
        const lastAt = this.lastAt(engine);
        return {
          engine,
          minute: this.sum(engine, at - MINUTE_MS + 1),
          hour: this.sum(engine, at - HOUR_MS + 1),
          day: this.sum(engine, utcDayStart(at)),
          month: this.sum(engine, utcMonthStart(at), '1 = 1'),
          ...(lastAt !== undefined ? { lastAt } : {}),
          limit: this.limits(engine)
        };
      });
    });
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}
