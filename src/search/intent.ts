import type { SearchCategory, SearchRequest } from './types.js';

/**
 * Query intent (M6 routing amendment, owner-approved 2026-12-20). Deterministic keyword and pattern
 * rules only: no model, no network, no state. The intent picks the provider order for `general`
 * searches and the evidence-quality rule (evidence-quality.ts); it never changes what the caller asked
 * for. An explicit `WEB_SEARCH_GENERAL_PROVIDERS` list, `category` and `includeDomains` always win.
 *
 * It is a routing heuristic, not an understanding of the query: a misclassification costs at most a
 * different provider order, never a refused search.
 */

export const INTENTS = ['fresh', 'technical', 'academic', 'comparison', 'community', 'career', 'company', 'reference'] as const;
export type QueryIntent = (typeof INTENTS)[number];

export interface IntentResult {
  readonly intent: QueryIntent;
  /**
   * An identifier-like or navigational query (error code, API or package name, exact phrase, a
   * specific document). One strong authoritative result can answer it.
   */
  readonly narrow: boolean;
  /** For `comparison`: the compared sides as lower-case phrases (2–4 of them). */
  readonly sides?: readonly string[];
}

export interface IntentInput {
  readonly query: string;
  readonly category: SearchCategory;
  readonly freshness?: SearchRequest['freshness'];
  readonly includeDomains?: readonly string[];
}

const FRESH = [
  /\b(today|tonight|yesterday|this (week|month|morning|weekend)|right now|as of now|breaking|just (announced|released))\b/,
  /\b(latest|newest|current|upcoming)\b.*\b(news|price|version|release|update|announcement|status|outage|results?|score)\b/,
  /\b(price|market ?cap|exchange rate|stock price|share price)\b.*\b(today|now|current|live)\b/,
  /\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|dogecoin|crypto(currency)?|token)\b.*\b(price|market ?cap|etf flows?|today|now)\b/,
  /\b(price|market ?cap)\b.*\b(bitcoin|btc|ethereum|eth|solana|crypto(currency)?)\b/,
  /\b(outage|is .* down)\b/
];

