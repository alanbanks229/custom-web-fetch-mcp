import { createHash } from 'node:crypto';

import type { SearchCategory, SearchRequest } from './types.js';

/**
 * Pure query handling (docs/web-search/05-retrieval-and-ranking.md#query-handling).
 * No automatic rewriting (ADR-13): the calling model is the query planner.
 */

/**
 * Steps 1–2: Unicode NFKC, control characters → spaces, collapse whitespace, trim; then neutralise
 * SearXNG command syntax in every token (`!!bang`, `!engine`, `:lang`, `<digits`). Returns '' if nothing remains.
 */
export function normaliseQuery(raw: string): string {
  const cleaned = raw
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return '';
  }

  return cleaned
    .split(' ')
    .map(neutraliseToken)
    .filter((token) => token.length > 0)
    .join(' ');
}

function neutraliseToken(token: string): string {
  let value = token.replace(/^!+/, '');
  if (/^:[A-Za-z-]{2,}$/.test(value)) {
    value = value.slice(1);
  }

  if (/^<\d+$/.test(value)) {
    value = value.slice(1);
  }

  return value;
}

/** Lower-case, strip a leading "www.", dedupe, keep order. */
export function normaliseDomains(list?: readonly string[]): string[] {
  if (!list) {
    return [];
  }

  const out: string[] = [];
  for (const entry of list) {
    const value = entry.trim().toLowerCase().replace(/^www\./, '');
    if (value && !out.includes(value)) {
      out.push(value);
    }
  }

  return out;
}

export interface QueryPlanInput {
  readonly query: string;
  readonly alternateQueries?: readonly string[];
}

/**
 * Primary first; alternates normalised, deduped case-insensitively against the primary and each other,
 * then cut to the mode's limit. `ignoredAlternates` counts alternates dropped by the limit.
 */
export function planQueries(
  input: QueryPlanInput,
  modeAlternateLimit: number
): { queries: string[]; ignoredAlternates: number } {
  const primary = normaliseQuery(input.query);
  const queries = [primary];
  const seen = new Set([primary.toLowerCase()]);
  const alternates: string[] = [];

  for (const raw of input.alternateQueries ?? []) {
    const alternate = normaliseQuery(raw);
    const key = alternate.toLowerCase();
    if (!alternate || seen.has(key)) {
      continue;
    }

    seen.add(key);
    alternates.push(alternate);
  }

  const kept = alternates.slice(0, Math.max(0, modeAlternateLimit));
  return { queries: [...queries, ...kept], ignoredAlternates: alternates.length - kept.length };
}

/** Appends site: terms, only for category general (other categories use API engines that ignore them). */
export function withSiteFilter(query: string, includeDomains: readonly string[], category: SearchCategory): string {
  if (category !== 'general' || includeDomains.length === 0) {
    return query;
  }

  if (includeDomains.length === 1) {
    return `${query} site:${includeDomains[0]}`;
  }

  return `${query} (${includeDomains.map((domain) => `site:${domain}`).join(' OR ')})`;
}

/** SHA-256 hex of the lower-cased, whitespace-collapsed query plus category, language and freshness. */
export function providerCacheKey(request: Pick<SearchRequest, 'query' | 'category' | 'language' | 'freshness'>): string {
  const query = request.query.toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha256')
    .update(JSON.stringify([query, request.category, request.language ?? '', request.freshness ?? '']))
    .digest('hex');
}
