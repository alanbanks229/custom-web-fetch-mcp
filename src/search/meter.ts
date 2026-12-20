import { createHash } from 'node:crypto';

import type { Logger } from '../utils/logger.js';
import { METERED_PROVIDERS, PROVIDER_UNIT, type MeteredProviderName } from './config.js';
import { BodyTooLargeError, isAbortLike, readBodyCapped, retryAfterMs } from './http.js';
import { exhaustionBlockUntil, LedgerError, type BlockReason, type UsageLedger } from './ledger.js';
import { accountLimit, maxCost, type CostParameters, type PricingLoad } from './pricing.js';
import { checkOutboundQuery } from './privacy.js';

/**
 * The single spending boundary for credit-metered providers (docs/web-search/10-metered-providers.md).
 *
 * The meter owns the HTTP transport: adapters hand it a typed request spec and only parse what comes
 * back. For every request it validates the spec, runs the privacy guard, checks usability, derives the
 * reservation from the spec and trusted pricing, reserves in the ledger, marks the row dispatched,
 * sends exactly one request (never a retry) to a fixed host, and settles per the documented billing
 * rules. Keys live only here and never appear in errors, logs or ledger rows.
 */

export const METERED_HOSTS: Readonly<Record<MeteredProviderName, string>> = {
  brave: 'https://api.search.brave.com',
  exa: 'https://api.exa.ai',
  tavily: 'https://api.tavily.com'
};

export const PROVIDER_TIMEOUT_MS: Readonly<Record<MeteredProviderName, number>> = { brave: 4_000, exa: 5_000, tavily: 5_000 };
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const REPORT_LAG_MS = 15 * 60 * 1000;
const PAYGO_CONFIRMATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Tolerated clock difference for a report stamped ahead of this clock (multi-process, small steps). */
const REPORT_CLOCK_SKEW_MS = 5 * 60 * 1000;
const TAVILY_FREE_PLAN_LIMIT = 1_000;
const DEFAULT_COOLDOWN_MS: Readonly<Record<MeteredProviderName, number>> = { brave: 2_000, exa: 2_000, tavily: 10_000 };
const MAX_COOLDOWN_MS = 5 * 60 * 1000;
/** Highlight length the Exa adapter requests (10 — Exa request contract); used for the network-free usability estimate. */
export const EXA_HIGHLIGHT_CHARACTERS = 2_000;

export interface BraveSpec {
  readonly provider: 'brave';
  readonly query: string;
  readonly count: number;
  readonly offset: number;
  readonly freshness?: 'pd' | 'pw' | 'pm' | 'py';
  readonly searchLang?: string;
}

export interface ExaSpec {
  readonly provider: 'exa';
  readonly query: string;
  readonly type: string;
  readonly numResults: number;
  readonly highlightsMaxCharacters: number;
  readonly includeDomains?: readonly string[];
  readonly excludeDomains?: readonly string[];
  readonly startPublishedDate?: string;
  readonly category?: 'news';
}

export interface TavilySpec {
  readonly provider: 'tavily';
  readonly query: string;
  readonly searchDepth: string;
  readonly autoParameters: boolean;
  readonly maxResults: number;
  readonly topic: 'general' | 'news';
  readonly timeRange?: 'day' | 'week' | 'month' | 'year';
  readonly includeDomains?: readonly string[];
  readonly excludeDomains?: readonly string[];
}

export type MeteredSpec = BraveSpec | ExaSpec | TavilySpec;

export type MeteredErrorKind =
  | 'invalid_spec'
  | 'privacy_refused'
  | 'not_usable'
  | 'budget_exhausted'
  | 'quota_exhausted'
  | 'auth'
  | 'rate_limited'
  | 'timeout'
  | 'cancelled'
  | 'unreachable'
  | 'bad_request'
  | 'server_error'
  | 'invalid_response'
  | 'unexpected_cost'
  | 'paygo_enabled'
  | 'ledger';