const TECHNICAL_STRONG = [
  /\b[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}\b/, // ERR_MODULE_NOT_FOUND, ECONNRESET-style constants
  /\b(E[A-Z]{3,}|EACCES|ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b/,
  /\b[A-Z][a-zA-Z]*(Error|Exception)\b/, // TypeError, NullPointerException
  /\b(stack ?trace|segfault|traceback|panic:|exit code \d+|status code \d{3}|http \d{3})\b/i,
  /\b[a-z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*\(/, // fs.readFile(
  /\b[a-z][a-z0-9]*[A-Z][a-zA-Z0-9]+\b/, // camelCase identifiers
  /(^|\s)--?[a-z][a-z0-9-]{2,}\b/, // CLI flags
  /\b[\w.-]+@\d+(\.\d+)*\b/, // package@1.2.3
  /`[^`]+`/
];

const TECHNICAL_WORDS =
  /\b(api|sdk|cli|npm|pnpm|yarn|pip|cargo|gradle|maven|docker|kubernetes|k8s|helm|terraform|typescript|javascript|node(\.js)?|python|rust|golang|java|kotlin|swift|react|vue|svelte|angular|next\.js|django|flask|fastapi|postgres(ql)?|mysql|sqlite|redis|valkey|nginx|linux|bash|zsh|git|github|webpack|vite|eslint|config(uration)?|regex|compile[rd]?|runtime|deprecat\w*|function|method|library|framework|syntax|install|dependency|build|debug(ging)?|exception|error|bug|query|endpoint|schema|middleware)\b/i;

const ACADEMIC =
  /\b(paper|arxiv|doi|preprint|peer[- ]reviewed|study|studies|meta-analysis|systematic review|clinical trial|journal|citation|et al\.?|thesis|dataset|benchmark results?|survey of)\b/i;

const COMMUNITY =
  /\b(reddit|r\/\w+|hacker ?news|hn|forum|discussions?|thread|experiences?|opinions?|thoughts on|anyone (use|tried|else)|worth it|recommend(ations?)?|what do (people|you) (think|use)|real[- ]world|pros and cons|regret|review(s)?)\b/i;

const COMPARISON_STRONG = /\b(vs\.?|versus|compared? (to|with)|comparison|alternatives? (to|for)|difference between|better than)\b/i;

const CAREER =
  /\b(salary|salaries|compensation|total comp|tc|interview(s|ing)?|resume|cv|career|job (market|search|offer)|hiring|layoffs?|promotion|leveling|levels\.fyi|staff engineer|senior engineer|new grad|bootcamp|certification|upskill|remote jobs?|negotiat\w+)\b/i;

const COMPANY =
  /\b(company|startup|inc\.?|corp(oration)?|funding|series [a-e]|valuation|revenue|earnings|acquisition|acquired|ipo|ceo|cto|founders?|headcount|glassdoor|culture at|work(ing)? at|competitors?|market share|annual report|10-k)\b/i;

const NAVIGATIONAL =
  /\b(docs|documentation|reference|manual|man page|official (site|docs|website)|homepage|changelog|release notes|readme|rfc ?\d+|spec(ification)?|github repo(sitory)?)\b/i;

export function classifyIntent(input: IntentInput): IntentResult {
  const query = input.query.trim();
  const lower = query.toLowerCase();
  const narrow = isNarrow(query) || (input.includeDomains?.length ?? 0) > 0;

  if (input.category === 'news' || input.freshness || FRESH.some((pattern) => pattern.test(lower))) {
    return { intent: 'fresh', narrow };
  }

  const technicalStrong = TECHNICAL_STRONG.some((pattern) => pattern.test(query));
  if (input.category === 'it' || technicalStrong) return { intent: 'technical', narrow };
  if (input.category === 'science' || ACADEMIC.test(lower)) return { intent: 'academic', narrow };

  const sides = comparisonSides(lower);
  if (sides || COMPARISON_STRONG.test(lower)) return { intent: 'comparison', narrow: false, ...(sides ? { sides } : {}) };

  if (COMMUNITY.test(lower)) return { intent: 'community', narrow: false };
  if (CAREER.test(lower)) return { intent: 'career', narrow: false };
  if (COMPANY.test(lower)) return { intent: 'company', narrow };
  if (TECHNICAL_WORDS.test(lower)) return { intent: 'technical', narrow };
  return { intent: 'reference', narrow };
}

/**
 * Identifier-like or navigational: an error constant or exception name, a quoted phrase, a
 * package@version, an API call, a domain name, an RFC, or a short query naming documentation.
 */
export function isNarrow(query: string): boolean {
  if (/"[^"]{3,}"/.test(query)) return true;
  if (/\b[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}\b/.test(query)) return true;
  if (/\b[A-Z][a-zA-Z]*(Error|Exception)\b/.test(query)) return true;
  if (/\b[\w.-]+@\d+(\.\d+)*\b/.test(query)) return true;
  if (/\b[a-z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*\(/.test(query)) return true;
  if (/\brfc ?\d{3,5}\b/i.test(query)) return true;
  if (/\b[a-z0-9-]+\.(com|org|io|dev|net|ai|sh|rs)\b/i.test(query) && query.split(/\s+/).length <= 5) return true;
  return NAVIGATIONAL.test(query) && query.split(/\s+/).length <= 8;
}

/** "A vs B", "A versus B", "compare A and B", "difference between A and B", "A or B for X". */
export function comparisonSides(lower: string): string[] | undefined {
  const clean = (part: string) =>
    part
      .replace(/\b(which is better|which one|should i (use|choose|pick)|for .*$|in \d{4}$)\b.*$/, '')
      .replace(/^(compare|comparing|comparison of|difference between|differences between)\s+/, '')
      .replace(/[?.!,]+$/, '')
      .trim();

  let parts: string[] | undefined;
  const between = /\b(?:difference|differences) between (.+?) and (.+)$/.exec(lower);
  const compare = /\bcompar(?:e|ing) (.+?) (?:and|with|to) (.+)$/.exec(lower);
  if (between) parts = [between[1], between[2]];
  else if (compare) parts = [compare[1], compare[2]];
  else if (/\s(vs\.?|versus)\s/.test(lower)) parts = lower.split(/\s(?:vs\.?|versus)\s/);
  else if (/\s(compared (?:to|with))\s/.test(lower)) parts = lower.split(/\scompared (?:to|with)\s/);
  else {
    const or = /^(?:should i (?:use|choose|pick|learn) )?([\w.+#-]+(?: [\w.+#-]+)?) or ([\w.+#-]+(?: [\w.+#-]+)?)(?:\s|\?|$)/.exec(lower);
    if (or) parts = [or[1], or[2]];
  }
  if (!parts) return undefined;
  const sides = parts.map(clean).filter((side) => side.length >= 2 && side.length <= 60);
  return sides.length >= 2 && sides.length <= 4 ? sides : undefined;
}
