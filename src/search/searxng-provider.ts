import { createHash } from 'node:crypto';

import * as z from 'zod/v4';

import {
  BodyTooLargeError,
  cut,
  discardResponse,
  errorMessages,
  isAbortLike,
  networkErrorCode,
  readBodyCapped,
  retryAfterMs,
  sleep,
  toIsoDate
} from './http.js';
import {
  PROVIDER_REQUEST_TIMEOUT_MS,
  PROVIDER_RESPONSE_MAX_BYTES,
  PROVIDER_RESULTS_PER_RESPONSE,
  PROVIDER_RETRY_AFTER_CAP_MS,
  PROVIDER_RETRY_BASE_MS,
  PROVIDER_SNIPPET_CHARS,
  PROVIDER_TITLE_CHARS,
  PacingRefusedError,
  READINESS_PROBE_TIMEOUT_MS,
  SEARXNG_FRESH_CACHE_TTL_MS,
  type Pacer,
  type TtlCache
} from './limits.js';
import { knownEnginesFor, MIN_REQUEST_TIME_MS } from './engine-limits.js';
import type { EngineUsageStore, Reservation, SkippedEngine } from './engine-usage.js';
import { checkOutboundQuery } from './privacy.js';
import {
  SearchProviderError,
  type EngineFailureReason,
  type ProbeResult,
  type ProviderInfo,
  type SearchCandidate,
  type SearchProvider,
  type SearchProviderErrorKind,
  type SearchProviderResponse,
  type SearchRequest
} from './types.js';

/**
 * The only code that talks to SearXNG (docs/web-search/05-retrieval-and-ranking.md#provider-search,
 * 02-architecture.md#the-probe). Plain fetch to a configured loopback URL (ADR-10): it is not the
 * guarded fetch, and no URL from a response is ever requested.
 */

const REQUEST_TIMEOUT_MS = PROVIDER_REQUEST_TIMEOUT_MS;
const PROBE_TIMEOUT_MS = READINESS_PROBE_TIMEOUT_MS;
const DESCRIBE_TIMEOUT_MS = 3_000;
const DESCRIBE_TTL_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = PROVIDER_RESPONSE_MAX_BYTES;
const MAX_RESULTS = PROVIDER_RESULTS_PER_RESPONSE;
const MAX_TITLE = PROVIDER_TITLE_CHARS;
const MAX_SNIPPET = PROVIDER_SNIPPET_CHARS;
const RETRY_BASE_MS = PROVIDER_RETRY_BASE_MS;
const RETRY_AFTER_CAP_MS = PROVIDER_RETRY_AFTER_CAP_MS;

const resultSchema = z.looseObject({
  url: z.string(),
  title: z.string(),
  content: z.string().nullish(),
  engines: z.array(z.string()).nullish(),
  engine: z.string().nullish(),
  positions: z.array(z.number()).nullish(),
  publishedDate: z.string().nullish(),
  category: z.string().nullish()
});

// Wikipedia/Wikidata answer entity queries with an infobox, not a result. Its `id` is the article URL.
const infoboxSchema = z.looseObject({
  infobox: z.string(),
  id: z.string().nullish(),
  content: z.string().nullish(),
  engines: z.array(z.string()).nullish(),
  engine: z.string().nullish(),
  urls: z.array(z.looseObject({ url: z.string().nullish() })).nullish()
});

const configSchema = z.looseObject({
  version: z.string().nullish(),
  engines: z.array(
    z.looseObject({
      name: z.string(),
      enabled: z.boolean().nullish(),
      categories: z.array(z.string()).nullish(),
      time_range_support: z.boolean().nullish()
    })
  )
});

export interface SearxngProviderOptions {
  readonly baseUrl: URL;
  readonly userAgent: string;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
  /** Configured secret values that must never be sent in a query (privacy guard). */
  readonly outboundSecrets?: readonly string[];
  /** Test seam for retry jitter. */
  readonly random?: () => number;
  /** Spacing/cap for /search requests (engine etiquette). Production passes the process-wide pacer. */
  readonly pacer?: Pacer;
  /** Identical-query cache (in memory only). Production passes one per provider. */
  readonly cache?: TtlCache<SearchProviderResponse>;
  /**
   * Persistent per-engine quotas and spacing. When set, every /search names its engines explicitly
   * (`engines=`, no `categories=`) and each HTTP attempt is charged before it is sent.
   */
  readonly engineUsage?: EngineUsageStore;
}