export class MeteredProviderError extends Error {
  constructor(
    readonly provider: MeteredProviderName,
    readonly kind: MeteredErrorKind,
    readonly reason?: string,
    /** True when a request reached the provider (counts against the per-call attempt cap). */
    readonly dispatched = false
  ) {
    super(`${provider}: ${kind}${reason ? ` (${reason})` : ''}`);
    this.name = 'MeteredProviderError';
  }
}

export interface MeteredResponse {
  readonly provider: MeteredProviderName;
  readonly json: unknown;
  readonly requestId?: string;
  readonly unit: 'usd' | 'credits';
  /** Amount charged against the local allowance, in display units (USD or credits). */
  readonly charged: number;
  /** Remaining local allowance after this request, in display units. Estimated. */
  readonly remaining: number;
}

export type Usability = { readonly usable: true } | { readonly usable: false; readonly reason: string };

export interface MeterOptions {
  readonly ledger: UsageLedger;
  readonly pricing: PricingLoad;
  /** Keys of enabled providers only. */
  readonly keys: Partial<Record<MeteredProviderName, string>>;
  /** Local allowances per rolling 31 days, in provider units. */
  readonly allowances: Readonly<Record<MeteredProviderName, number>>;
  readonly dailyFraction: number;
  readonly logger: Logger;
  readonly fetchFn?: typeof fetch;
  /** Test seam only (loopback mocks). Not reachable from configuration or tool input. */
  readonly baseUrls?: Partial<Record<MeteredProviderName, string>>;
  readonly now?: () => number;
  readonly outboundSecrets?: readonly string[];
}

export interface Meter {
  usable(provider: MeteredProviderName): Usability;
  dispatch(spec: MeteredSpec, context: { signal: AbortSignal; deadline: number; toolCallId: string; clientKey: string }): Promise<MeteredResponse>;
  /** Local, network-free figures for status output. */
  summary(provider: MeteredProviderName): Record<string, unknown>;
  enabledProviders(): MeteredProviderName[];
}

export function keyFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function clientKeyFor(clientIp: string): string {
  return createHash('sha256').update(`web-fetch-mcp-client:${clientIp}`).digest('hex').slice(0, 16);
}

const HOSTNAME = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Strict validation; throws on anything outside the approved, one-unit request shapes. */
export function validateSpec(spec: MeteredSpec): CostParameters {
  const invalid = (reason: string): never => {
    throw new MeteredProviderError(spec.provider, 'invalid_spec', reason);
  };

  // Brave accepts up to 600 characters (the query plus any site: terms); the others get the raw query (≤ 400).
  const maxQuery = spec.provider === 'brave' ? 600 : 400;
  if (typeof spec.query !== 'string' || !spec.query.trim() || spec.query.length > maxQuery) invalid('query');
  const domainsOk = (list?: readonly string[]) => list === undefined || (list.length <= 10 && list.every((d) => HOSTNAME.test(d)));

  switch (spec.provider) {
    case 'brave': {
      if (!Number.isInteger(spec.count) || spec.count < 1 || spec.count > 20) invalid('count');
      if (spec.offset !== 0) invalid('offset');
      if (spec.freshness !== undefined && !['pd', 'pw', 'pm', 'py'].includes(spec.freshness)) invalid('freshness');
      if (spec.searchLang !== undefined && !/^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(spec.searchLang)) invalid('searchLang');
      return { provider: 'brave', count: spec.count };
    }
    case 'exa': {
      if (spec.type !== 'lite') invalid('type must be lite');
      if (!Number.isInteger(spec.numResults) || spec.numResults < 1 || spec.numResults > 10) invalid('numResults');
      if (!Number.isInteger(spec.highlightsMaxCharacters) || spec.highlightsMaxCharacters < 1 || spec.highlightsMaxCharacters > 4_000) {
        invalid('highlights');
      }
      if (!domainsOk(spec.includeDomains) || !domainsOk(spec.excludeDomains)) invalid('domains');
      if (spec.startPublishedDate !== undefined && Number.isNaN(Date.parse(spec.startPublishedDate))) invalid('startPublishedDate');
      if (spec.category !== undefined && spec.category !== 'news') invalid('category');
      return { provider: 'exa', numResults: spec.numResults, highlights: true, highlightsMaxCharacters: spec.highlightsMaxCharacters };
    }
    case 'tavily': {
      if (spec.searchDepth !== 'basic') invalid('search_depth must be basic');
      if (spec.autoParameters !== false) invalid('auto_parameters must be false');
      if (!Number.isInteger(spec.maxResults) || spec.maxResults < 1 || spec.maxResults > 10) invalid('max_results');
      if (spec.topic !== 'general' && spec.topic !== 'news') invalid('topic');
      if (spec.timeRange !== undefined && !['day', 'week', 'month', 'year'].includes(spec.timeRange)) invalid('time_range');
      if (!domainsOk(spec.includeDomains) || !domainsOk(spec.excludeDomains)) invalid('domains');
      return { provider: 'tavily', maxResults: spec.maxResults };
    }
    default:
      throw new Error('unknown metered provider');
  }
}

