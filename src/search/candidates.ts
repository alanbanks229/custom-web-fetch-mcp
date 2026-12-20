import net from 'node:net';

import { tokenize } from './lexical.js';
import { CANDIDATE_POOL_MAX } from './limits.js';
import type { SearchCandidate } from './types.js';
import { DEFAULT_TUNING, tuning } from './tuning.js';

/**
 * Candidate handling (docs/web-search/05-retrieval-and-ranking.md#candidates): URL policy,
 * normalisation, dedupe, domain filters and Reciprocal Rank Fusion. Pure functions.
 */

export interface CandidatePolicy {
  accept(url: URL): boolean;
}

export interface RankedCandidate extends SearchCandidate {
  readonly key: string; // dedupe key
  readonly host: string; // hostname without leading "www."
  readonly rrf: number;
  readonly fetchable: boolean; // false for non-text extensions
  readonly skipReason?: 'unsupported_type';
  readonly bestPosition: number;
}

export const MAX_CANDIDATES = CANDIDATE_POOL_MAX;
const MAX_URL_LENGTH = 4096;
const RRF_K = 60;
const PRIMARY_WEIGHT = 1.0;
const MAX_EXCERPTS = 6;

const INTERNAL_SUFFIXES = ['.local', '.internal', '.localhost', '.lan', '.home.arpa'];
const TRACKING_PARAMS = new Set([
  'gclid', 'fbclid', 'msclkid', 'mc_cid', 'mc_eid', 'igshid', 'ref_src', 'srsltid',
  '_hsenc', '_hsmi', 'yclid', 'dclid', 'gbraid', 'wbraid'
]);
const NON_TEXT_EXTENSIONS = new Set([
  'pdf', 'zip', 'gz', 'tgz', 'tar', 'bz2', 'xz', '7z', 'rar', 'exe', 'msi', 'dmg', 'pkg', 'deb', 'rpm', 'apk', 'iso', 'bin',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'epub',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'tif', 'tiff', 'heic', 'avif',
  'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'mp4', 'm4v', 'mov', 'avi', 'mkv', 'webm', 'wmv', 'flv'
]);

const DEFAULT_PORT: Record<string, string> = { 'http:': '80', 'https:': '443' };

/** Production policy. Stricter than web_fetch on purpose: search results are chosen by third parties. */
export const defaultCandidatePolicy: CandidatePolicy = {
  accept(url: URL): boolean {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    if (url.href.length > MAX_URL_LENGTH) return false;
    if (url.port && url.port !== DEFAULT_PORT[url.protocol]) return false;

    const host = url.hostname.toLowerCase();
    if (host.startsWith('[') || net.isIP(host)) return false;
    if (!host.includes('.') || host.endsWith('.')) return false;
    if (INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
    return true;
  }
};

export function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^www\./, '');
}

/** Strip fragment and tracking parameters. */
export function normaliseUrl(url: URL): URL {
  const copy = new URL(url.href);
  copy.hash = '';
  for (const name of [...copy.searchParams.keys()]) {
    if (name.toLowerCase().startsWith('utm_') || TRACKING_PARAMS.has(name.toLowerCase())) {
      copy.searchParams.delete(name);
    }
  }

  return copy;
}

/** Hostname without "www." + path without trailing slash + remaining parameters sorted by name. Scheme excluded. */
export function dedupeKey(url: URL): string {
  const path = url.pathname.replace(/\/+$/, '');
  const params = [...url.searchParams.entries()].sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a < b ? -1 : 1));
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : '';
  return `${hostOf(url)}${path}${query}`;
}

