import net from 'node:net';

import { CANDIDATE_POOL_MAX } from './limits.js';
import type { SearchCandidate } from './types.js';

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
const ALTERNATE_WEIGHT = 0.8;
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
    const weight = queryIndex === 0 ? PRIMARY_WEIGHT : ALTERNATE_WEIGHT;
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
      const contribution = weight * positions.reduce((sum, p) => sum + 1 / (RRF_K + p), 0);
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