/** The exact HTTP request for a validated spec. Only fields listed here are ever sent. */
export function buildRequest(spec: MeteredSpec, base: string, key: string): { url: URL; init: RequestInit } {
  switch (spec.provider) {
    case 'brave': {
      const url = new URL('/res/v1/web/search', base);
      url.searchParams.set('q', spec.query);
      url.searchParams.set('count', String(spec.count));
      url.searchParams.set('offset', '0');
      url.searchParams.set('text_decorations', 'false');
      if (spec.freshness) url.searchParams.set('freshness', spec.freshness);
      if (spec.searchLang) url.searchParams.set('search_lang', spec.searchLang);
      return { url, init: { method: 'GET', headers: { Accept: 'application/json', 'X-Subscription-Token': key } } };
    }
    case 'exa': {
      const body = {
        query: spec.query,
        type: 'lite',
        numResults: spec.numResults,
        contents: { highlights: { maxCharacters: spec.highlightsMaxCharacters } },
        ...(spec.includeDomains?.length ? { includeDomains: [...spec.includeDomains] } : {}),
        ...(spec.excludeDomains?.length ? { excludeDomains: [...spec.excludeDomains] } : {}),
        ...(spec.startPublishedDate ? { startPublishedDate: spec.startPublishedDate } : {}),
        ...(spec.category ? { category: spec.category } : {})
      };
      return {
        url: new URL('/search', base),
        init: { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'x-api-key': key }, body: JSON.stringify(body) }
      };
    }
    case 'tavily': {
      const body = {
        query: spec.query,
        search_depth: 'basic',
        auto_parameters: false,
        max_results: spec.maxResults,
        topic: spec.topic,
        include_answer: false,
        include_raw_content: false,
        include_images: false,
        include_usage: true,
        ...(spec.timeRange ? { time_range: spec.timeRange } : {}),
        ...(spec.includeDomains?.length ? { include_domains: [...spec.includeDomains] } : {}),
        ...(spec.excludeDomains?.length ? { exclude_domains: [...spec.excludeDomains] } : {})
      };
      return {
        url: new URL('/search', base),
        init: {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify(body)
        }
      };
    }
  }
}

type Settlement =
  | { action: 'settle'; amount: number; providerReportedCost?: number; block?: BlockReason }
  | { action: 'release' | 'uncertain'; outcome: string; error: MeteredErrorKind; block?: BlockReason; cooldownMs?: number };