type AttemptResult =
  | { ok: true; body: unknown; skipped: readonly SkippedEngine[] }
  | { ok: false; error: SearchProviderError; retryable: boolean; waitMs?: number; gated?: boolean };

export function createSearxngProvider(options: SearxngProviderOptions): SearchProvider {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const secrets = options.outboundSecrets ?? [];
  const headers = {
    Accept: 'application/json',
    'User-Agent': options.userAgent
  } as const;
  let described: { at: number; info: ProviderInfo } | undefined;
  let describing: Promise<ProviderInfo> | undefined;

  const url = (path: string) => new URL(path, options.baseUrl);

  async function describe(signal: AbortSignal): Promise<ProviderInfo> {
    if (described && now() - described.at < DESCRIBE_TTL_MS) {
      return described.info;
    }

    describing ??= (async () => {
      try {
        const response = await fetchFn(url('/config'), {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(DESCRIBE_TIMEOUT_MS)])
        });
        if (response.status !== 200) {
          await discardResponse(response);
          throw new SearchProviderError('invalid_response', `GET /config returned HTTP ${response.status}`, response.status);
        }

        const parsed = configSchema.safeParse(JSON.parse(await readBodyCapped(response, MAX_BODY_BYTES)));
        if (!parsed.success) {
          throw new SearchProviderError('invalid_response', 'GET /config returned an unexpected shape');
        }

        const info: ProviderInfo = {
          version: parsed.data.version ?? undefined,
          engines: parsed.data.engines
            .filter((engine) => engine.enabled !== false)
            .map((engine) => ({
              name: engine.name,
              categories: engine.categories ?? [],
              timeRangeSupport: engine.time_range_support === true
            }))
        };
        described = { at: now(), info };
        return info;
      } catch (error) {
        if (error instanceof SearchProviderError) {
          throw error;
        }

        throw new SearchProviderError(isAbortLike(error) ? 'timeout' : 'unreachable', 'GET /config failed');
      } finally {
        describing = undefined;
      }
    })();

    return describing;
  }

  function timeRangeDecision(request: SearchRequest): boolean {
    if (!request.freshness || !described) {
      return false;
    }

    const inCategory = described.info.engines.filter((engine) => engine.categories.includes(request.category));
    if (inCategory.length === 0) {
      return false;
    }

    const supporting = inCategory.filter((engine) => engine.timeRangeSupport).length;
    return supporting * 2 >= inCategory.length;
  }

  /** Engines SearXNG runs for a category: from /config, or the known table when /config is unavailable. */
  function enginesFor(category: string): string[] {
    if (described) {
      return described.info.engines.filter((engine) => engine.categories.includes(category)).map((engine) => engine.name);
    }

    return knownEnginesFor(category);
  }

  /**
   * Chooses the engines for one HTTP attempt, charges them, and waits for their send slot.
   *
   * SearXNG 2026.12.12 (searx/webadapter.py, parse_generic): when the form has `engines=` naming at
   * least one loaded engine, those engines run, PLUS every engine of any `categories=` /
   * `category_*` parameter. So `categories` is removed and only the listed engines run. If no listed
   * name were a loaded engine, SearXNG would fall back to the default categories; the names come from
   * /config (enabled engines), or from the engines deploy/searxng/settings.yml enables. Bangs in the
   * query text would also override the list; query.ts neutralises them before any request.
   * A category with no enabled engine keeps `categories=` (SearXNG runs no engine; nothing to charge).
   */
  async function gate(
    store: EngineUsageStore,
    form: URLSearchParams,
    category: string,
    signal: AbortSignal,
    deadline: number
  ): Promise<{ ok: true; skipped: readonly SkippedEngine[] } | Extract<AttemptResult, { ok: false }>> {
    const engines = enginesFor(category);
    if (engines.length === 0) {
      return { ok: true, skipped: [] };
    }

    let reservation: Reservation;
    try {
      reservation = store.reserve({ engines, deadline, minRequestMs: MIN_REQUEST_TIME_MS });
    } catch {
      return {
        ok: false,
        error: new SearchProviderError('not_usable', 'The SearXNG engine usage store is not usable; engine quotas cannot be honoured'),
        retryable: false,
        gated: true
      };
    }

    if (!reservation.ok) {
      return {
        ok: false,
        error: new SearchProviderError(
          'local_rate_limit',
          `Every engine of this request is at its ${reservation.reason} limit`,
          undefined,
          reservation.retryAfterMs,
          'engines'
        ),
        retryable: false,
        gated: true
      };
    }

    const waitMs = reservation.slot - store.now();
    if (waitMs > 0) {
      await sleep(waitMs, signal); // an abort rejects with the caller's reason; the charge stays
    }

    form.set('engines', reservation.included.join(','));
    form.delete('categories');
    return { ok: true, skipped: reservation.skipped };
  }

  async function attempt(request: SearchRequest, timeRange: boolean, signal: AbortSignal, deadline: number): Promise<AttemptResult> {
    const form = new URLSearchParams({
      q: request.query,
      format: 'json',
      locale: 'en',
      categories: request.category,
      pageno: '1'
    });
    if (request.language) {
      form.set('language', request.language);
    }

    if (timeRange && request.freshness) {
      form.set('time_range', request.freshness);
    }

    if (options.pacer) {
      try {
        await options.pacer.acquire(signal, deadline);
      } catch (error) {
        if (error instanceof PacingRefusedError) {
          return error.reason === 'window_full'
            ? {
                ok: false,
                error: new SearchProviderError('local_rate_limit', 'Local SearXNG request cap reached', undefined, error.retryAfterMs),
                retryable: false
              }
            : { ok: false, error: new SearchProviderError('timeout', 'SearXNG request could not be paced within the deadline'), retryable: false };
        }

        throw error; // caller abort
      }
    }

    let skipped: readonly SkippedEngine[] = [];
    if (options.engineUsage) {
      const gated = await gate(options.engineUsage, form, request.category, signal, deadline);
      if (!gated.ok) {
        return gated;
      }

      skipped = gated.skipped;
    }

    const timeoutMs = Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()));
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetchFn(url('/search'), {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
        redirect: 'error',
        signal: AbortSignal.any([signal, timeoutSignal])
      });
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason ?? error;
      }

      if (timeoutSignal.aborted || isAbortLike(error)) {
        return { ok: false, error: new SearchProviderError('timeout', 'SearXNG did not answer in time'), retryable: false };
      }

      if (/redirect/i.test(errorMessages(error))) {
        return { ok: false, error: new SearchProviderError('invalid_response', 'SearXNG answered with a redirect'), retryable: false };
      }

      const code = networkErrorCode(error);
      const reset = code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'EPIPE';
      return { ok: false, error: new SearchProviderError('unreachable', 'SearXNG could not be reached'), retryable: reset };
    }

    if (response.status !== 200) {
      const status = response.status;
      const waitMs = retryAfterMs(response);
      await discardResponse(response);
      const kind: SearchProviderErrorKind =
        status === 403
          ? 'json_disabled'
          : status === 429
            ? 'rate_limited'
            : status === 400
              ? 'bad_request'
              : status >= 500
                ? 'server_error'
                : 'invalid_response';
      return {
        ok: false,
        error: new SearchProviderError(kind, `SearXNG answered HTTP ${status}`, status),
        retryable: status === 502 || status === 503,
        waitMs
      };
    }

    try {
      const text = await readBodyCapped(response, MAX_BODY_BYTES);
      return { ok: true, body: JSON.parse(text), skipped };
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason ?? error;
      }

      const message = error instanceof BodyTooLargeError ? 'SearXNG response is too large' : 'SearXNG response is not valid JSON';
      return { ok: false, error: new SearchProviderError('invalid_response', message), retryable: false };
    }
  }

  async function search(
    request: SearchRequest,
    { signal, deadline }: { signal: AbortSignal; deadline: number }
  ): Promise<SearchProviderResponse> {
    const guard = checkOutboundQuery(request.query, secrets);
    if (!guard.ok) {
      throw new SearchProviderError('privacy_refused', 'Query refused by the outbound privacy guard');
    }

    const started = now();
    if (options.engineUsage) {
      // The engine list comes from /config (local; not an engine request). Failure falls back to the
      // known engines of the category.
      const budgetMs = Math.min(DESCRIBE_TIMEOUT_MS, deadline - Date.now() - MIN_REQUEST_TIME_MS);
      if (budgetMs > 0) {
        await describe(AbortSignal.any([signal, AbortSignal.timeout(budgetMs)])).catch(() => undefined);
      }

      if (signal.aborted) {
        throw signal.reason;
      }
    }

    const timeRange = timeRangeDecision(request);
    // The key is a hash: no query text is kept in memory beyond the request (05 — Caching).
    const key = createHash('sha256')
      .update(JSON.stringify([request.query.trim(), request.category, request.language ?? '', request.freshness ?? '', timeRange]))
      .digest('hex');
    const hit = options.cache?.get(key);
    if (hit) {
      const cachedResponse = hit.value;
      return {
        candidates: cachedResponse.candidates.map((candidate) => ({ ...candidate, queryIndex: request.queryIndex })),
        diagnostics: { ...cachedResponse.diagnostics, latencyMs: 0, cached: true }
      };
    }

    let result = await attempt(request, timeRange, signal, deadline);

    if (!result.ok && result.retryable) {
      let waitMs = result.waitMs;
      if (waitMs !== undefined && waitMs > RETRY_AFTER_CAP_MS) {
        waitMs = undefined; // Retry-After beyond the cap: do not wait, do not retry
      } else {
        waitMs ??= Math.round(RETRY_BASE_MS * (0.5 + random()));
        if (deadline - Date.now() >= waitMs + 1_000) {
          await sleep(waitMs, signal);
          const retried = await attempt(request, timeRange, signal, deadline);
          // A retry the engine limits do not allow keeps the original failure.
          if (retried.ok || !retried.gated) {
            result = retried;
          }
        }
      }
    }

    if (!result.ok) {
      throw result.error;
    }

    const parsed = withSkipped(parseResults(result.body, request, timeRange, now(), started, described?.info.version), result.skipped);
    // Only answers with results are cached, so an engine outage never pins an empty answer. An answer
    // that left engines out (quota or spacing) is not cached either: they may be available again soon.
    if (options.cache && parsed.candidates.length > 0 && result.skipped.length === 0) {
      options.cache.set(key, parsed, request.freshness || request.category === 'news' ? SEARXNG_FRESH_CACHE_TTL_MS : undefined);
    }

    return parsed;
  }

  async function probe(signal: AbortSignal): Promise<ProbeResult> {
    const combined = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
    try {
      const health = await fetchFn(url('/healthz'), { method: 'GET', headers, redirect: 'error', signal: combined });
      await discardResponse(health);
      if (health.status !== 200) {
        return { kind: 'misconfigured', reason: 'unexpected_response' };
      }

      const response = await fetchFn(url('/search'), {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ format: 'json' }),
        redirect: 'error',
        signal: combined
      });

      if (response.status === 403) {
        await discardResponse(response);
        return { kind: 'misconfigured', reason: 'json_disabled' };
      }

      if (response.status !== 400) {
        await discardResponse(response);
        return { kind: 'misconfigured', reason: 'unexpected_response' };
      }

      try {
        const body = JSON.parse(await readBodyCapped(response, 64 * 1024)) as unknown;
        if (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
          return { kind: 'ready' };
        }
      } catch {
        // fall through
      }

      return { kind: 'misconfigured', reason: 'unexpected_response' };
    } catch (error) {
      if (combined.aborted || isAbortLike(error)) {
        return { kind: 'unavailable', reason: 'timeout' };
      }

      if (/redirect/i.test(errorMessages(error))) {
        return { kind: 'misconfigured', reason: 'unexpected_response' };
      }

      return { kind: 'unavailable', reason: 'unreachable' };
    }
  }

  return { name: 'searxng', search, probe, describe };
}

