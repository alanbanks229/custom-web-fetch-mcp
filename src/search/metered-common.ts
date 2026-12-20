import * as z from 'zod/v4';

import { cut, toIsoDate } from './http.js';
import { PROVIDER_RESULTS_PER_RESPONSE, PROVIDER_SNIPPET_CHARS, PROVIDER_TITLE_CHARS } from './limits.js';
import type { Meter, MeteredResponse } from './meter.js';
import type { Freshness, ProbeResult, SearchCandidate, SearchProviderResponse, SearchRequest } from './types.js';

/** Shared parsing for the metered adapters. They never send requests themselves (meter.ts does). */

export const MAX_TITLE = PROVIDER_TITLE_CHARS;
export const MAX_SNIPPET = PROVIDER_SNIPPET_CHARS;
export const MAX_EXCERPT_CHARS = 2_000;
export const MAX_EXCERPTS = 5;

const FRESHNESS_DAYS: Readonly<Record<Freshness, number>> = { day: 1, week: 7, month: 31, year: 366 };

export function freshnessStart(freshness: Freshness, now: number): string {
  return new Date(now - FRESHNESS_DAYS[freshness] * 24 * 60 * 60 * 1000).toISOString();
}

export interface RawResult {
  readonly url: string;
  readonly title?: string | null;
  readonly snippet?: string | null;
  readonly excerpts?: readonly string[];
  readonly publishedDate?: unknown;
}

export function toCandidates(
  provider: string,
  results: readonly RawResult[],
  request: SearchRequest,
  now: number,
  requestId?: string
): SearchCandidate[] {
  const retrievedAt = new Date(now).toISOString();
  // The same per-response cap as SearXNG (02 — Limits), whatever a provider returns.
  return results.slice(0, PROVIDER_RESULTS_PER_RESPONSE).map((result, index) => {
    const excerpts = (result.excerpts ?? [])
      .filter((text) => typeof text === 'string' && text.trim())
      .slice(0, MAX_EXCERPTS)
      .map((text) => cut(text, MAX_EXCERPT_CHARS));
    const snippet = cut(result.snippet?.trim() || excerpts[0] || '', MAX_SNIPPET);
    const publishedAt = toIsoDate(result.publishedDate, now);
    return {
      url: result.url,
      title: cut(result.title?.trim() || result.url, MAX_TITLE),
      snippet,
      engines: [provider],
      positions: [index + 1],
      ...(publishedAt ? { publishedAt } : {}),
      category: request.category,
      queryIndex: request.queryIndex,
      ...(excerpts.length ? { excerpts } : {}),
      provider,
      retrievedAt,
      ...(requestId ? { requestId } : {})
    };
  });
}

export function meteredResponse(
  provider: string,
  candidates: SearchCandidate[],
  metered: MeteredResponse,
  started: number,
  now: number,
  timeRangeApplied: boolean
): SearchProviderResponse {
  return {
    candidates,
    diagnostics: {
      provider,
      enginesResponded: candidates.length ? [provider] : [],
      enginesUnresponsive: [],
      latencyMs: Math.max(0, now - started),
      timeRangeApplied,
      ...(metered.requestId ? { requestId: metered.requestId } : {})
    },
    usage: { unit: metered.unit, charged: metered.charged, remaining: metered.remaining }
  };
}

/** Network-free: a metered provider is "ready" when the meter says it is usable. */
export function meteredProbe(meter: Meter, provider: 'brave' | 'exa' | 'tavily'): ProbeResult {
  return meter.usable(provider).usable ? { kind: 'ready' } : { kind: 'unavailable', reason: 'unreachable' };
}

export const resultArray = <T extends z.ZodType>(item: T) => z.array(z.unknown()).transform((items) =>
  items.flatMap((entry) => {
    const parsed = item.safeParse(entry);
    return parsed.success ? [parsed.data as z.output<T>] : [];
  })
);
