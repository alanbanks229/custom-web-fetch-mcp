import type { WebSearchResult, WebSearchSource } from '../src/search/contract.js';
import { measure } from '../src/search/budget.js';
import type { EvalTask, Facet } from './common.js';
import { freshnessShare, matchesExpectedSource } from './metrics.js';

/**
 * Rubric, citation and budget measures of the evaluation harness (G4 amendment 2026-12-19). Pure; no I/O.
 *
 * Rubric measures apply to tasks with `facets` (both sets). They read what the caller is shown: the
 * presented evidence passages (variant A: each listed source's title and snippet) and the sources those
 * passages cite (variant A: the listed sources).
 */

// ── Hosts, registrable domains and source types ──────────────────────────────────────────────

/** Lower-cased hostname without a leading "www.", or undefined for an unparsable URL. */
export function hostOfUrl(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return undefined;
  }
}

/**
 * Multi-label public suffixes this harness recognises (a small, documented subset of the Public Suffix
 * List; no dependency is added for it). A host under one of these keeps three labels, any other host
 * keeps its last two.
 */
export const MULTI_LABEL_SUFFIXES: ReadonlySet<string> = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp',
  'co.nz', 'org.nz', 'com.br', 'com.cn', 'com.tw', 'com.hk', 'co.kr', 'co.in', 'co.za', 'com.sg', 'com.mx',
  'github.io', 'gitlab.io', 'pages.dev', 'vercel.app', 'netlify.app', 'herokuapp.com', 'blogspot.com', 'readthedocs.io'
]);

/** Registrable domain ("eTLD+1") by the table above; IP literals and single labels are returned as they are. */
export function registrableDomain(host: string): string {
  const value = host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (/^[\d.]+$/.test(value) || value.includes(':')) return value;
  const labels = value.split('.');
  if (labels.length <= 2) return value;
  const lastTwo = labels.slice(-2).join('.');
  return MULTI_LABEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

export type RubricSourceType = 'primary' | 'community' | 'blog' | 'other';
export const RUBRIC_SOURCE_TYPES: readonly RubricSourceType[] = ['primary', 'community', 'blog', 'other'];

/**
 * Known community and blog hosts (the host or any subdomain). A task's own `sourceMix.primaryDomains`
 * take precedence: e.g. news.ycombinator.com is primary for a task that lists it.
 */
export const COMMUNITY_HOSTS: Readonly<Record<string, 'community' | 'blog'>> = {
  'news.ycombinator.com': 'community',
  'reddit.com': 'community',
  'stackoverflow.com': 'community',
  'stackexchange.com': 'community',
  'lobste.rs': 'community',
  'dev.to': 'blog',
  'medium.com': 'blog'
};

function hostUnder(host: string, entry: string): boolean {
  return host === entry || host.endsWith(`.${entry}`);
}

/** Whether `url` is under one of the primary domains ("host" or "host/path-prefix"; subdomains included). */
export function isPrimarySource(url: string, primaryDomains: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = parsed.pathname.toLowerCase();
  return primaryDomains.some((domain) => {
    const entry = domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
    const slash = entry.indexOf('/');
    const entryHost = slash < 0 ? entry : entry.slice(0, slash);
    const prefix = slash < 0 ? '' : entry.slice(slash).replace(/\/+$/, '');
    if (!hostUnder(host, entryHost)) return false;
    return !prefix || pathname === prefix || pathname.startsWith(`${prefix}/`);
  });
}

export function sourceType(url: string, primaryDomains: readonly string[]): RubricSourceType {
  if (isPrimarySource(url, primaryDomains)) return 'primary';
  const host = hostOfUrl(url);
  if (!host) return 'other';
  for (const [entry, type] of Object.entries(COMMUNITY_HOSTS)) if (hostUnder(host, entry)) return type;
  return 'other';
}

// ── What a variant presents ─────────────────────────────────────────────────────────────────

export interface PresentedSource {
  readonly url: string;
  readonly publishedAt?: string;
}

/**
 * The passages and evidence sources a result presents. `snippetsOnly` (variant A): every listed
 * source's title and snippet, and every listed source. Otherwise: the evidence texts by rank and the
 * distinct sources they cite.
 */
export function presented(result: WebSearchResult, snippetsOnly: boolean): { texts: string[]; sources: PresentedSource[] } {
  const pick = (source: WebSearchSource): PresentedSource => ({ url: source.url, ...(source.publishedAt ? { publishedAt: source.publishedAt } : {}) });
  if (snippetsOnly) {
    return { texts: result.sources.map((source) => `${source.title}\n${source.snippet ?? ''}`), sources: result.sources.map(pick) };
  }

  const cited = new Set(result.evidence.map((item) => item.source));
  const texts = result.evidence
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.rank - b.item.rank || a.index - b.index)
    .map(({ item }) => item.text);
  return { texts, sources: result.sources.filter((source) => cited.has(source.id)).map(pick) };
}

// ── Rubric ──────────────────────────────────────────────────────────────────────────────────

export interface RubricMetrics {
  readonly facets: number;
  readonly facetsCovered: number;
  /** facetsCovered / facets. */
  readonly facetCoverage: number;
  /** Tasks with `sides` only: how many of the two positions appear (0, 1 or 2). */
  readonly sidesPresent?: number;
  /** Distinct registrable domains among the evidence sources. */
  readonly domains: number;
  /** Distinct source types (primary, community, blog, other) among the evidence sources. */
  readonly sourceTypes: number;
  readonly typeCounts: Readonly<Record<RubricSourceType, number>>;
  /** Tasks with `windowDays` only: share of dated evidence sources dated inside the window; null when none is dated. */
  readonly freshness?: number | null;
  /** Evidence sources under a primary domain ÷ evidence sources; null when there is none. */
  readonly primaryShare: number | null;
  /** Estimated tokens ÷ covered facets; null when no facet is covered. */
  readonly tokensPerFacet: number | null;
}