function parseResults(
  body: unknown,
  request: SearchRequest,
  timeRangeApplied: boolean,
  now: number,
  started: number,
  version: string | undefined
): SearchProviderResponse {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { results?: unknown }).results)) {
    throw new SearchProviderError('invalid_response', 'SearXNG response has no results array');
  }

  const raw = (body as { results: unknown[] }).results;
  const retrievedAt = new Date(now).toISOString();
  const candidates: SearchCandidate[] = [];
  const responded = new Set<string>();

  for (const item of raw) {
    if (candidates.length >= MAX_RESULTS) {
      break;
    }

    const parsed = resultSchema.safeParse(item);
    if (!parsed.success) {
      continue;
    }

    const result = parsed.data;
    const engines = (result.engines && result.engines.length > 0 ? result.engines : result.engine ? [result.engine] : []).slice(0, 20);
    const positions = (result.positions ?? []).filter((p) => Number.isInteger(p) && p > 0).slice(0, 20);
    for (const engine of engines) {
      responded.add(engine);
    }

    candidates.push({
      url: result.url,
      title: cut(result.title, MAX_TITLE),
      snippet: cut(result.content ?? '', MAX_SNIPPET),
      engines,
      positions,
      ...(toIsoDate(result.publishedDate, now) ? { publishedAt: toIsoDate(result.publishedDate, now) } : {}),
      category: result.category ?? request.category,
      queryIndex: request.queryIndex,
      provider: 'searxng',
      retrievedAt
    });
  }

  // Infoboxes (Wikipedia/Wikidata) become ordinary candidates when they carry an http(s) article URL
  // that no result already has; they rank like any other candidate afterwards.
  const infoboxesRaw = (body as { infoboxes?: unknown }).infoboxes;
  if (Array.isArray(infoboxesRaw)) {
    const seen = new Set(candidates.map((candidate) => candidate.url));
    for (const item of infoboxesRaw) {
      if (candidates.length >= MAX_RESULTS) {
        break;
      }

      const parsed = infoboxSchema.safeParse(item);
      if (!parsed.success) {
        continue;
      }

      const box = parsed.data;
      const url = [box.id, ...(box.urls ?? []).map((link) => link.url)].find(
        (value): value is string => typeof value === 'string' && /^https?:\/\//i.test(value)
      );
      if (!url || seen.has(url)) {
        continue;
      }

      seen.add(url);
      const engines = (box.engines && box.engines.length > 0 ? box.engines : box.engine ? [box.engine] : []).slice(0, 20);
      for (const engine of engines) {
        responded.add(engine);
      }

      candidates.push({
        url,
        title: cut(box.infobox, MAX_TITLE),
        snippet: cut(box.content ?? '', MAX_SNIPPET),
        engines,
        positions: [1],
        category: request.category,
        queryIndex: request.queryIndex,
        provider: 'searxng',
        retrievedAt
      });
    }
  }

  const unresponsiveRaw = (body as { unresponsive_engines?: unknown }).unresponsive_engines;
  const enginesUnresponsive: { engine: string; reason: EngineFailureReason }[] = [];
  if (Array.isArray(unresponsiveRaw)) {
    for (const pair of unresponsiveRaw) {
      if (Array.isArray(pair) && typeof pair[0] === 'string') {
        enginesUnresponsive.push({ engine: cut(pair[0], 60), reason: mapEngineReason(String(pair[1] ?? '')) });
      }
    }
  }

  return {
    candidates,
    diagnostics: {
      provider: 'searxng',
      ...(version ? { version } : {}),
      enginesResponded: [...responded],
      enginesUnresponsive,
      latencyMs: Math.max(0, now - started),
      timeRangeApplied
    }
  };
}

function withSkipped(response: SearchProviderResponse, skipped: readonly SkippedEngine[]): SearchProviderResponse {
  if (skipped.length === 0) {
    return response;
  }

  return {
    ...response,
    diagnostics: { ...response.diagnostics, enginesSkipped: skipped.map((entry) => ({ engine: cut(entry.engine, 60), reason: entry.reason })) }
  };
}

export function mapEngineReason(message: string): EngineFailureReason {
  const text = message.replace(/^Suspended:\s*/i, '').toLowerCase();
  if (text.includes('access denied')) return 'access_denied';
  if (text.includes('captcha')) return 'captcha';
  if (text.includes('too many requests')) return 'rate_limited';
  if (text.includes('timeout')) return 'timeout';
  if (text.includes('http connection error')) return 'connection_error';
  if (text.includes('http error')) return 'http_error';
  if (text.includes('parsing error')) return 'parse_error';
  if (text.includes('unexpected crash')) return 'crash';
  return 'other';
}
