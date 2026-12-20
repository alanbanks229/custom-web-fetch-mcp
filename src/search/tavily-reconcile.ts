import type { Logger } from '../utils/logger.js';
import { readBodyCapped } from './http.js';
import type { UsageLedger } from './ledger.js';
import { loadPricing } from './pricing.js';
import { parseTavilyUsage } from './tavily-provider.js';

/**
 * Tavily pay-as-you-go reconciliation (10 — Enablement, condition 9). One function, used by the
 * operator CLI (`npm run search:usage -- --reconcile`) and by the server's automatic reconciler, so
 * both apply exactly the same validation.
 *
 * Fail closed:
 * - A response that confirms PayGo off (the existing rules, including the owner-approved null-limit
 *   amendment that needs an attestation) records a confirming report.
 * - A response that shows PayGo on (positive paygo usage or limit, or a plan limit above the free
 *   plan) records a report and blocks Tavily with `paygo_enabled`. Only the owner clears that block.
 * - Any other HTTP response (malformed, ambiguous, null without the amendment's conditions, an
 *   authentication or client error) records an **unconfirmed** report, so the newest report
 *   overrides any older confirmation at once and Tavily becomes unusable.
 * - No response (timeout, network failure, 5xx, 429) records nothing: the last report keeps its
 *   24-hour validity and then goes stale, which also makes Tavily unusable.
 *
 * It never clears a block, never enables anything and never reads or writes a key into the ledger.
 */

export const TAVILY_USAGE_URL = 'https://api.tavily.com/usage';
export const RECONCILE_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 1024 * 1024;

export type TavilyReconcileOutcome =
  | { readonly kind: 'confirmed_off'; readonly planUsage: number; readonly planLimit?: number; readonly basis: 'zero_limit' | 'null_limit_researcher' }
  | { readonly kind: 'paygo_enabled'; readonly planUsage?: number; readonly planLimit?: number }
  | { readonly kind: 'unconfirmed'; readonly reason: 'null_limit_without_attestation' | 'not_confirmed' | 'malformed' | 'http_client_error'; readonly planUsage?: number; readonly planLimit?: number }
  | { readonly kind: 'no_response'; readonly reason: 'timeout' | 'network' | 'http_server_error' | 'rate_limited' };

