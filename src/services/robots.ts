import net from 'node:net';

import { createGuardedFetch } from '../utils/guarded-fetch.js';
import {
  ROBOTS_MAX_BYTES,
  ROBOTS_MAX_RULES,
  ROBOTS_MAX_WILDCARD_RULES,
  isPathAllowed,
  parseRobotsTxt,
  productToken,
  rulesFor,
  withinEvaluationLimits,
  type RobotsRule
} from '../utils/robots.js';
import type { LookupFunction } from '../utils/validators.js';
import { WebFetchError, isWebFetchError } from './errors.js';
import { assertSafeUrl, discardBody, isRedirect, toRedirectUrl, withinBound, type SafetyCheckBound } from './fetcher.js';

/**
 * robots.txt enforcement for page fetches (RFC 9309 §2.3).
 *
 * robots.txt is fetched from `<scheme>://<host>[:port]/robots.txt` through the same guarded path as
 * any page: the pre-request address check, the connect-time guard, manual redirects (at most 5,
 * each re-checked), the server's own User-Agent. Outcomes:
 *
 * - 2xx: parsed (first 500 KiB); the rules for this server's product token decide. Cached 24 h.
 * - 4xx other than 429, or too many redirects ("unavailable"): everything allowed. Cached 24 h.
 * - 429, 5xx, network error, refused address or timeout ("unreachable"): everything disallowed.
 *   Cached for 5 minutes only.
 * - 2xx with more rules for this server than ROBOTS_MAX_RULES / ROBOTS_MAX_WILDCARD_RULES:
 *   everything disallowed (fails closed instead of evaluating it). Cached 24 h.
 *
 * Concurrent checks of one origin share a single fetch. Each caller waits no longer than its own
 * deadline and signal; when every caller has gone the shared fetch is aborted, so it never opens a
 * connection nobody is waiting for. An abandoned fetch is not cached.
 */

export const ROBOTS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const ROBOTS_UNREACHABLE_TTL_MS = 5 * 60 * 1000;
export const ROBOTS_CACHE_MAX_ORIGINS = 512;
/** Estimated heap bytes across the cache (see `verdictWeight`). */
export const ROBOTS_CACHE_MAX_WEIGHT = 16 * 1024 * 1024;
/** The robots.txt fetch's own limit. Callers' shorter deadlines still apply to their wait. */
export const ROBOTS_FETCH_TIMEOUT_MS = 10_000;
export const ROBOTS_MAX_REDIRECTS = 5;

export interface RobotsGate {
  /**
   * Resolves when robots.txt lets this server fetch `url`. Throws `ACCESS_DENIED` (details
   * `robots_txt`) when it does not, and `TIMEOUT`/`ABORTED` when the caller's bound runs out first.
   */
  assertAllowed(url: URL, bound: SafetyCheckBound): Promise<void>;
}

export interface RobotsPolicyOptions {
  readonly userAgent: string;
  /** Test seams, as for fetchUrl. Never derived from a request. */
  readonly allowPrivateHosts?: boolean;
  readonly fetchFn?: typeof fetch;
  readonly lookup?: LookupFunction;
  readonly now?: () => number;
  readonly fetchTimeoutMs?: number;
  readonly maxOrigins?: number;
  readonly maxCacheWeight?: number;
}

type Verdict =
  | { readonly kind: 'rules'; readonly rules: readonly RobotsRule[] }
  | { readonly kind: 'allow_all' }
  | { readonly kind: 'disallow_all'; readonly reason: string }
  | { readonly kind: 'too_many_rules'; readonly ruleCount: number };

interface CacheEntry {
  readonly verdict: Verdict;
  readonly expiresAt: number;
  readonly weight: number;
}

interface Flight {
  readonly controller: AbortController;
  promise: Promise<Verdict | typeof ABANDONED>;
  waiters: number;
  settled: boolean;
}

const ABANDONED = Symbol('abandoned');
const ABANDON_REASON = 'robots.txt fetch abandoned: no caller is waiting';
const TIMEOUT_REASON = 'robots.txt fetch timed out';
const MESSAGE_PATH_CHARS = 200;

