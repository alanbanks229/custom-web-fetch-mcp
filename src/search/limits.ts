import { RateLimiter } from '../utils/rate-limiter.js';
import type { SearchMode } from './budget.js';

/**
 * Process-wide limits and deadlines (docs/web-search/02-architecture.md#limits-and-deadlines).
 * These are internal constants, not operator settings. Semaphores are in-house: FIFO, bounded
 * queue, wait timeout, abort removes the waiter, idempotent release, no timer left behind.
 */

// ── Time ──────────────────────────────────────────────────────────────────────────────────────

export interface ModeProfile {
  readonly deadlineMs: number;
  readonly pages: number;
  readonly replacements: number;
  readonly pageTimeoutMs: number;
  readonly alternates: number;
  readonly shortlist: number;
  readonly pool: number;
  readonly defaultBudget: number;
}

export const MODE_PROFILE = {
  discovery: { deadlineMs: 8_000,  pages: 0, replacements: 0, pageTimeoutMs: 0,     alternates: 2, shortlist: 0,  pool: 0,  defaultBudget: 1_500 },
  balanced:  { deadlineMs: 15_000, pages: 5, replacements: 3, pageTimeoutMs: 6_000, alternates: 2, shortlist: 32, pool: 16, defaultBudget: 2_500 },
  deep:      { deadlineMs: 20_000, pages: 8, replacements: 4, pageTimeoutMs: 8_000, alternates: 3, shortlist: 48, pool: 24, defaultBudget: 6_000 }
} as const satisfies Readonly<Record<SearchMode, ModeProfile>>;

export type ModeProfiles = Readonly<Record<SearchMode, ModeProfile>>;
/** Test-only: per-mode overrides merged over MODE_PROFILE (e.g. 300 ms deadlines). */
export type ModeProfileOverride = Partial<Record<SearchMode, Partial<ModeProfile>>>;

export function resolveModeProfiles(override?: ModeProfileOverride): ModeProfiles {
  return {
    discovery: { ...MODE_PROFILE.discovery, ...override?.discovery },
    balanced: { ...MODE_PROFILE.balanced, ...override?.balanced },
    deep: { ...MODE_PROFILE.deep, ...override?.deep }
  };
}

export const SEARCH_SLOT_WAIT_MS = 3_000;
export const READINESS_PROBE_TIMEOUT_MS = 1_500;
export const PROVIDER_REQUEST_TIMEOUT_MS = 6_000;
export const PROVIDER_MAX_RETRIES = 1;
export const PROVIDER_RETRY_BASE_MS = 250;
export const PROVIDER_RETRY_AFTER_CAP_MS = 2_000;
export const RANKING_RESERVE_MS = 2_500;
export const SOFT_STOP_MIN_PAGES = 3;
export const SOFT_STOP_ELAPSED_FRACTION = 0.6;
export const RERANK_STAGE_TIMEOUT_MS = 1_500;

// ── Concurrency (process-wide) ────────────────────────────────────────────────────────────────

export const SEARCHES_RUNNING = 2;
export const SEARCHES_QUEUED = 4;
export const PROVIDER_REQUESTS_IN_FLIGHT = 2;
export const PAGE_FETCHES_PER_SEARCH = 4;
export const PAGE_FETCHES_PER_HOST = 2;
export const RERANK_JOBS_RUNNING = 1;
export const RERANK_JOBS_QUEUED = 2;
export const PROCESS_RATE_MAX = 30;
export const PROCESS_RATE_WINDOW_MS = 60_000;
export const PROCESS_RATE_KEY = 'process';

// ── Size ──────────────────────────────────────────────────────────────────────────────────────

const MIB = 1024 * 1024;
export const QUERY_MAX_CHARS = 400;
export const PROVIDER_RESPONSE_MAX_BYTES = 2 * MIB;
export const PROVIDER_RESULTS_PER_RESPONSE = 60;
export const CANDIDATE_POOL_MAX = 40;
export const FETCH_ATTEMPTS_HARD_CAP = 12;
export const PAGE_BODY_MAX_BYTES = 3 * MIB;
export const SEARCH_PAGE_BYTES_MAX = 16 * MIB;
export const PROVIDER_TITLE_CHARS = 300;
export const PROVIDER_SNIPPET_CHARS = 500;
export const DOCUMENT_MARKDOWN_MAX_CHARS = 600_000;
export const PASSAGES_PER_DOCUMENT = 800;
export const PASSAGES_PER_SEARCH = 3_000;
export const THIN_PAGE_CHARS = 400;

// ── Semaphores ────────────────────────────────────────────────────────────────────────────────

export type Release = () => void;

/** No slot: the queue is full, or the wait timed out. */
export class LimitBusyError extends Error {
  constructor(readonly reason: 'queue_full' | 'wait_timeout') {
    super(reason === 'queue_full' ? 'The wait queue is full.' : 'Timed out waiting for a slot.');
    this.name = 'LimitBusyError';
  }
}