export function facetCovered(facet: Facet, texts: readonly string[]): boolean {
  return facet.patterns.some((pattern) => {
    const regex = new RegExp(pattern, 'i');
    return texts.some((text) => regex.test(text));
  });
}

/** Undefined for a task without facets. */
export function rubricMetrics(
  task: EvalTask,
  shown: { readonly texts: readonly string[]; readonly sources: readonly PresentedSource[] },
  estimatedTokens: number,
  asOf: Date
): RubricMetrics | undefined {
  if (!task.facets || task.facets.length === 0) return undefined;
  const covered = task.facets.filter((facet) => facetCovered(facet, shown.texts)).length;
  const primaryDomains = task.sourceMix?.primaryDomains ?? [];
  const urls = [...new Set(shown.sources.map((source) => source.url))];
  const domains = new Set(urls.map(hostOfUrl).filter((host): host is string => !!host).map(registrableDomain));
  const typeCounts: Record<RubricSourceType, number> = { primary: 0, community: 0, blog: 0, other: 0 };
  for (const url of urls) typeCounts[sourceType(url, primaryDomains)] += 1;
  const dated = shown.sources.filter((source) => !!source.publishedAt).map((source) => source.publishedAt);
  return {
    facets: task.facets.length,
    facetsCovered: covered,
    facetCoverage: covered / task.facets.length,
    ...(task.sides ? { sidesPresent: task.sides.filter((side) => facetCovered(side, shown.texts)).length } : {}),
    domains: domains.size,
    sourceTypes: RUBRIC_SOURCE_TYPES.filter((type) => typeCounts[type] > 0).length,
    typeCounts,
    ...(task.windowDays ? { freshness: freshnessShare(dated, asOf, task.windowDays) ?? null } : {}),
    primaryShare: urls.length === 0 ? null : typeCounts.primary / urls.length,
    tokensPerFacet: covered === 0 ? null : estimatedTokens / covered
  };
}

/** Navigational tasks: the expected source is among the sources the result lists. Undefined for other tasks. */
export function navigationalSuccess(task: EvalTask, result: WebSearchResult): boolean | undefined {
  if (!task.navigational) return undefined;
  return result.sources.some((source) => matchesExpectedSource(source.url, task.expectSources) || (source.requestedUrl !== undefined && matchesExpectedSource(source.requestedUrl, task.expectSources)));
}

// ── Citation accuracy ───────────────────────────────────────────────────────────────────────

export function normaliseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export interface CitationViolation {
  /** Evidence id (e.g. "S2.p14"); never page text. */
  readonly evidence: string;
  readonly kind: string;
  /** "no_text": nothing to compare with; "not_verbatim": absent; "blocks_in_order": every block is there, in order, but not contiguously. */
  readonly reason: 'no_text' | 'not_verbatim' | 'blocks_in_order';
}

export interface CitationResult {
  readonly checked: number;
  readonly verbatim: number;
  readonly byKind: Readonly<Record<string, { readonly checked: number; readonly verbatim: number }>>;
  readonly violations: readonly CitationViolation[];
}

/**
 * Each evidence passage's text must occur verbatim (after whitespace normalisation) in the text it
 * cites: the converted page for a page passage, the provider excerpts for a provider excerpt, the
 * search snippet for a snippet. `citedText(source, kind)` returns that text, or undefined.
 */
export function checkCitations(
  result: WebSearchResult,
  citedText: (source: WebSearchSource, kind: string) => string | undefined
): CitationResult {
  const byId = new Map(result.sources.map((source) => [source.id, source]));
  const byKind: Record<string, { checked: number; verbatim: number }> = {};
  const violations: CitationViolation[] = [];
  let verbatim = 0;
  for (const item of result.evidence) {
    const counts = (byKind[item.kind] ??= { checked: 0, verbatim: 0 });
    counts.checked += 1;
    const source = byId.get(item.source);
    const cited = source ? citedText(source, item.kind) : undefined;
    if (cited === undefined) {
      violations.push({ evidence: item.id, kind: item.kind, reason: 'no_text' });
      continue;
    }

    const haystack = normaliseWhitespace(cited);
    if (haystack.includes(normaliseWhitespace(item.text))) {
      verbatim += 1;
      counts.verbatim += 1;
      continue;
    }

    violations.push({ evidence: item.id, kind: item.kind, reason: blocksInOrder(item.text, haystack) ? 'blocks_in_order' : 'not_verbatim' });
  }

  return { checked: result.evidence.length, verbatim, byKind, violations };
}

/** Diagnostic only: every blank-line-separated block of `text` occurs in `haystack`, in order. */
function blocksInOrder(text: string, haystack: string): boolean {
  let from = 0;
  for (const block of text.split(/\n\s*\n/).map(normaliseWhitespace).filter(Boolean)) {
    const at = haystack.indexOf(block, from);
    if (at < 0) return false;
    from = at + block.length;
  }

  return true;
}

// ── Token budget ────────────────────────────────────────────────────────────────────────────

export interface BudgetCheck {
  readonly limit: number;
  readonly estimated: number;
  /** The packed result re-measured with the production estimator. */
  readonly measured: number;
  readonly ok: boolean;
}

export function checkBudget(result: WebSearchResult, limit: number): BudgetCheck {
  const measured = measure(result);
  return { limit, estimated: result.budget.estimated, measured, ok: result.budget.estimated <= limit && measured <= limit };
}