export function createMeter(options: MeterOptions): Meter {
  const now = options.now ?? Date.now;
  const fetchFn = options.fetchFn ?? fetch;
  const cooldowns = new Map<MeteredProviderName, number>();
  const pricing = options.pricing.ok ? options.pricing.pricing : undefined;
  const secrets = [...(options.outboundSecrets ?? []), ...Object.values(options.keys).filter((k): k is string => !!k)];
  const enabled = METERED_PROVIDERS.filter((name) => !!options.keys[name]);

  const toDisplay = (provider: MeteredProviderName, amount: number) =>
    PROVIDER_UNIT[provider] === 'usd_micros' ? amount / 1_000_000 : amount;
  const dailyLimit = (provider: MeteredProviderName) => Math.floor(options.allowances[provider] * options.dailyFraction);
  const defaultCost = (provider: MeteredProviderName): number | undefined => {
    if (!pricing) return undefined;
    const params: CostParameters =
      provider === 'brave'
        ? { provider, count: 20 }
        : provider === 'exa'
          ? { provider, numResults: 10, highlights: true, highlightsMaxCharacters: EXA_HIGHLIGHT_CHARACTERS }
          : { provider, maxResults: 10 };
    return maxCost(pricing, params);
  };

  function usable(provider: MeteredProviderName): Usability {
    if (!options.keys[provider]) return { usable: false, reason: 'disabled' };
    if (!pricing) return { usable: false, reason: 'pricing_invalid' };
    const health = options.ledger.health();
    if (health.state !== 'healthy') return { usable: false, reason: health.state };

    try {
      if (!options.ledger.verification(provider)) return { usable: false, reason: 'unverified' };

      const block = options.ledger.activeBlock(provider, {
        keyFingerprint: keyFingerprint(options.keys[provider] as string),
        pricingVerifiedOn: pricing.verifiedOn
      });
      if (block) return { usable: false, reason: block.reason };

      if (provider === 'tavily') {
        const report = options.ledger.latestReport('tavily');
        // A report stamped in the future (the clock stepped back) is not trusted as fresh.
        const age = report === undefined ? Number.NaN : now() - report.fetchedAt;
        const fresh = report !== undefined && age <= PAYGO_CONFIRMATION_MAX_AGE_MS && age >= -REPORT_CLOCK_SKEW_MS;
        if (!fresh || report.paygoConfirmedOff !== true || report.planLimit === undefined || report.planLimit > TAVILY_FREE_PLAN_LIMIT) {
          return { usable: false, reason: 'paygo_unconfirmed' };
        }
      }

      if ((cooldowns.get(provider) ?? 0) > now()) return { usable: false, reason: 'rate_limited' };

      const cost = defaultCost(provider) as number;
      const usage = options.ledger.usage(provider);
      if (usage.windowUsed + cost > options.allowances[provider]) return { usable: false, reason: 'budget_exhausted' };
      if (usage.dayUsed + cost > dailyLimit(provider)) return { usable: false, reason: 'daily_cap' };
      const report = options.ledger.latestReport(provider);
      if (report && report.periodStart <= now() && now() < report.periodEnd && report.used + cost > accountLimit(pricing, provider)) {
        return { usable: false, reason: 'account_cap' };
      }
    } catch {
      return { usable: false, reason: 'ledger_unhealthy' };
    }

    return { usable: true };
  }

  async function dispatch(
    spec: MeteredSpec,
    context: { signal: AbortSignal; deadline: number; toolCallId: string; clientKey: string }
  ): Promise<MeteredResponse> {
    const provider = spec.provider;
    const costParams = validateSpec(spec);

    if (!checkOutboundQuery(spec.query, secrets).ok) {
      throw new MeteredProviderError(provider, 'privacy_refused');
    }

    const state = usable(provider);
    if (!state.usable) {
      throw new MeteredProviderError(provider, state.reason === 'budget_exhausted' || state.reason === 'daily_cap' ? 'budget_exhausted' : 'not_usable', state.reason);
    }

    const pricingNow = pricing as NonNullable<typeof pricing>;
    const reservation = maxCost(pricingNow, costParams);
    let reserved;
    try {
      reserved = options.ledger.reserve({
        provider,
        amount: reservation,
        toolCallId: context.toolCallId,
        clientKey: context.clientKey,
        windowLimit: options.allowances[provider],
        dailyLimit: dailyLimit(provider),
        clientDailyLimit: Math.floor(dailyLimit(provider) / 2),
        accountLimit: accountLimit(pricingNow, provider),
        reportLagMs: REPORT_LAG_MS
      });
    } catch (error) {
      options.logger.error('Usage ledger reservation failed; metered search disabled', { provider, error: errorName(error) });
      throw new MeteredProviderError(provider, 'ledger', 'reserve_failed');
    }

    if (!reserved.ok) {
      throw new MeteredProviderError(provider, 'budget_exhausted', reserved.reason);
    }

    const id = reserved.id;
    try {
      options.ledger.markDispatched(id);
    } catch (error) {
      options.logger.error('Usage ledger write failed before dispatch; nothing was sent', { provider, error: errorName(error) });
      throw new MeteredProviderError(provider, 'ledger', 'dispatch_record_failed');
    }

    const key = options.keys[provider] as string;
    const base = options.baseUrls?.[provider] ?? METERED_HOSTS[provider];
    const { url, init } = buildRequest(spec, base, key);
    // Deadlines are wall-clock times; the injectable `now` is for ledger timestamps only.
    const timeoutMs = Math.max(1, Math.min(PROVIDER_TIMEOUT_MS[provider], context.deadline - Date.now()));
    const timeout = AbortSignal.timeout(timeoutMs);

    let response: Response;
    try {
      response = await fetchFn(url, { ...init, redirect: 'error', signal: AbortSignal.any([context.signal, timeout]) });
    } catch (error) {
      const outcome = context.signal.aborted ? 'cancelled' : timeout.aborted || isAbortLike(error) ? 'timeout' : 'network';
      finish(provider, id, { action: 'uncertain', outcome, error: outcome === 'network' ? 'unreachable' : (outcome as MeteredErrorKind) }, reservation);
      if (context.signal.aborted) throw context.signal.reason ?? error;
      throw new MeteredProviderError(provider, outcome === 'network' ? 'unreachable' : (outcome as MeteredErrorKind), undefined, true);
    }

    if (response.status < 200 || response.status > 299) {
      const status = response.status;
      const waitMs = retryAfterMs(response);
      let body: unknown;
      try {
        body = JSON.parse(await readBodyCapped(response, MAX_ERROR_BODY_BYTES));
      } catch {
        body = undefined;
        await response.body?.cancel().catch(() => undefined);
      }

      const settlement = classifyError(provider, status, body, waitMs);
      finish(provider, id, settlement, reservation);
      throw new MeteredProviderError(provider, (settlement as { error: MeteredErrorKind }).error, `http_${status}`, true);
    }

    let json: unknown;
    try {
      json = JSON.parse(await readBodyCapped(response, MAX_BODY_BYTES));
    } catch (error) {
      const outcome = error instanceof BodyTooLargeError ? 'too_large' : context.signal.aborted ? 'cancelled' : 'malformed';
      finish(provider, id, { action: 'uncertain', outcome, error: 'invalid_response' }, reservation);
      if (context.signal.aborted) throw context.signal.reason ?? error;
      throw new MeteredProviderError(provider, 'invalid_response', outcome, true);
    }

    if (!json || typeof json !== 'object') {
      finish(provider, id, { action: 'uncertain', outcome: 'malformed', error: 'invalid_response' }, reservation);
      throw new MeteredProviderError(provider, 'invalid_response', 'malformed', true);
    }

    const settlement = settleSuccess(provider, json as Record<string, unknown>, reservation);
    const requestId = requestIdOf(provider, json as Record<string, unknown>);
    finish(provider, id, settlement, reservation, requestId);

    if (settlement.action === 'settle' && settlement.block === 'unexpected_cost') {
      options.logger.error('Metered provider charged more than the reservation; provider blocked pending review', {
        provider,
        reserved: reservation,
        reported: settlement.providerReportedCost
      });
    }

    const used = options.ledger.usage(provider).windowUsed;
    const charged = settlement.action === 'settle' ? settlement.amount : reservation;
    return {
      provider,
      json,
      ...(requestId ? { requestId } : {}),
      unit: PROVIDER_UNIT[provider] === 'usd_micros' ? 'usd' : 'credits',
      charged: toDisplay(provider, charged),
      remaining: toDisplay(provider, Math.max(0, options.allowances[provider] - used))
    };
  }

  function finish(provider: MeteredProviderName, id: string, settlement: Settlement, reservation: number, requestId?: string): void {
    try {
      if (settlement.action === 'settle') {
        options.ledger.settle(id, {
          amount: Math.max(settlement.amount, 0),
          outcome: settlement.block ? settlement.block : 'ok',
          ...(requestId ? { providerRequestId: requestId } : {}),
          ...(settlement.providerReportedCost !== undefined ? { providerReportedCost: settlement.providerReportedCost } : {})
        });
      } else if (settlement.action === 'release') {
        options.ledger.release(id, settlement.outcome);
      } else {
        options.ledger.markUncertain(id, settlement.outcome);
      }

      if (settlement.block) {
        const until = settlement.block === 'quota_exhausted' ? exhaustionBlockUntil(now()) : undefined;
        options.ledger.block(provider, settlement.block, {
          ...(until !== undefined ? { until } : {}),
          ...(settlement.block === 'auth' ? { keyFingerprint: keyFingerprint(options.keys[provider] as string) } : {}),
          ...(pricing ? { pricingVerifiedOn: pricing.verifiedOn } : {})
        });
      }
    } catch (error) {
      // The row stays 'reserved' at the full reservation (counted) and the ledger is now unhealthy.
      options.logger.error('Usage ledger settlement failed; the reservation stays counted and metered search is disabled', {
        provider,
        reservation,
        error: errorName(error)
      });
    }

    if (settlement.action !== 'settle' && settlement.cooldownMs) {
      cooldowns.set(provider, now() + Math.min(settlement.cooldownMs, MAX_COOLDOWN_MS));
    }
  }

  function summary(provider: MeteredProviderName): Record<string, unknown> {
    const health = options.ledger.health();
    const base: Record<string, unknown> = {
      provider,
      enabled: !!options.keys[provider],
      unit: PROVIDER_UNIT[provider] === 'usd_micros' ? 'usd' : 'credits',
      allowance: toDisplay(provider, options.allowances[provider])
    };
    const state = usable(provider);
    base.state = state.usable ? 'usable' : 'not_usable';
    if (!state.usable) base.reason = state.reason;
    if (health.state !== 'healthy') return base;

    try {
      const usage = options.ledger.usage(provider);
      base.estimated = {
        used: toDisplay(provider, usage.windowUsed),
        remaining: toDisplay(provider, Math.max(0, options.allowances[provider] - usage.windowUsed)),
        uncertain: toDisplay(provider, usage.uncertainAmount),
        today: toDisplay(provider, usage.dayUsed),
        window: 'rolling_31_days'
      };
      const verification = options.ledger.verification(provider);
      if (verification) base.verifiedAt = new Date(verification.attestedAt).toISOString();
      const report = options.ledger.latestReport(provider);
      if (report) {
        base.providerReported = {
          used: toDisplay(provider, report.used),
          effectiveAt: new Date(report.effectiveAt).toISOString(),
          fetchedAt: new Date(report.fetchedAt).toISOString(),
          source: report.source
        };
      }
    } catch {
      base.reason = 'ledger_unhealthy';
    }

    return base;
  }

  return { usable, dispatch, summary, enabledProviders: () => [...enabled] };
}