export interface AcquireOptions {
  readonly signal?: AbortSignal;
  /** Maximum wait in the queue; omitted or non-finite means no limit. */
  readonly timeoutMs?: number;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

interface Waiter {
  grant(): void;
}

export class Semaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(
    readonly max: number,
    readonly maxQueue = Number.POSITIVE_INFINITY
  ) {}

  get inUse(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }

  acquire(options: AcquireOptions = {}): Promise<Release> {
    const { signal, timeoutMs } = options;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.active < this.max && this.waiters.length === 0) {
      this.active += 1;
      return Promise.resolve(this.releaser());
    }
    if (this.waiters.length >= this.maxQueue) return Promise.reject(new LimitBusyError('queue_full'));
    if (timeoutMs !== undefined && timeoutMs <= 0) return Promise.reject(new LimitBusyError('wait_timeout'));

    return new Promise<Release>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const settle = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      const onAbort = () => {
        settle();
        reject(abortReason(signal as AbortSignal));
      };
      const waiter: Waiter = {
        grant: () => {
          settle();
          resolve(this.releaser());
        }
      };
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          settle();
          reject(new LimitBusyError('wait_timeout'));
        }, timeoutMs);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private releaser(): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      while (this.active < this.max && this.waiters.length > 0) {
        this.active += 1;
        (this.waiters[0] as Waiter).grant(); // grant removes it from the queue
      }
    };
  }
}

/** One semaphore per key (per host); keys with nothing running or queued are dropped. */
export class KeyedSemaphore {
  private readonly semaphores = new Map<string, Semaphore>();

  constructor(readonly maxPerKey: number) {}

  /** Number of keys currently tracked. */
  get size(): number {
    return this.semaphores.size;
  }

  inUse(key: string): number {
    return this.semaphores.get(key)?.inUse ?? 0;
  }

  queued(key: string): number {
    return this.semaphores.get(key)?.queued ?? 0;
  }

  async acquire(key: string, options: AcquireOptions = {}): Promise<Release> {
    let semaphore = this.semaphores.get(key);
    if (!semaphore) {
      semaphore = new Semaphore(this.maxPerKey);
      this.semaphores.set(key, semaphore);
    }

    const owned = semaphore;
    try {
      const release = await owned.acquire(options);
      return () => {
        release();
        this.prune(key, owned);
      };
    } catch (error) {
      this.prune(key, owned);
      throw error;
    }
  }

  private prune(key: string, semaphore: Semaphore): void {
    if (semaphore.inUse === 0 && semaphore.queued === 0 && this.semaphores.get(key) === semaphore) {
      this.semaphores.delete(key);
    }
  }
}

// ── Deadlines ─────────────────────────────────────────────────────────────────────────────────

export interface Deadline {
  /** Aborts when the deadline passes or the parent aborts. */
  readonly signal: AbortSignal;
  /** Absolute time (per `now`) at which the deadline passes. */
  readonly at: number;
  /** The full length of the deadline in milliseconds. */
  readonly durationMs: number;
  remaining(): number;
  elapsedFraction(): number;
  expired(): boolean;
  /** Clears the timer and the parent listener. Idempotent; call in `finally`. */
  dispose(): void;
}

export function createDeadline(ms: number, parentSignal?: AbortSignal, now: () => number = Date.now): Deadline {
  const start = now();
  const at = start + ms;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;

  const dispose = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    parentSignal?.removeEventListener('abort', onParent);
  };
  const onParent = () => {
    dispose();
    controller.abort(parentSignal?.reason);
  };

  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    parentSignal?.addEventListener('abort', onParent, { once: true });
    timer = setTimeout(() => {
      dispose();
      controller.abort(new DOMException('The search deadline passed.', 'TimeoutError'));
    }, Math.max(0, ms));
  }

  const remaining = () => Math.max(0, at - now());
  return {
    signal: controller.signal,
    at,
    durationMs: ms,
    remaining,
    elapsedFraction: () => (ms <= 0 ? 1 : Math.min(1, Math.max(0, (now() - start) / ms))),
    expired: () => remaining() === 0,
    dispose
  };
}

// ── SearXNG outbound pacing and query cache ───────────────────────────────────────────────────
//
// Every SearXNG /search request fans out to every enabled engine at once, so the pacing of our
// requests to SearXNG is the pacing each upstream engine sees. The values follow the strictest
// documented limit among the default-enabled engines (docs/web-search/03-searxng-deployment.md,
// "Engine terms and rate limits"); unmetered engines are not assumed to be unlimited.
// Per-engine quotas and spacing, persistent across restarts and shared with eval:snapshot, are in
// engine-limits.ts and engine-usage.ts; this in-memory pacer stays as a process-wide floor.