export interface TavilyReconcileOptions {
  readonly ledger: UsageLedger;
  readonly apiKey: string;
  readonly fetchFn?: typeof fetch;
  /** Test seam: a loopback base URL standing in for https://api.tavily.com. */
  readonly baseUrl?: string;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export async function reconcileTavily(options: TavilyReconcileOptions): Promise<TavilyReconcileOutcome> {
  const now = options.now ?? Date.now;
  const fetchFn = options.fetchFn ?? fetch;
  const url = new URL(options.baseUrl ? `${options.baseUrl}/usage` : TAVILY_USAGE_URL);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? RECONCILE_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  const aborted = (error: unknown) => {
    const name = error instanceof Error ? error.name : '';
    return name === 'TimeoutError' || name === 'AbortError';
  };
  let response: Response;
  try {
    // Redirects are not followed (the key must never go elsewhere); a 3xx is an answer, judged below.
    response = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${options.apiKey}` },
      redirect: 'manual',
      signal
    });
  } catch (error) {
    return { kind: 'no_response', reason: aborted(error) ? 'timeout' : 'network' };
  }

  const status = response.status;
  if (status === 429) return { kind: 'no_response', reason: 'rate_limited' };
  if (status >= 500) return { kind: 'no_response', reason: 'http_server_error' };

  // From here Tavily has answered. Anything but a readable, confirming body is a new unsafe answer
  // and must override an older confirmation at once (owner safeguard 1): an oversized or broken body,
  // a redirect, an opaque response. Only a timeout or cancellation while reading counts as no answer.
  let text: string | undefined;
  let bodyFailed = false;
  try {
    text = await readBodyCapped(response, MAX_BODY_BYTES);
  } catch (error) {
    if (aborted(error)) return { kind: 'no_response', reason: 'timeout' };
    bodyFailed = true;
  }

  const previous = options.ledger.latestReport('tavily');
  const monthStart = startOfMonth(now());
  const unconfirmed = (reason: Extract<TavilyReconcileOutcome, { kind: 'unconfirmed' }>['reason'], planUsage?: number, planLimit?: number): TavilyReconcileOutcome => {
    options.ledger.recordReport('tavily', {
      periodStart: monthStart,
      periodEnd: startOfNextMonth(now()),
      // Nothing usable was reported: keep the last known figure for display; Tavily is unusable anyway.
      used: planUsage ?? previous?.used ?? 0,
      effectiveAt: now(),
      paygoConfirmedOff: false,
      ...(planLimit !== undefined ? { planLimit } : {}),
      source: `tavily_usage_${reason}`
    });
    return { kind: 'unconfirmed', reason, ...(planUsage !== undefined ? { planUsage } : {}), ...(planLimit !== undefined ? { planLimit } : {}) };
  };

  if (status !== 200) return unconfirmed('http_client_error');
  if (bodyFailed || text === undefined) return unconfirmed('malformed');

  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    return unconfirmed('malformed');
  }

  const usage = parseTavilyUsage(json);
  if (usage.planUsage === undefined) return unconfirmed('malformed');

  const explicitlyOn =
    (usage.paygoLimit !== undefined && usage.paygoLimit > 0) ||
    (usage.paygoUsage !== undefined && usage.paygoUsage > 0) ||
    (usage.planLimit !== undefined && usage.planLimit > 1_000);
  // An explicit null paygo_limit counts only on the free Researcher plan AND only once the owner has
  // attested Tavily's billing settings in this ledger (owner-approved amendment 2026-12-19).
  const nullBasisWithoutAttestation = usage.paygoBasis === 'null_limit_researcher' && !options.ledger.verification('tavily');
  const confirmedOff = usage.paygoConfirmedOff && !nullBasisWithoutAttestation && !explicitlyOn;

  if (!confirmedOff && !explicitlyOn) {
    return unconfirmed(nullBasisWithoutAttestation ? 'null_limit_without_attestation' : 'not_confirmed', usage.planUsage, usage.planLimit);
  }

  options.ledger.recordReport('tavily', {
    periodStart: monthStart,
    periodEnd: startOfNextMonth(now()),
    used: usage.planUsage,
    effectiveAt: now(),
    paygoConfirmedOff: confirmedOff,
    ...(usage.planLimit !== undefined ? { planLimit: usage.planLimit } : {}),
    source: confirmedOff && usage.paygoBasis === 'null_limit_researcher' ? 'tavily_usage_null_limit_researcher' : 'tavily_usage'
  });

  if (explicitlyOn) {
    const pricing = loadPricing();
    options.ledger.block('tavily', 'paygo_enabled', { ...(pricing.ok ? { pricingVerifiedOn: pricing.pricing.verifiedOn } : {}) });
    return { kind: 'paygo_enabled', planUsage: usage.planUsage, ...(usage.planLimit !== undefined ? { planLimit: usage.planLimit } : {}) };
  }

  return {
    kind: 'confirmed_off',
    planUsage: usage.planUsage,
    ...(usage.planLimit !== undefined ? { planLimit: usage.planLimit } : {}),
    basis: usage.paygoBasis === 'null_limit_researcher' ? 'null_limit_researcher' : 'zero_limit'
  };
}

// ── Automatic reconciliation in the server ──────────────────────────────────────────────────────

export const AUTO_RECONCILE_INTERVAL_MS = 12 * 60 * 60 * 1000;
/** Random spread added to each scheduled run, so restarts do not line up. */
export const AUTO_RECONCILE_JITTER_MS = 10 * 60 * 1000;
/** Back-off after a run without a usable response: 30 min, 1 h, 2 h, … capped at 6 h. */
export const AUTO_RECONCILE_BACKOFF_MS = [30 * 60 * 1000, 60 * 60 * 1000, 2 * 60 * 60 * 1000, 4 * 60 * 60 * 1000, 6 * 60 * 60 * 1000] as const;
/** Cross-process lease: at most one run per 10 minutes across every server process on this ledger. */
export const AUTO_RECONCILE_LEASE_MS = 10 * 60 * 1000;
/** A run is due at startup when the newest report is older than this (it expires at 24 h). */
export const AUTO_RECONCILE_REFRESH_AGE_MS = 11 * 60 * 60 * 1000;
export const LEASE_NAME = 'tavily_reconcile';

export interface TavilyReconcilerStatus {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly lastRunAt: string | null;
  readonly lastOutcome: string | null;
  readonly lastSuccessAt: string | null;
  readonly nextRunAt: string | null;
  readonly consecutiveFailures: number;
}

export interface TavilyReconciler {
  /** Schedules the first run (soon, if the newest report is old). Idempotent. */
  start(): void;
  stop(): void;
  /** One run now unless one is in flight or the cross-process lease is held (tests, operator). */
  runOnce(): Promise<TavilyReconcileOutcome | 'skipped_in_flight' | 'skipped_lease' | 'skipped_not_eligible'>;
  status(): TavilyReconcilerStatus;
}

export interface TavilyReconcilerOverrides {
  readonly fetchFn?: typeof fetch;
  readonly baseUrl?: string;
  readonly random?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => { unref?: () => void; ref?: () => void } & object;
  readonly clearTimer?: (timer: object) => void;
  readonly timeoutMs?: number;
}

export interface TavilyReconcilerOptions extends TavilyReconcilerOverrides {
  readonly ledger: UsageLedger;
  readonly apiKey: string;
  readonly logger: Logger;
  readonly now?: () => number;
}

/**
 * Runs `reconcileTavily` at startup (when the newest report is older than 11 h) and then about every
 * 12 hours, so Tavily's 24-hour confirmation never lapses without operator work. Safeguards:
 * - created only when Tavily is enabled with a key; each run first checks that the ledger is healthy
 *   and an owner attestation exists (otherwise nothing is sent);
 * - never awaited by a search, and searches never wait for it;
 * - single-flight in the process, and a ledger lease limits it to one run per 10 minutes across
 *   processes sharing the ledger;
 * - one request per run with a 10-second timeout and no retry; a run without a usable response backs
 *   off 30 min → 6 h;
 * - timers are unref'd and stopped at shutdown;
 * - logs carry outcome kinds and numbers only, never the key or the response body.
 */
export function createTavilyReconciler(options: TavilyReconcilerOptions): TavilyReconciler {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((timer: object) => clearTimeout(timer as NodeJS.Timeout));
  let timer: object | undefined;
  let running: Promise<TavilyReconcileOutcome | 'skipped_in_flight' | 'skipped_lease' | 'skipped_not_eligible'> | undefined;
  let stopped = false;
  let started = false;
  let failures = 0;
  let lastRunAt: number | undefined;
  let lastOutcome: string | undefined;
  let lastSuccessAt: number | undefined;
  let nextRunAt: number | undefined;

  const eligible = () => options.ledger.health().state === 'healthy' && Boolean(options.ledger.verification('tavily'));

  const schedule = (delayMs: number) => {
    if (stopped) return;
    if (timer) clearTimer(timer);
    nextRunAt = now() + delayMs;
    const handle = setTimer(() => {
      timer = undefined;
      void runOnce().finally(() => scheduleAfterRun());
    }, delayMs);
    handle.unref?.();
    timer = handle;
  };

  const scheduleAfterRun = () => {
    if (failures > 0) {
      schedule(AUTO_RECONCILE_BACKOFF_MS[Math.min(failures - 1, AUTO_RECONCILE_BACKOFF_MS.length - 1)]);
      return;
    }
    schedule(AUTO_RECONCILE_INTERVAL_MS + Math.floor(random() * AUTO_RECONCILE_JITTER_MS));
  };

  async function run(): Promise<TavilyReconcileOutcome | 'skipped_lease' | 'skipped_not_eligible'> {
    if (!eligible()) {
      lastOutcome = 'skipped_not_eligible';
      return 'skipped_not_eligible';
    }

    let leased = false;
    try {
      leased = options.ledger.claimLease(LEASE_NAME, AUTO_RECONCILE_LEASE_MS);
    } catch {
      leased = false;
    }
    if (!leased) {
      lastOutcome = 'skipped_lease';
      return 'skipped_lease';
    }

    lastRunAt = now();
    let outcome: TavilyReconcileOutcome;
    try {
      outcome = await reconcileTavily({
        ledger: options.ledger,
        apiKey: options.apiKey,
        now,
        ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {})
      });
    } catch {
      // A ledger write failed: the ledger is now unhealthy, which makes every metered provider unusable.
      outcome = { kind: 'no_response', reason: 'network' };
      lastOutcome = 'ledger_error';
      failures += 1;
      options.logger.warn('Tavily reconciliation failed: ledger error (Tavily stays unusable until it is fixed)');
      return outcome;
    }

    lastOutcome = outcome.kind === 'no_response' || outcome.kind === 'unconfirmed' ? `${outcome.kind}:${outcome.reason}` : outcome.kind;
    if (outcome.kind === 'confirmed_off') {
      failures = 0;
      lastSuccessAt = now();
      options.logger.info('Tavily reconciliation: pay-as-you-go confirmed off', {
        planUsage: outcome.planUsage,
        ...(outcome.planLimit !== undefined ? { planLimit: outcome.planLimit } : {}),
        basis: outcome.basis
      });
    } else if (outcome.kind === 'paygo_enabled') {
      failures = 0; // a definitive answer: no fast retries; the block stays until the owner clears it
      options.logger.error('Tavily reconciliation: pay-as-you-go appears ENABLED; Tavily is blocked (paygo_enabled) until the owner re-checks the account');
    } else if (outcome.kind === 'unconfirmed') {
      failures += 1;
      options.logger.warn('Tavily reconciliation: billing settings not confirmed; Tavily is unusable', { reason: outcome.reason });
    } else {
      failures += 1;
      options.logger.warn('Tavily reconciliation: no usable response; the previous confirmation stays valid until it expires', { reason: outcome.reason });
    }
    return outcome;
  }

  function runOnce() {
    if (running) return Promise.resolve('skipped_in_flight' as const);
    running = run().finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      const report = (() => {
        try {
          return options.ledger.latestReport('tavily');
        } catch {
          return undefined;
        }
      })();
      const fresh = report?.paygoConfirmedOff === true && now() - report.fetchedAt < AUTO_RECONCILE_REFRESH_AGE_MS;
      if (fresh && report) {
        lastSuccessAt = report.fetchedAt;
        // Next run 12 h after the existing report, at the latest; never sooner than a few seconds.
        schedule(Math.max(5_000, report.fetchedAt + AUTO_RECONCILE_INTERVAL_MS - now()) + Math.floor(random() * AUTO_RECONCILE_JITTER_MS));
      } else {
        schedule(2_000 + Math.floor(random() * 3_000));
      }
    },
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = undefined;
      nextRunAt = undefined;
    },
    runOnce,
    status() {
      const iso = (value: number | undefined) => (value === undefined ? null : new Date(value).toISOString());
      return {
        enabled: !stopped,
        running: running !== undefined,
        lastRunAt: iso(lastRunAt),
        lastOutcome: lastOutcome ?? null,
        lastSuccessAt: iso(lastSuccessAt),
        nextRunAt: iso(nextRunAt),
        consecutiveFailures: failures
      };
    }
  };
}

function startOfMonth(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function startOfNextMonth(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}
