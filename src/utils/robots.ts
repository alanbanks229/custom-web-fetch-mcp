/**
 * robots.txt parsing and matching per RFC 9309. Pure functions: no I/O.
 *
 * - Groups are selected by the crawler's product token, case-insensitively. Every group naming
 *   the token is merged; with none, every `*` group is merged; with neither, everything is allowed.
 * - `allow`/`disallow` values are path patterns with `*` (any sequence) and a trailing `$` (end).
 * - The longest matching pattern wins; an allow wins a tie with a disallow.
 * - `/robots.txt` itself is always allowed. Unknown lines (Crawl-delay, Sitemap, ...) are ignored.
 */

/** RFC 9309 §2.5: parse at least 500 KiB. Anything after this is ignored. */
export const ROBOTS_MAX_BYTES = 500 * 1024;

/**
 * Evaluation limits for the rules that apply to this server. Each check costs about one scan of
 * the path per wildcard rule, so a file over either limit is treated as disallowing everything
 * rather than being evaluated (or partly evaluated) on every fetch.
 */
export const ROBOTS_MAX_RULES = 10_000;
export const ROBOTS_MAX_WILDCARD_RULES = 1_000;

export interface RobotsRule {
  readonly allow: boolean;
  /** Normalised pattern (see `normalisePath`). Never empty. */
  readonly pattern: string;
}

export interface RobotsGroup {
  /** Lower-cased product tokens from the group's user-agent lines (`*` kept as is). */
  readonly agents: readonly string[];
  readonly rules: readonly RobotsRule[];
}

export interface RobotsTxt {
  readonly groups: readonly RobotsGroup[];
}

/**
 * The product token of a User-Agent header: its first `name/version` product, skipping a leading
 * `Mozilla/...` compatibility token, reduced to the characters RFC 9309 allows (`a-z`, `A-Z`, `_`, `-`).
 * "web-fetch-mcp/1.0" -> "web-fetch-mcp". Returns undefined when nothing usable is left.
 */
export function productToken(userAgent: string): string | undefined {
  const words = userAgent.split(/[\s;()]+/).filter(Boolean);
  const tokenOf = (word: string) => /^[A-Za-z_-]+$/.exec(word.split('/')[0] ?? '')?.[0]?.toLowerCase();
  const products = words.filter((word) => word.includes('/') && tokenOf(word));
  const preferred = products.find((word) => tokenOf(word) !== 'mozilla') ?? products[0] ?? words[0];
  return preferred ? (tokenOf(preferred) ?? /^[A-Za-z_-]+/.exec(preferred)?.[0]?.toLowerCase()) : undefined;
}

export function parseRobotsTxt(text: string): RobotsTxt {
  const groups: { agents: string[]; rules: RobotsRule[] }[] = [];
  let current: { agents: string[]; rules: RobotsRule[] } | undefined;
  // True once the current group has a rule line: the next user-agent line then starts a new group.
  let inRules = false;

  const body = text.startsWith('﻿') ? text.slice(1) : text;
  for (const rawLine of body.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (colon <= 0) continue;

    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      if (!current || inRules) {
        current = { agents: [], rules: [] };
        groups.push(current);
        inRules = false;
      }

      const agent = value === '*' ? '*' : /^[A-Za-z_-]+/.exec(value)?.[0]?.toLowerCase();
      if (agent) current.agents.push(agent);
      continue;
    }

    if (key === 'allow' || key === 'disallow') {
      // Rules before any user-agent line belong to no group (RFC 9309 §2.1).
      if (!current) continue;
      inRules = true;
      // An empty value matches nothing (RFC 9309 §2.2.2).
      if (!value) continue;
      current.rules.push({ allow: key === 'allow', pattern: detach(normalisePath(value)) });
    }

    // Anything else (sitemap, crawl-delay, content-signal, typos) is ignored and does not end a group.
  }

  return { groups };
}

/**
 * The rules that apply to `token`: every group naming it, merged; otherwise every `*` group, merged;
 * otherwise none (everything allowed).
 */
export function rulesFor(robots: RobotsTxt, token: string | undefined): readonly RobotsRule[] {
  const wanted = token?.toLowerCase();
  const named = wanted ? robots.groups.filter((group) => group.agents.includes(wanted)) : [];
  const chosen = named.length > 0 ? named : robots.groups.filter((group) => group.agents.includes('*'));
  return chosen.flatMap((group) => group.rules);
}