function errorName(error: unknown): string {
  return error instanceof LedgerError ? 'ledger_error' : error instanceof Error ? error.name : 'error';
}

function requestIdOf(provider: MeteredProviderName, json: Record<string, unknown>): string | undefined {
  const value = provider === 'exa' ? json.requestId : provider === 'tavily' ? json.request_id : undefined;
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(value) ? value : undefined;
}

/** Settlement of a 2xx response (10 — settlement table). */
function settleSuccess(provider: MeteredProviderName, json: Record<string, unknown>, reservation: number): Settlement {
  switch (provider) {
    case 'brave':
      return { action: 'settle', amount: reservation };
    case 'exa': {
      const total = (json.costDollars as { total?: unknown } | undefined)?.total;
      const reported = typeof total === 'number' && Number.isFinite(total) && total >= 0 ? Math.round(total * 1_000_000) : undefined;
      if (reported !== undefined && reported > reservation) {
        return { action: 'settle', amount: reported, providerReportedCost: reported, block: 'unexpected_cost' };
      }

      // The full reservation is always charged, verified or not: costDollars is the provider's estimate and
      // never lowers the local charge. It is kept separately for comparison, and a higher figure blocks Exa.
      return { action: 'settle', amount: reservation, ...(reported !== undefined ? { providerReportedCost: reported } : {}) };
    }
    case 'tavily': {
      const credits = (json.usage as { credits?: unknown } | undefined)?.credits;
      const reported = typeof credits === 'number' && Number.isInteger(credits) && credits >= 0 ? credits : undefined;
      if (reported !== undefined && reported > reservation) {
        return { action: 'settle', amount: reported, providerReportedCost: reported, block: 'unexpected_cost' };
      }

      return { action: 'settle', amount: reported ?? reservation, ...(reported !== undefined ? { providerReportedCost: reported } : {}) };
    }
  }
}

