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
      current.rules.push({ allow: key === 'allow', pattern: normalisePath(value) });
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

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const UTF8 = new TextEncoder();

/**
 * Brings a rule pattern or a URL path to one comparable form (RFC 9309 §2.2.2): `%XX` of an
 * unreserved character is decoded, other `%XX` escapes get upper-case hex, and non-ASCII,
 * whitespace and control characters are UTF-8 percent-encoded. Reserved characters (including
 * the pattern characters `*` and `$`) are left literal on both sides.
 */
export function normalisePath(value: string): string {
  let out = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] as string;
    if (char === '%' && /^[0-9A-Fa-f]{2}$/.test(value.slice(index + 1, index + 3))) {
      const hex = value.slice(index + 1, index + 3).toUpperCase();
      const decoded = String.fromCharCode(Number.parseInt(hex, 16));
      out += UNRESERVED.test(decoded) ? decoded : `%${hex}`;
      index += 2;
      continue;
    }

    const code = char.codePointAt(0) as number;
    if (code > 0x20 && code < 0x7f) {
      out += char;
      continue;
    }

    const full = String.fromCodePoint(code);
    if (full.length === 2) index += 1;
    for (const byte of UTF8.encode(full)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }

  return out;
}

/**
 * True when `pattern` matches the start of `path` (or all of it, when the pattern ends in `$`).
 * `*` matches any sequence. Iterative, with single-star backtracking: no regular expressions.
 */
export function matchesPattern(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;

  let p = 0;
  let s = 0;
  let starP = -1;
  let starS = 0;
  while (s < path.length) {
    if (p < body.length && body[p] === '*') {
      starP = p;
      starS = s;
      p += 1;
      continue;
    }

    if (p < body.length && body[p] === path[s]) {
      p += 1;
      s += 1;
      continue;
    }

    // The pattern is used up: an unanchored pattern has matched a prefix.
    if (p === body.length && !anchored) return true;

    if (starP >= 0) {
      p = starP + 1;
      starS += 1;
      s = starS;
      continue;
    }

    return false;
  }

  while (p < body.length && body[p] === '*') p += 1;
  return p === body.length;
}
