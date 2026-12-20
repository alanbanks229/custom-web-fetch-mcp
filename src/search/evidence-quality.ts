import { hostMatches, queryTerms, termCoverage, type RankedCandidate } from './candidates.js';
import { tokenize } from './lexical.js';
import type { IntentResult } from './intent.js';

/**
 * Evidence-quality sufficiency for provider routing (M6 routing amendment, owner-approved
 * 2026-12-20). Replaces "at least 3 candidates" as the rule for moving on to the next provider.
 *
 * A deterministic heuristic over what the provider returned (titles, snippets, provider excerpts and
 * hosts), before any page is read. It answers "is this result set plausibly good enough to stop
 * searching?", never "is it true?". It does not judge stance, so a result set that disagrees with
 * itself is not penalised.
 *
 * Components, over the top 8 candidates:
 * - relevance: share of the query's terms in a candidate's title, snippet and excerpts;
 * - authority: a small static table of host classes (official documentation and standards, registries
 *   and code hosts, scholarly sources, government and education), plus hosts named in includeDomains
 *   and hosts whose name is one of the query's terms (the vendor's own site);
 * - coverage: share of the query's terms found anywhere in the top results; for comparisons, every
 *   compared side present;
 * - diversity: distinct hosts among the relevant candidates.
 *
 * Keyword engines (SearXNG) are judged on relevance at face value. Semantic providers (Exa, Tavily,
 * Brave) return relevant results with fewer of the query's words, so their relevance bar is lower.
 *
 * Narrow queries (an error constant, an API or package name, an exact phrase, a specific document)
 * are sufficient with one strong, authoritative, highly relevant result: they are not penalised for
 * a lack of diversity.
 */

export type ProviderKind = 'keyword' | 'semantic';

export const QUALITY_TOP_N = 8;
export const RELEVANT_COVERAGE: Record<ProviderKind, number> = { keyword: 0.5, semantic: 0.25 };
export const STRONG_COVERAGE: Record<ProviderKind, number> = { keyword: 0.75, semantic: 0.5 };
export const SET_COVERAGE: Record<ProviderKind, number> = { keyword: 0.8, semantic: 0.5 };
export const MIN_CANDIDATES = 3;
export const MIN_RELEVANT = 2;
export const MIN_HOSTS = 2;
/** includeDomains keeps the earlier rule: one candidate is enough. */
export const MIN_WITH_INCLUDE = 1;

const AUTHORITATIVE_EXACT = [
  'developer.mozilla.org', 'nodejs.org', 'python.org', 'typescriptlang.org', 'rust-lang.org', 'go.dev', 'pkg.go.dev',
  'kubernetes.io', 'docker.com', 'postgresql.org', 'sqlite.org', 'redis.io', 'valkey.io', 'nginx.org', 'git-scm.com',
  'w3.org', 'whatwg.org', 'ietf.org', 'rfc-editor.org', 'iso.org', 'unicode.org', 'ecma-international.org',
  'npmjs.com', 'pypi.org', 'crates.io', 'rubygems.org', 'nuget.org', 'packagist.org', 'hub.docker.com',
  'github.com', 'gitlab.com', 'learn.microsoft.com', 'cloud.google.com', 'aws.amazon.com', 'apple.com',
  'arxiv.org', 'doi.org', 'acm.org', 'ieee.org', 'nature.com', 'science.org', 'sciencedirect.com', 'springer.com',
  'ncbi.nlm.nih.gov', 'pubmed.ncbi.nlm.nih.gov', 'openalex.org', 'semanticscholar.org', 'wikipedia.org',
  'sec.gov', 'federalreserve.gov', 'europa.eu', 'who.int', 'oecd.org', 'imf.org', 'worldbank.org'
];
const AUTHORITATIVE_PREFIX = /^(docs|developer|developers|devdocs|api|reference|learn|spec|specs|man)\./;
const AUTHORITATIVE_SUFFIX = /\.(gov|edu|mil|int|ac\.uk|gov\.uk|edu\.au)$/;