/** Error-code mapping per provider (10 — error tables). */
export function classifyError(provider: MeteredProviderName, status: number, body: unknown, retryAfter?: number): Settlement {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
  switch (provider) {
    case 'brave': {
      const code = (record?.error as { code?: unknown } | undefined)?.code;
      const parsed = typeof code === 'string';
      // Brave bills only successful requests: a parsed error body means no charge.
      const action = parsed ? ('release' as const) : ('uncertain' as const);
      if (status === 402 || code === 'QUOTA_LIMITED') return { action, outcome: `http_${status}`, error: 'quota_exhausted', block: 'quota_exhausted' };
      if (status === 429) return { action, outcome: 'http_429', error: 'rate_limited', cooldownMs: retryAfter ?? DEFAULT_COOLDOWN_MS.brave };
      if (status === 401 || (status === 422 && code === 'SUBSCRIPTION_TOKEN_INVALID') || (status === 403 && typeof code === 'string' && /TOKEN|API_KEY|PLAN/.test(code))) {
        return { action, outcome: `http_${status}`, error: 'auth', block: 'auth' };
      }
      if (status >= 500) return { action, outcome: `http_${status}`, error: 'server_error' };
      return { action, outcome: `http_${status}`, error: 'bad_request' };
    }
    case 'exa': {
      const tag = typeof record?.tag === 'string' ? record.tag : undefined;
      if (status === 503) return { action: 'release', outcome: 'http_503', error: 'server_error' }; // documented "not billed"
      if (tag === 'X402_PAYMENT_REQUIRED') return { action: 'uncertain', outcome: 'x402', error: 'auth', block: 'auth' }; // never paid
      if (status === 402) return { action: 'uncertain', outcome: 'http_402', error: 'quota_exhausted', block: 'quota_exhausted' };
      if (status === 401 || status === 403) return { action: 'uncertain', outcome: `http_${status}`, error: 'auth', block: 'auth' };
      if (status === 429) return { action: 'uncertain', outcome: 'http_429', error: 'rate_limited', cooldownMs: retryAfter ?? DEFAULT_COOLDOWN_MS.exa };
      if (status >= 500) return { action: 'uncertain', outcome: `http_${status}`, error: 'server_error' };
      return { action: 'uncertain', outcome: `http_${status}`, error: 'bad_request' };
    }
    case 'tavily': {
      if (status === 432) return { action: 'uncertain', outcome: 'http_432', error: 'quota_exhausted', block: 'quota_exhausted' };
      if (status === 433) return { action: 'uncertain', outcome: 'http_433', error: 'paygo_enabled', block: 'paygo_enabled' };
      if (status === 401 || status === 403) return { action: 'uncertain', outcome: `http_${status}`, error: 'auth', block: 'auth' };
      if (status === 429) return { action: 'uncertain', outcome: 'http_429', error: 'rate_limited', cooldownMs: retryAfter ?? DEFAULT_COOLDOWN_MS.tavily };
      if (status >= 500) return { action: 'uncertain', outcome: `http_${status}`, error: 'server_error' };
      return { action: 'uncertain', outcome: `http_${status}`, error: 'bad_request' };
    }
  }
}