export function hostMatches(host: string, entries: readonly string[]): boolean {
  return entries.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

function isNonText(url: URL): boolean {
  const last = url.pathname.split('/').pop() ?? '';
  const dot = last.lastIndexOf('.');
  return dot > 0 && NON_TEXT_EXTENSIONS.has(last.slice(dot + 1).toLowerCase());
}

interface Accumulator {
  url: URL;
  key: string;
  host: string;
  title: string;
  snippet: string;
  engines: Set<string>;
  positions: number[];
  publishedAt?: string;
  category: string;
  queryIndex: number;
  excerpts: string[];
  provider?: string;
  retrievedAt?: string;
  requestId?: string;
  rrf: number;
  bestPosition: number;
}

export function rankCandidates(
  responses: readonly (readonly SearchCandidate[])[],
  options: {
    includeDomains: readonly string[];
    excludeDomains: readonly string[];
    policy?: CandidatePolicy;
    limit?: number;
  }
): { ranked: RankedCandidate[]; counts: { received: number; rejectedByPolicy: number; merged: number; filtered: number } } {
  const policy = options.policy ?? defaultCandidatePolicy;
  const limit = options.limit ?? MAX_CANDIDATES;
  const byKey = new Map<string, Accumulator>();
  let received = 0;
  let rejectedByPolicy = 0;
  let merged = 0;

  responses.forEach((candidates, queryIndex) => {
    const weight = queryIndex === 0 ? PRIMARY_WEIGHT : tuning().alternateWeight;
    for (const candidate of candidates) {
      received += 1;
      let parsed: URL;
      try {
        parsed = new URL(candidate.url);
      } catch {
        rejectedByPolicy += 1;
        continue;
      }

      if (!policy.accept(parsed)) {
        rejectedByPolicy += 1;
        continue;
      }

      const url = normaliseUrl(parsed);
      const key = dedupeKey(url);
      const positions = candidate.positions.filter((p) => Number.isInteger(p) && p > 0);
      const providerWeight = typeof candidate.rankWeight === 'number' && candidate.rankWeight > 0 && candidate.rankWeight <= 1 ? candidate.rankWeight : 1;
      const contribution = weight * providerWeight * positions.reduce((sum, p) => sum + 1 / (RRF_K + p), 0);
      const best = positions.length ? Math.min(...positions) : Number.MAX_SAFE_INTEGER;
      const existing = byKey.get(key);

      if (!existing) {
        byKey.set(key, {
          url,
          key,
          host: hostOf(url),
          title: candidate.title,
          snippet: candidate.snippet,
          engines: new Set(candidate.engines),
          positions: [...positions],
          publishedAt: candidate.publishedAt,
          category: candidate.category,
          queryIndex: candidate.queryIndex,
          excerpts: [...(candidate.excerpts ?? [])].slice(0, MAX_EXCERPTS),
          provider: candidate.provider,
          retrievedAt: candidate.retrievedAt,
          requestId: candidate.requestId,
          rrf: contribution,
          bestPosition: best
        });
        continue;
      }

      merged += 1;
      for (const engine of candidate.engines) existing.engines.add(engine);
      existing.positions.push(...positions);
      existing.rrf += contribution;
      existing.bestPosition = Math.min(existing.bestPosition, best);
      if (candidate.snippet.length > existing.snippet.length) existing.snippet = candidate.snippet;
      if (!existing.title && candidate.title) existing.title = candidate.title;
      if (candidate.publishedAt && (!existing.publishedAt || candidate.publishedAt < existing.publishedAt)) {
        existing.publishedAt = candidate.publishedAt;
      }
      for (const excerpt of candidate.excerpts ?? []) {
        if (existing.excerpts.length < MAX_EXCERPTS && !existing.excerpts.includes(excerpt)) existing.excerpts.push(excerpt);
      }
      if (url.protocol === 'https:' && existing.url.protocol === 'http:') existing.url = url;
    }
  });

  const include = options.includeDomains;
  const exclude = options.excludeDomains;
  let filtered = 0;
  const kept: Accumulator[] = [];
  for (const entry of byKey.values()) {
    if ((include.length > 0 && !hostMatches(entry.host, include)) || hostMatches(entry.host, exclude)) {
      filtered += 1;
      continue;
    }

    kept.push(entry);
  }

  kept.sort((a, b) => b.rrf - a.rrf || a.bestPosition - b.bestPosition || (a.url.href < b.url.href ? -1 : a.url.href > b.url.href ? 1 : 0));

  const ranked = kept.slice(0, limit).map((entry): RankedCandidate => {
    const fetchable = !isNonText(entry.url);
    return {
      url: entry.url.href,
      title: entry.title,
      snippet: entry.snippet,
      engines: [...entry.engines],
      positions: entry.positions,
      ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
      category: entry.category,
      queryIndex: entry.queryIndex,
      ...(entry.excerpts.length ? { excerpts: entry.excerpts } : {}),
      ...(entry.provider ? { provider: entry.provider } : {}),
      ...(entry.retrievedAt ? { retrievedAt: entry.retrievedAt } : {}),
      ...(entry.requestId ? { requestId: entry.requestId } : {}),
      key: entry.key,
      host: entry.host,
      rrf: entry.rrf,
      bestPosition: entry.bestPosition,
      fetchable,
      ...(fetchable ? {} : { skipReason: 'unsupported_type' as const })
    };
  });

  return { ranked, counts: { received, rejectedByPolicy, merged, filtered } };
}

// ── Page selection (05 — Page selection) ──────────────────────────────────────────────────────

/** Distinct query terms (lexical tokenizer, query stopwords removed), in first-seen order. */
export function queryTerms(query: string): string[] {
  return [...new Set(tokenize(query, { query: true }))];
}

/** Share (0..1) of `terms` found in the lexical tokens of `text`; 0 when there are no terms. */
export function termCoverage(terms: readonly string[], text: string): number {
  if (terms.length === 0) return 0;
  const tokens = new Set(tokenize(text));
  return terms.filter((term) => tokens.has(term)).length / terms.length;
}

/** Relevance prior for page selection (05 — Page selection). Switched off for evaluation in M6-T5. */
export const OVERLAP_FACTOR_ENABLED = DEFAULT_TUNING.overlap;

/** 0.75 + 0.5 × (share of distinct query terms found in the tokens of title + snippet): 0.75..1.25. */
export function overlapFactor(terms: readonly string[], candidate: Pick<SearchCandidate, 'title' | 'snippet'>): number {
  return 0.75 + 0.5 * termCoverage(terms, `${candidate.title}\n${candidate.snippet}`);
}

/** Excerpt-aware selection thresholds (amendment 2026-12-16; evaluated in M6-T5). */
export const EXCERPT_SUFFICIENT_CHARS = 400;
export const EXCERPT_SUFFICIENT_COVERAGE = 0.5;

export function excerptsSufficient(candidate: RankedCandidate, terms: readonly string[]): boolean {
  const excerpts = candidate.excerpts ?? [];
  const text = excerpts.join('\n');
  return text.length >= EXCERPT_SUFFICIENT_CHARS && termCoverage(terms, text) >= EXCERPT_SUFFICIENT_COVERAGE;
}

/** Host fetchability memory (M6-T2). Returns 0.3 for a host that refused or was thin twice recently, else 1. */
export interface HostMemory {
  factor(host: string): number;
}

/** Negative URL cache (M6-T2): the cached failure reason for a dedupe key, if any. */
export interface NegativeCache {
  get(key: string): string | undefined;
}

export interface SelectorOptions {
  /** Hostname diversity (hostFactor). False when includeDomains is set. */
  readonly diversity: boolean;
  /** Distinct query terms from `queryTerms(primaryQuery)`. */
  readonly queryTerms?: readonly string[];
  /** overlapFactor on or off (neutral 1.0); defaults to OVERLAP_FACTOR_ENABLED. */
  readonly overlap?: boolean;
  readonly hostMemory?: HostMemory;
  readonly negativeCache?: NegativeCache;
  /** Balanced mode only: skip candidates whose provider excerpts suffice. */
  readonly excerptAware?: { readonly freshness: boolean };
}

export interface Selector {
  /** The next page to fetch, or undefined when no eligible candidate is left. */
  next(): RankedCandidate | undefined;
  /** Not fetched because their provider excerpts suffice (listed as `provider_excerpt`). */
  readonly excerptOnly: readonly RankedCandidate[];
  /** Not fetched because the negative cache holds a recent failure for them. */
  readonly cachedFailures: readonly { readonly candidate: RankedCandidate; readonly failure: string }[];
  /** Candidates the selector may offer in total (fetchable, not skipped). */
  readonly eligible: number;
}


export function createSelector(ranked: readonly RankedCandidate[], options: SelectorOptions): Selector {
  const terms = options.queryTerms ?? [];
  const useOverlap = options.overlap ?? tuning().overlap;
  const hostFactors = tuning().hostFactors;
  const excerptOnly: RankedCandidate[] = [];
  const cachedFailures: { candidate: RankedCandidate; failure: string }[] = [];
  const pool: { candidate: RankedCandidate; prior: number }[] = [];

  ranked.forEach((candidate, index) => {
    if (!candidate.fetchable) return;
    const cached = options.negativeCache?.get(candidate.key);
    if (cached) {
      cachedFailures.push({ candidate, failure: cached });
      return;
    }

    if (
      options.excerptAware &&
      index !== 0 && // the top-ranked source is always fetched
      !(options.excerptAware.freshness && !candidate.publishedAt) && // freshness: undated candidates are fetched
      excerptsSufficient(candidate, terms)
    ) {
      excerptOnly.push(candidate);
      return;
    }

    const overlap = useOverlap ? overlapFactor(terms, candidate) : 1;
    const memoryFactor = options.hostMemory?.factor(candidate.host) ?? 1;
    pool.push({ candidate, prior: candidate.rrf * overlap * memoryFactor });
  });

  const eligible = pool.length;
  const perHost = new Map<string, number>();

  return {
    excerptOnly,
    cachedFailures,
    eligible,
    next() {
      let best = -1;
      let bestScore = -Infinity;
      pool.forEach((entry, index) => {
        const count = perHost.get(entry.candidate.host) ?? 0;
        const hostFactor = options.diversity ? hostFactors[Math.min(count, hostFactors.length - 1)] : 1;
        const score = entry.prior * hostFactor;
        if (score > bestScore) {
          bestScore = score;
          best = index; // strict ">" keeps the earlier (better-ranked) candidate on ties
        }
      });
      if (best < 0) return undefined;
      const [{ candidate }] = pool.splice(best, 1);
      perHost.set(candidate.host, (perHost.get(candidate.host) ?? 0) + 1);
      return candidate;
    }
  };
}