export function createRobotsPolicy(options: RobotsPolicyOptions): RobotsGate {
  const token = productToken(options.userAgent);
  const now = options.now ?? Date.now;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? ROBOTS_FETCH_TIMEOUT_MS;
  const maxOrigins = options.maxOrigins ?? ROBOTS_CACHE_MAX_ORIGINS;
  const maxWeight = options.maxCacheWeight ?? ROBOTS_CACHE_MAX_WEIGHT;
  const fetchFn =
    options.fetchFn ?? createGuardedFetch({ allowPrivateHosts: options.allowPrivateHosts, lookup: options.lookup });
  const cache = new Map<string, CacheEntry>();
  let cacheWeight = 0;
  const inflight = new Map<string, Flight>();

  const forget = (origin: string) => {
    const entry = cache.get(origin);
    if (entry) {
      cache.delete(origin);
      cacheWeight -= entry.weight;
    }
  };

  const remember = (origin: string, verdict: Verdict) => {
    forget(origin);
    const weight = verdictWeight(verdict);
    if (weight > maxWeight) return;
    const ttl = verdict.kind === 'disallow_all' ? ROBOTS_UNREACHABLE_TTL_MS : ROBOTS_CACHE_TTL_MS;
    cache.set(origin, { verdict, expiresAt: now() + ttl, weight });
    cacheWeight += weight;
    // Least recently used first: Map keeps insertion order and hits are re-inserted.
    for (const oldest of cache.keys()) {
      if (cache.size <= maxOrigins && cacheWeight <= maxWeight) break;
      forget(oldest);
    }
  };

  const start = (origin: string): Flight => {
    const flight: Flight = { controller: new AbortController(), promise: Promise.resolve(ABANDONED), waiters: 0, settled: false };
    flight.promise = fetchVerdict(origin, flight.controller).then((verdict) => {
      flight.settled = true;
      if (inflight.get(origin) === flight) inflight.delete(origin);
      if (verdict !== ABANDONED) remember(origin, verdict);
      return verdict;
    });
    inflight.set(origin, flight);
    return flight;
  };

  const verdictFor = async (origin: string, bound: SafetyCheckBound): Promise<Verdict> => {
    const cached = cache.get(origin);
    if (cached && cached.expiresAt > now()) {
      cache.delete(origin);
      cache.set(origin, cached);
      return cached.verdict;
    }

    let flight: Flight | undefined;
    try {
      const verdict = await withinBound(() => {
        flight = inflight.get(origin) ?? start(origin);
        flight.waiters += 1;
        return flight.promise;
      }, bound);
      if (verdict === ABANDONED) {
        throw new WebFetchError('TIMEOUT', 'Request timed out while fetching URL');
      }

      return verdict;
    } finally {
      if (flight) {
        flight.waiters -= 1;
        if (flight.waiters === 0 && !flight.settled) {
          flight.controller.abort(ABANDON_REASON);
          if (inflight.get(origin) === flight) inflight.delete(origin);
        }
      }
    }
  };

  async function fetchVerdict(origin: string, controller: AbortController): Promise<Verdict | typeof ABANDONED> {
    const deadline = Date.now() + fetchTimeoutMs;
    const timer = setTimeout(() => controller.abort(TIMEOUT_REASON), fetchTimeoutMs);
    try {
      return await requestRobots(origin, controller.signal, deadline);
    } catch (error) {
      if (controller.signal.aborted) {
        return controller.signal.reason === ABANDON_REASON ? ABANDONED : unreachable('timed out');
      }

      if (isWebFetchError(error)) {
        switch (error.type) {
          case 'UNSAFE_URL':
            return unreachable('its address is not allowed');
          case 'TIMEOUT':
            return unreachable('timed out');
          case 'INVALID_URL':
            return unreachable('invalid redirect');
          default:
            return unreachable('network error');
        }
      }

      return unreachable('network error');
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestRobots(origin: string, signal: AbortSignal, deadline: number): Promise<Verdict> {
    let current = new URL('/robots.txt', origin);
    for (let redirects = 0; ; redirects += 1) {
      await assertSafeUrl(current, options.allowPrivateHosts, options.lookup, { signal, deadline });
      const response = await fetchFn(current, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { 'User-Agent': options.userAgent, Accept: 'text/plain,*/*;q=0.1' }
      });

      if (isRedirect(response.status)) {
        await discardBody(response);
        // RFC 9309 §2.3.1.2: after five redirects the file MAY be treated as unavailable.
        if (redirects >= ROBOTS_MAX_REDIRECTS) return { kind: 'allow_all' };
        const location = response.headers.get('location');
        if (!location) return unreachable(`HTTP ${response.status} without a Location header`);
        const next = toRedirectUrl(location, current);
        // A redirect may only stay on this host and port, or go to a URL a search result could name
        // (M7-T6 review): never to an IP literal, a non-default port, credentials or an internal name.
        if (!acceptableRobotsHop(next, current)) return unreachable('redirect to a host this server does not follow');
        current = next;
        continue;
      }

      if (response.status >= 200 && response.status < 300) {
        const text = await readCapped(response, ROBOTS_MAX_BYTES);
        const rules = rulesFor(parseRobotsTxt(text), token);
        if (!withinEvaluationLimits(rules)) return { kind: 'too_many_rules', ruleCount: rules.length };
        return { kind: 'rules', rules };
      }

      await discardBody(response);
      if (response.status >= 400 && response.status < 500 && response.status !== 429) return { kind: 'allow_all' };
      return unreachable(`HTTP ${response.status}`);
    }
  }

  return {
    async assertAllowed(url: URL, bound: SafetyCheckBound): Promise<void> {
      // RFC 9309 §2.2.2: /robots.txt itself is always allowed.
      if (url.pathname === '/robots.txt') return;

      const verdict = await verdictFor(url.origin, bound);
      if (verdict.kind === 'allow_all') return;

      const path = `${url.pathname}${url.search}`;
      if (verdict.kind === 'rules') {
        if (isPathAllowed(verdict.rules, path)) return;
        throw new WebFetchError(
          'ACCESS_DENIED',
          `robots.txt at ${url.origin} disallows automated fetching of ${shorten(path)} for user-agent ${token ?? '*'}; this server does not bypass it.`,
          { details: 'robots_txt' }
        );
      }

      if (verdict.kind === 'too_many_rules') {
        throw new WebFetchError(
          'ACCESS_DENIED',
          `robots.txt at ${url.origin} has more rules for user-agent ${token ?? '*'} than this server evaluates (${verdict.ruleCount} rules; limits ${ROBOTS_MAX_RULES} rules, ${ROBOTS_MAX_WILDCARD_RULES} with wildcards), so it is treated as disallowing all automated fetching; this server does not bypass it.`,
          { details: 'robots_txt' }
        );
      }

      throw new WebFetchError(
        'ACCESS_DENIED',
        `robots.txt at ${url.origin} could not be retrieved (${verdict.reason}), which RFC 9309 treats as disallowing all automated fetching for now; this server does not bypass it. Try again later.`,
        { details: 'robots_txt' }
      );
    }
  };
}

const sharedPolicies = new Map<string, RobotsGate>();

/** The process-wide policy (and cache) for production fetches with this User-Agent. */
export function sharedRobotsPolicy(userAgent: string): RobotsGate {
  let policy = sharedPolicies.get(userAgent);
  if (!policy) {
    policy = createRobotsPolicy({ userAgent });
    sharedPolicies.set(userAgent, policy);
  }

  return policy;
}

/**
 * Estimated heap bytes for a cached verdict: per-origin overhead, about 96 bytes per rule object
 * and array slot, and 2 bytes per pattern character (measured at about 74 bytes per rule).
 */
function verdictWeight(verdict: Verdict): number {
  if (verdict.kind !== 'rules') return 256;
  return verdict.rules.reduce((sum, rule) => sum + 96 + 2 * rule.pattern.length, 256);
}

function unreachable(reason: string): Verdict {
  return { kind: 'disallow_all', reason };
}

function shorten(path: string): string {
  return path.length > MESSAGE_PATH_CHARS ? `${path.slice(0, MESSAGE_PATH_CHARS)}...` : path;
}

/** Reads at most `maxBytes` as UTF-8; a line cut by the limit is dropped. */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const room = maxBytes - total;
    if (value.byteLength >= room) {
      chunks.push(value.subarray(0, room));
      total += room;
      truncated = value.byteLength > room;
      if (!truncated) continue;
      await reader.cancel().catch(() => undefined);
      break;
    }

    chunks.push(value);
    total += value.byteLength;
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder('utf-8', { fatal: false }).decode(merged);
  if (!truncated) return text;
  const lastBreak = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'));
  return lastBreak >= 0 ? text.slice(0, lastBreak) : '';
}

const ROBOTS_INTERNAL_SUFFIXES = ['.local', '.internal', '.localhost', '.lan', '.home.arpa'];
const DEFAULT_PORTS: Readonly<Record<string, string>> = { 'http:': '80', 'https:': '443' };

/**
 * robots.txt redirect hops: the same host and port as the previous URL (scheme may change), or a
 * public-looking URL: http(s), dotted hostname, no IP literal, default port, no credentials, no
 * internal suffix. The address guard applies in every case as well.
 */
export function acceptableRobotsHop(next: URL, previous: URL): boolean {
  if (next.protocol !== 'http:' && next.protocol !== 'https:') return false;
  if (next.username || next.password) return false;
  const port = (url: URL) => url.port || DEFAULT_PORTS[url.protocol];
  if (next.hostname === previous.hostname && port(next) === port(previous)) return true;
  const host = next.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (next.port && next.port !== DEFAULT_PORTS[next.protocol]) return false;
  if (net.isIP(host) || !host.includes('.') || host.endsWith('.')) return false;
  return !ROBOTS_INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}