export interface QualityAssessment {
  readonly sufficient: boolean;
  /** Fixed identifiers only (never web text): why the set was judged insufficient. */
  readonly reasons: readonly string[];
  readonly relevant: number;
  readonly hosts: number;
  readonly coverage: number;
  readonly authoritative: number;
}

export interface QualityInput {
  readonly candidates: readonly RankedCandidate[];
  readonly query: string;
  readonly kind: ProviderKind;
  readonly intent: IntentResult;
  readonly includeDomains: readonly string[];
}

export function isAuthoritativeHost(host: string, terms: readonly string[] = [], includeDomains: readonly string[] = []): boolean {
  if (includeDomains.length > 0 && hostMatches(host, includeDomains)) return true;
  if (hostMatches(host, AUTHORITATIVE_EXACT)) return true;
  if (AUTHORITATIVE_PREFIX.test(host) || AUTHORITATIVE_SUFFIX.test(host)) return true;
  // The vendor's own site: a host label equal to a (stemmed) query term of at least 4 characters.
  const labels = host.split('.').slice(0, -1);
  return labels.some((label) => label.length >= 4 && terms.includes(tokenize(label)[0] ?? ''));
}

function candidateText(candidate: RankedCandidate): string {
  return [candidate.title, candidate.snippet, ...(candidate.excerpts ?? [])].join('\n');
}

export function assessEvidenceQuality(input: QualityInput): QualityAssessment {
  const top = input.candidates.slice(0, QUALITY_TOP_N);
  const terms = queryTerms(input.query);
  const relevantBar = RELEVANT_COVERAGE[input.kind];
  const strongBar = STRONG_COVERAGE[input.kind];

  // A query with no content words (all stopwords) cannot be judged on relevance.
  const relevance = (candidate: RankedCandidate) => (terms.length === 0 ? 1 : termCoverage(terms, candidateText(candidate)));
  const scored = top.map((candidate) => ({
    candidate,
    relevance: relevance(candidate),
    authoritative: isAuthoritativeHost(candidate.host, terms, input.includeDomains)
  }));
  const relevantSet = scored.filter((entry) => entry.relevance >= relevantBar);
  const hosts = new Set(relevantSet.map((entry) => entry.candidate.host)).size;
  const coverage = terms.length === 0 ? 1 : termCoverage(terms, top.map(candidateText).join('\n'));
  const authoritative = relevantSet.filter((entry) => entry.authoritative).length;
  const base = { relevant: relevantSet.length, hosts, coverage, authoritative };

  if (input.includeDomains.length > 0) {
    const ok = input.candidates.length >= MIN_WITH_INCLUDE;
    return { sufficient: ok, reasons: ok ? [] : ['no_candidates'], ...base };
  }

  if (input.candidates.length === 0) return { sufficient: false, reasons: ['no_candidates'], ...base };

  const sidesMissing = (input.intent.sides ?? []).filter((side) => {
    const sideTerms = queryTerms(side);
    return sideTerms.length > 0 && !top.some((candidate) => termCoverage(sideTerms, candidateText(candidate)) >= 0.99);
  });

  // Narrow queries: one strong authoritative result in the top 3 is enough.
  if (input.intent.narrow && scored.slice(0, 3).some((entry) => entry.authoritative && entry.relevance >= strongBar)) {
    return { sufficient: true, reasons: [], ...base };
  }

  const reasons: string[] = [];
  if (input.candidates.length < MIN_CANDIDATES) reasons.push('few_candidates');
  if (relevantSet.length < MIN_RELEVANT) reasons.push('low_relevance');
  if (hosts < MIN_HOSTS) reasons.push('low_diversity');
  if (coverage < SET_COVERAGE[input.kind]) reasons.push('low_coverage');
  if (sidesMissing.length > 0) reasons.push('comparison_side_missing');
  return { sufficient: reasons.length === 0, reasons, ...base };
}