/** True when matching `pattern` needs a substring search: a `*` followed by more pattern text. */
export function isWildcardRule(pattern: string): boolean {
  const body = pattern.endsWith('$') ? pattern.slice(0, -1) : pattern;
  const star = body.indexOf('*');
  return star >= 0 && body.slice(star).replace(/\*/g, '').length > 0;
}

/** Whether `rules` are within ROBOTS_MAX_RULES and ROBOTS_MAX_WILDCARD_RULES. */
export function withinEvaluationLimits(rules: readonly RobotsRule[]): boolean {
  if (rules.length > ROBOTS_MAX_RULES) return false;
  let wildcards = 0;
  for (const rule of rules) {
    if (isWildcardRule(rule.pattern) && ++wildcards > ROBOTS_MAX_WILDCARD_RULES) return false;
  }
  return true;
}

/** Whether `rules` allow the URL path `pathAndQuery` (path plus `?query`, no fragment). */
export function isPathAllowed(rules: readonly RobotsRule[], pathAndQuery: string): boolean {
  const path = normalisePath(pathAndQuery || '/');
  if (path === '/robots.txt') return true;

  let best: RobotsRule | undefined;
  for (const rule of rules) {
    if (best && rule.pattern.length < best.pattern.length) continue;
    if (best && rule.pattern.length === best.pattern.length && (best.allow || !rule.allow)) continue;
    if (matchesPattern(rule.pattern, path)) best = rule;
  }

  return best ? best.allow : true;
}

/** Convenience: parse, select and match in one call. */
export function isAllowedByRobots(robotsText: string, userAgentToken: string | undefined, pathAndQuery: string): boolean {
  return isPathAllowed(rulesFor(parseRobotsTxt(robotsText), userAgentToken), pathAndQuery);
}

/**
 * A copy of `value` that does not share memory with the robots.txt body. V8 may represent a
 * substring as a view of its parent, so one cached short rule could otherwise keep the whole
 * file alive. Normalised patterns are printable ASCII, so a latin1 round trip is exact.
 */
function detach(value: string): string {
  return Buffer.from(value, 'latin1').toString('latin1');
}

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const UTF8 = new TextEncoder();

/**
 * Brings a rule pattern or a URL path to one comparable form (RFC 9309 §2.2.2): `%XX` of an
 * unreserved character is decoded, other `%XX` escapes get upper-case hex, and non-ASCII,
 * whitespace and control characters are UTF-8 percent-encoded. Reserved characters (including
 * the pattern characters `*` and `$`) are left literal on both sides.
 */
export function normalisePath(value: string): string {
  // Built from parts and joined: repeated `+=` per character leaves a rope of tiny string nodes
  // that costs tens of bytes per character for as long as the rules stay cached.
  const parts: string[] = [];
  let runStart = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] as string;
    const code = value.codePointAt(index) as number;
    const escape = char === '%' && /^[0-9A-Fa-f]{2}$/.test(value.slice(index + 1, index + 3));
    if (!escape && code > 0x20 && code < 0x7f) continue;

    parts.push(value.slice(runStart, index));
    if (escape) {
      const hex = value.slice(index + 1, index + 3).toUpperCase();
      const decoded = String.fromCharCode(Number.parseInt(hex, 16));
      parts.push(UNRESERVED.test(decoded) ? decoded : `%${hex}`);
      index += 2;
    } else {
      const full = String.fromCodePoint(code);
      if (full.length === 2) index += 1;
      for (const byte of UTF8.encode(full)) {
        parts.push(`%${byte.toString(16).toUpperCase().padStart(2, '0')}`);
      }
    }

    runStart = index + 1;
  }

  if (runStart === 0) return value;
  parts.push(value.slice(runStart));
  return parts.join('');
}

/**
 * True when `pattern` matches the start of `path` (or all of it, when the pattern ends in `$`).
 * `*` matches any sequence. The pattern is split on `*` and each literal segment is matched at
 * its leftmost position after the previous one; with `*` as the only wildcard this greedy match
 * is exact, and it does a bounded number of substring searches per rule instead of backtracking.
 */
export function matchesPattern(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const segments = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  const first = segments[0] as string;
  if (segments.length === 1) return anchored ? path === first : path.startsWith(first);
  if (!path.startsWith(first)) return false;

  let pos = first.length;
  const lastIndex = segments.length - 1;
  for (let index = 1; index < lastIndex; index += 1) {
    const segment = segments[index] as string;
    if (!segment) continue;
    const found = path.indexOf(segment, pos);
    if (found < 0) return false;
    pos = found + segment.length;
  }

  const last = segments[lastIndex] as string;
  if (anchored) return path.length - last.length >= pos && path.endsWith(last);
  return path.indexOf(last, pos) >= 0;
}
