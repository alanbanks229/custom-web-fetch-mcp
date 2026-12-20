/**
 * Bounded in-memory caches for search (M6-T2; docs/web-search/05-retrieval-and-ranking.md#caching).
 *
 * - LRU by access, expiry checked on read, no timers, nothing written to disk.
 * - Bounded by entry count and, optionally, by a total weight.
 * - `getOrLoad` coalesces concurrent loads of one key. The shared load is not tied to any one
 *   caller's signal: a waiter whose signal aborts stops waiting at once and the load carries on for
 *   the others; when every waiter has stopped waiting (and none waits without a signal), the load's
 *   own signal aborts, so no background work outlives the searches that wanted it. A rejected load
 *   is never cached, and `ttlFor` returning `undefined` means "do not cache".
 *
 * What may be stored is decided by the callers: metered provider responses are never cached
 * (amendment 2026-12-16), keys of query-derived entries are hashes, and document entries hold
 * only pages this server fetched itself.
 */

export interface CacheStats {
  readonly entries: number;
  readonly weight: number;
  readonly hits: number;
  readonly misses: number;
  readonly coalesced: number;
}

export interface TtlCacheHandle<V> {
  /** The value when present and not expired (and, with `maxAgeMs`, no older than that). */
  get(key: string, maxAgeMs?: number): V | undefined;
  /** Like `get`, plus the entry's age. */
  peek(key: string, maxAgeMs?: number): { value: V; ageMs: number } | undefined;
  set(key: string, value: V, ttlMs: number): void;
  delete(key: string): void;
  getOrLoad(
    key: string,
    ttlFor: (value: V) => number | undefined,
    load: (signal: AbortSignal) => Promise<V>,
    waiterSignal?: AbortSignal,
    maxAgeMs?: number
  ): Promise<V>;
  stats(): CacheStats;
}

export interface TtlCacheOptions<V> {
  readonly maxEntries: number;
  readonly maxWeight?: number;
  readonly weigh?: (value: V) => number;
  readonly now?: () => number;
}

interface Entry<V> {
  readonly value: V;
  readonly at: number;
  readonly expiresAt: number;
  readonly weight: number;
}

