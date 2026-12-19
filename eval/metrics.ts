import { jaccard } from '../src/search/evidence.js';
import { tokenize } from '../src/search/lexical.js';

/**
 * Metric functions of docs/web-search/07-testing-and-benchmarks.md#metrics. Pure; no I/O.
 *
 * Ranked lists are given as binary relevance labels in rank order (`true` = answer-bearing).
 */

/** 1 / (1-based rank of the first relevant item), 0 when none is relevant. */
export function reciprocalRank(labels: readonly boolean[]): number {
  const index = labels.indexOf(true);
  return index < 0 ? 0 : 1 / (index + 1);
}

/** Mean of `reciprocalRank` over lists; 0 for no lists. */
export function meanReciprocalRank(lists: readonly (readonly boolean[])[]): number {
  return mean(lists.map(reciprocalRank));
}

/** Relevant items among the first k, divided by k (a short list is not padded in the numerator, k stays the divisor). */
export function precisionAtK(labels: readonly boolean[], k: number): number {
  if (k <= 0) return 0;
  return labels.slice(0, k).filter(Boolean).length / k;
}

/**
 * Binary nDCG@k: DCG = Σ_{i=1..k} rel_i / log2(i + 1); IDCG is the DCG of the ideal ordering with
 * `totalRelevant` relevant items (default: the relevant items in `labels`). 0 when nothing is relevant.
 */
export function ndcgAtK(labels: readonly boolean[], k: number, totalRelevant?: number): number {
  const dcg = labels.slice(0, k).reduce((sum, relevant, i) => sum + (relevant ? 1 / Math.log2(i + 2) : 0), 0);
  const ideal = Math.min(k, totalRelevant ?? labels.filter(Boolean).length);
  let idcg = 0;
  for (let i = 0; i < ideal; i += 1) idcg += 1 / Math.log2(i + 2);
  return idcg === 0 ? 0 : dcg / idcg;
}

/** Compiles answer patterns as case-insensitive regular expressions. */
export function compilePatterns(patterns: readonly string[]): RegExp[] {
  return patterns.map((pattern) => new RegExp(pattern, 'i'));
}

/** A passage is answer-bearing when any pattern matches it. */
export function isAnswerBearing(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * Answer-bearing passage recall for one task.
 * mode "any": at least one passage is answer-bearing;
 * mode "all": every pattern is matched by at least one passage (e.g. both sides of a comparison).
 */
export function hasAnswer(texts: readonly string[], patterns: readonly RegExp[], mode: 'any' | 'all' = 'any'): boolean {
  if (patterns.length === 0) return false;
  if (mode === 'all') return patterns.every((pattern) => texts.some((text) => pattern.test(text)));
  return texts.some((text) => isAnswerBearing(text, patterns));
}

/** Whether `url` matches an expected source (case-insensitive substring, scheme ignored). */
export function matchesExpectedSource(url: string, expectSources: readonly string[]): boolean {
  const value = url.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  return expectSources.some((expected) => value.includes(expected.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '')));
}

/** 1-based rank of the first expected source among `urls`, or undefined. */
export function firstExpectedSourceRank(urls: readonly string[], expectSources: readonly string[]): number | undefined {
  if (expectSources.length === 0) return undefined;
  const index = urls.findIndex((url) => matchesExpectedSource(url, expectSources));
  return index < 0 ? undefined : index + 1;
}

/** Share of unordered pairs whose token Jaccard is ≥ threshold (0 when there are fewer than two texts). */
export function duplicateRate(texts: readonly string[], threshold = 0.8): number {
  if (texts.length < 2) return 0;
  const sets = texts.map((text) => new Set(tokenize(text)));
  let pairs = 0;
  let duplicates = 0;
  for (let i = 0; i < sets.length; i += 1) {
    for (let j = i + 1; j < sets.length; j += 1) {
      pairs += 1;
      if (jaccard(sets[i], sets[j]) >= threshold) duplicates += 1;
    }
  }

  return duplicates / pairs;
}

/** Distinct hostnames (lower-cased, without "www.") among URLs; unparsable URLs are ignored. */
export function distinctHosts(urls: readonly string[]): number {
  const hosts = new Set<string>();
  for (const url of urls) {
    try {
      hosts.add(new URL(url).hostname.toLowerCase().replace(/^www\./, ''));
    } catch {
      // ignored
    }
  }

  return hosts.size;
}

export const FRESHNESS_WINDOW_DAYS: Readonly<Record<'day' | 'week' | 'month' | 'year', number>> = { day: 1, week: 7, month: 31, year: 366 };

/**
 * Share of sources with a stated date inside the window ending at `asOf`; sources without a date
 * count as outside. Undefined when there are no sources.
 */
export function freshnessShare(dates: readonly (string | undefined)[], asOf: Date, windowDays: number): number | undefined {
  if (dates.length === 0) return undefined;
  const from = asOf.getTime() - windowDays * 86_400_000;
  const inside = dates.filter((date) => {
    if (!date) return false;
    const at = Date.parse(date);
    return Number.isFinite(at) && at >= from && at <= asOf.getTime() + 86_400_000;
  }).length;
  return inside / dates.length;
}

/** Names of senses whose pattern matches any of the texts. */
export function sensesCovered(texts: readonly string[], senses: Readonly<Record<string, string>>): string[] {
  return Object.entries(senses)
    .filter(([, pattern]) => {
      const regex = new RegExp(pattern, 'i');
      return texts.some((text) => regex.test(text));
    })
    .map(([name]) => name);
}

/** Pages read ÷ pages attempted; undefined when nothing was attempted. */
export function fetchSuccessRate(read: number, attempted: number): number | undefined {
  return attempted > 0 ? read / attempted : undefined;
}

export function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}