/** Minimum spacing between SearXNG /search requests, process-wide. */
export const SEARXNG_MIN_INTERVAL_MS = 1_000;
/** At most this many SearXNG /search requests per window, process-wide (then refused locally). */
export const SEARXNG_WINDOW_MAX = 300;
export const SEARXNG_WINDOW_MS = 60 * 60 * 1000;
/** Identical-query cache: in memory only, never written to disk. */
export const SEARXNG_CACHE_TTL_MS = 10 * 60 * 1000;
export const SEARXNG_CACHE_MAX_ENTRIES = 256;
/** Identical-query cache TTL for `freshness` searches and category news (05 — Freshness). */
export const SEARXNG_FRESH_CACHE_TTL_MS = 60_000;

export class PacingRefusedError extends Error {
  constructor(
    readonly reason: 'window_full' | 'deadline',
    readonly retryAfterMs: number
  ) {
    super(reason === 'window_full' ? 'Local SearXNG request cap reached' : 'Pacing wait would pass the deadline');
    this.name = 'PacingRefusedError';
  }
}

export interface PacerOptions {
  readonly minIntervalMs: number;
  readonly windowMax: number;
  readonly windowMs: number;
  readonly now?: () => number;
}

/**
 * FIFO spacing gate: each `acquire` reserves the next free slot at least `minIntervalMs` after the
 * previous one and waits for it. A slot that would start after `deadline` is not reserved
 * (`PacingRefusedError('deadline')`), and when `windowMax` slots were already granted in the last
 * `windowMs` it refuses at once (`'window_full'`) rather than queueing for minutes. An abort while
 * waiting rejects with the signal's reason; the reserved slot is simply left unused (spacing only
 * ever errs on the slow side). Timers and listeners are always cleaned up.
 */
export class Pacer {
  private nextSlot = 0;
  private readonly granted: number[] = [];
  private readonly now: () => number;

  constructor(private readonly options: PacerOptions) {
    this.now = options.now ?? Date.now;
  }

  async acquire(signal: AbortSignal, deadline: number): Promise<void> {
    if (signal.aborted) throw signal.reason;
    const now = this.now();
    while (this.granted.length > 0 && this.granted[0]! <= now - this.options.windowMs) this.granted.shift();
    if (this.options.windowMax > 0 && this.granted.length >= this.options.windowMax) {
      throw new PacingRefusedError('window_full', this.granted[0]! + this.options.windowMs - now);
    }

    const slot = Math.max(now, this.nextSlot);
    if (slot >= deadline) {
      throw new PacingRefusedError('deadline', slot - now);
    }

    this.nextSlot = slot + this.options.minIntervalMs;
    this.granted.push(slot);
    const waitMs = slot - now;
    if (waitMs <= 0) return;

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, waitMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** The one process-wide SearXNG pacer used by the production search service. */
export const SEARXNG_PACER = new Pacer({
  minIntervalMs: SEARXNG_MIN_INTERVAL_MS,
  windowMax: SEARXNG_WINDOW_MAX,
  windowMs: SEARXNG_WINDOW_MS
});

/** Small TTL + LRU map, in memory only. */
export class TtlCache<V> {
  private readonly entries = new Map<string, { at: number; value: V; ttlMs: number }>();
  private readonly now: () => number;

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    now?: () => number
  ) {
    this.now = now ?? Date.now;
  }

  get(key: string): { value: V; ageMs: number } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const ageMs = this.now() - entry.at;
    if (ageMs >= entry.ttlMs || ageMs < 0) {
      this.entries.delete(key);
      return undefined;
    }

    this.entries.delete(key); // refresh LRU position
    this.entries.set(key, entry);
    return { value: entry.value, ageMs };
  }

  /** `ttlMs` may only shorten the cache's TTL for this entry. */
  set(key: string, value: V, ttlMs?: number): void {
    this.entries.delete(key);
    this.entries.set(key, { at: this.now(), value, ttlMs: ttlMs === undefined ? this.ttlMs : Math.min(ttlMs, this.ttlMs) });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

// ── The bundle ────────────────────────────────────────────────────────────────────────────────

export interface SearchLimits {
  /** Running searches (2) with a bounded queue (4). */
  readonly searches: Semaphore;
  /** Provider requests in flight, all searches and routes (2). */
  readonly provider: Semaphore;
  /** Page fetches per host, all searches (2). */
  readonly fetchPerHost: KeyedSemaphore;
  /** `WEB_SEARCH_RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_MS`, keyed by client address. */
  readonly clientRate: RateLimiter;
  /** 30 per minute, one fixed key: holds even if per-client limits are evaded. */
  readonly processRate: RateLimiter;
}

export function createSearchLimits(options: { rateLimitWindowMs: number; rateLimitMax: number }): SearchLimits {
  return {
    searches: new Semaphore(SEARCHES_RUNNING, SEARCHES_QUEUED),
    provider: new Semaphore(PROVIDER_REQUESTS_IN_FLIGHT),
    fetchPerHost: new KeyedSemaphore(PAGE_FETCHES_PER_HOST),
    clientRate: new RateLimiter(options.rateLimitWindowMs, options.rateLimitMax),
    processRate: new RateLimiter(PROCESS_RATE_WINDOW_MS, PROCESS_RATE_MAX)
  };
}