export function createTtlCache<V>(options: TtlCacheOptions<V>): TtlCacheHandle<V> {
  const now = options.now ?? Date.now;
  const maxEntries = Math.max(1, Math.floor(options.maxEntries));
  const maxWeight = options.maxWeight ?? Number.POSITIVE_INFINITY;
  const weigh = options.weigh ?? (() => 0);
  const entries = new Map<string, Entry<V>>();
  interface Inflight {
    readonly promise: Promise<V>;
    readonly controller: AbortController;
    /** Waiters with a signal still waiting; `pinned` once any waiter has no signal. */
    waiting: number;
    pinned: boolean;
  }
  const inflight = new Map<string, Inflight>();
  let weight = 0;
  let hits = 0;
  let misses = 0;
  let coalesced = 0;

  const remove = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    weight -= entry.weight;
  };

  const lookup = (key: string, maxAgeMs?: number): { value: V; ageMs: number } | undefined => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    const at = now();
    const ageMs = at - entry.at;
    if (at >= entry.expiresAt || ageMs < 0) {
      remove(key);
      return undefined;
    }
    if (maxAgeMs !== undefined && ageMs > maxAgeMs) return undefined; // too old for this caller; kept for others
    entries.delete(key); // refresh LRU position
    entries.set(key, entry);
    return { value: entry.value, ageMs };
  };

  const set = (key: string, value: V, ttlMs: number) => {
    remove(key);
    if (!(ttlMs > 0)) return;
    const entryWeight = Math.max(0, weigh(value));
    if (entryWeight > maxWeight) return; // never evict everything for one oversized value
    const at = now();
    entries.set(key, { value, at, expiresAt: at + ttlMs, weight: entryWeight });
    weight += entryWeight;
    while (entries.size > maxEntries || weight > maxWeight) {
      const oldest = entries.keys().next().value as string;
      remove(oldest);
    }
  };

  const waitFor = (entry: Inflight, signal?: AbortSignal): Promise<V> => {
    const shared = entry.promise;
    if (!signal) {
      entry.pinned = true;
      return shared;
    }
    if (signal.aborted) {
      release(entry);
      return Promise.reject(abortReason(signal));
    }
    entry.waiting += 1;
    return new Promise<V>((resolve, reject) => {
      const onAbort = () => {
        entry.waiting -= 1;
        release(entry);
        reject(abortReason(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      shared.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        }
      );
    });
  };

  /** Nobody waits any more: stop the shared load. */
  const release = (entry: Inflight) => {
    if (!entry.pinned && entry.waiting <= 0) entry.controller.abort(new DOMException('No caller is waiting for this load.', 'AbortError'));
  };

  return {
    get(key, maxAgeMs) {
      const hit = lookup(key, maxAgeMs);
      if (hit) hits += 1;
      else misses += 1;
      return hit?.value;
    },
    peek(key, maxAgeMs) {
      const hit = lookup(key, maxAgeMs);
      if (hit) hits += 1;
      else misses += 1;
      return hit;
    },
    set,
    delete: remove,
    getOrLoad(key, ttlFor, load, waiterSignal, maxAgeMs) {
      const hit = lookup(key, maxAgeMs);
      if (hit) {
        hits += 1;
        return Promise.resolve(hit.value);
      }

      const running = inflight.get(key);
      if (running && !running.controller.signal.aborted) {
        coalesced += 1;
        return waitFor(running, waiterSignal);
      }

      misses += 1;
      const controller = new AbortController();
      const shared = (async () => {
        try {
          const value = await load(controller.signal);
          const ttl = ttlFor(value);
          if (ttl !== undefined) set(key, value, ttl);
          return value;
        } finally {
          if (inflight.get(key)?.controller === controller) inflight.delete(key);
        }
      })();
      const entry: Inflight = { promise: shared, controller, waiting: 0, pinned: false };
      inflight.set(key, entry);
      // A shared load nobody waits for any more must not surface as an unhandled rejection.
      shared.catch(() => undefined);
      return waitFor(entry, waiterSignal);
    },
    stats() {
      return { entries: entries.size, weight, hits, misses, coalesced };
    }
  };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

// ── The search caches (05 — Caching) ────────────────────────────────────────────────────────────

/** Retrieved documents: dedupe key of the requested URL. */
export const DOCUMENT_CACHE_TTL_MS = 600_000;
export const DOCUMENT_CACHE_MAX_ENTRIES = 64;
export const DOCUMENT_CACHE_MAX_CHARS = 12_000_000;
/** Freshness searches and category news do not reuse documents older than this. */
export const FRESH_DOCUMENT_MAX_AGE_MS = 60_000;
/** Negative URL cache. */
export const NEGATIVE_CACHE_TTL_MS = 120_000;
export const NEGATIVE_CACHE_MAX_ENTRIES = 500;
/** Host fetchability memory. */
export const HOST_MEMORY_WINDOW_MS = 30 * 60 * 1000;
export const HOST_MEMORY_MAX_HOSTS = 500;
export const HOST_MEMORY_MIN_FAILURES = 2;
export const HOST_MEMORY_FACTOR = 0.3;

/**
 * Page failures worth remembering for 120 s. A timeout is not: it usually reflects this search's own
 * deadline. `not_attempted` never reached the site.
 */
export function negativeCacheable(failure: string): boolean {
  return failure !== 'timeout' && failure !== 'not_attempted' && failure !== 'network';
}

/** Failures that count against a host's fetchability (refusals and thin pages). */
export function hostMemoryFailure(failure: string): boolean {
  return failure === 'http_401' || failure === 'http_403' || failure === 'http_429' || failure === 'thin_content';
}

export interface HostMemoryStore {
  record(host: string): void;
  factor(host: string): number;
  stats(): { hosts: number; penalised: number };
}

/** ×0.3 for a host with at least 2 refusals or thin pages in the last 30 minutes, else 1. */
export function createHostMemory(now: () => number = Date.now): HostMemoryStore {
  const failures = new Map<string, number[]>();
  const recent = (host: string): number[] => {
    const list = failures.get(host);
    if (!list) return [];
    const cutoff = now() - HOST_MEMORY_WINDOW_MS;
    const kept = list.filter((at) => at > cutoff && at <= now());
    if (kept.length === 0) failures.delete(host);
    else failures.set(host, kept);
    return kept;
  };

  return {
    record(host) {
      const list = recent(host);
      failures.delete(host); // LRU position
      failures.set(host, [...list, now()].slice(-8));
      while (failures.size > HOST_MEMORY_MAX_HOSTS) {
        failures.delete(failures.keys().next().value as string);
      }
    },
    factor(host) {
      return recent(host).length >= HOST_MEMORY_MIN_FAILURES ? HOST_MEMORY_FACTOR : 1;
    },
    stats() {
      let penalised = 0;
      for (const host of [...failures.keys()]) if (recent(host).length >= HOST_MEMORY_MIN_FAILURES) penalised += 1;
      return { hosts: failures.size, penalised };
    }
  };
}
