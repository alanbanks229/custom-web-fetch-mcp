import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ROBOTS_MAX_BYTES,
  ROBOTS_MAX_RULES,
  ROBOTS_MAX_WILDCARD_RULES,
  isAllowedByRobots,
  isPathAllowed,
  isWildcardRule,
  matchesPattern,
  normalisePath,
  parseRobotsTxt,
  productToken,
  rulesFor,
  withinEvaluationLimits
} from '../src/utils/robots.js';

const allowed = (robots: string, agent: string | undefined, path: string) => isAllowedByRobots(robots, agent, path);

// RFC 9309 §5.1, verbatim.
const RFC_SIMPLE = `User-Agent: *
Disallow: *.gif$
Disallow: /example/
Allow: /publications/

User-Agent: foobot
Disallow:/
Allow:/example/page.html
Allow:/example/allowed.gif

User-Agent: barbot
User-Agent: bazbot
Disallow: /example/page.html

User-Agent: quxbot

EOF
`;

test('robots: RFC 9309 §5.1 simple example', () => {
  // foobot: only the two allowed URLs.
  assert.equal(allowed(RFC_SIMPLE, 'foobot', '/example/page.html'), true);
  assert.equal(allowed(RFC_SIMPLE, 'foobot', '/example/allowed.gif'), true);
  assert.equal(allowed(RFC_SIMPLE, 'foobot', '/'), false);
  assert.equal(allowed(RFC_SIMPLE, 'foobot', '/publications/x'), false);
  // barbot and bazbot share a group.
  for (const bot of ['barbot', 'bazbot']) {
    assert.equal(allowed(RFC_SIMPLE, bot, '/example/page.html'), false, bot);
    assert.equal(allowed(RFC_SIMPLE, bot, '/example/other.html'), true, bot);
    assert.equal(allowed(RFC_SIMPLE, bot, '/x.gif'), true, `${bot} does not inherit the * group`);
  }
  // quxbot's group is empty: everything allowed.
  assert.equal(allowed(RFC_SIMPLE, 'quxbot', '/example/page.html'), true);
  // Everyone else gets the * group.
  assert.equal(allowed(RFC_SIMPLE, 'otherbot', '/a/b.gif'), false);
  assert.equal(allowed(RFC_SIMPLE, 'otherbot', '/a/b.gif?x'), true, '$ anchors at the end');
  assert.equal(allowed(RFC_SIMPLE, 'otherbot', '/example/'), false);
  assert.equal(allowed(RFC_SIMPLE, 'otherbot', '/publications/'), true);
  assert.equal(allowed(RFC_SIMPLE, 'otherbot', '/'), true);
});

test('robots: RFC 9309 §5.2 longest match', () => {
  const robots = 'User-Agent: foobot\nAllow: /example/page/\nDisallow: /example/page/disallowed.gif\n';
  assert.equal(allowed(robots, 'foobot', '/example/page/'), true);
  assert.equal(allowed(robots, 'foobot', '/example/page/other.html'), true);
  assert.equal(allowed(robots, 'foobot', '/example/page/disallowed.gif'), false);
});

test('robots: group selection is case-insensitive, exact on the product token, and falls back to *', () => {
  const robots = 'User-agent: Web-Fetch-MCP/2.0\nDisallow: /mine\n\nUser-agent: *\nDisallow: /all\n';
  assert.equal(allowed(robots, 'web-fetch-mcp', '/mine'), false);
  assert.equal(allowed(robots, 'web-fetch-mcp', '/all'), true, 'a named group replaces the * group');
  assert.equal(allowed(robots, 'web', '/mine'), true, 'a prefix of a token is not a match');
  assert.equal(allowed(robots, 'web', '/all'), false);
  assert.equal(allowed(robots, undefined, '/all'), false, 'no token: the * group');
  assert.equal(allowed('User-agent: other\nDisallow: /\n', 'web-fetch-mcp', '/x'), true, 'no matching group and no *: allowed');
});

test('robots: every group for the same token is merged', () => {
  const robots = 'user-agent: ExampleBot\ndisallow: /foo\ndisallow: /bar\n\nuser-agent: *\ndisallow: /star\n\nuser-agent: examplebot\ndisallow: /baz\n';
  const rules = rulesFor(parseRobotsTxt(robots), 'examplebot');
  assert.deepEqual(rules.map((rule) => rule.pattern), ['/foo', '/bar', '/baz']);
  for (const path of ['/foo', '/bar', '/baz']) assert.equal(isPathAllowed(rules, path), false, path);
  assert.equal(isPathAllowed(rules, '/star'), true);

  const stars = 'user-agent: *\ndisallow: /a\n\nuser-agent: *\ndisallow: /b\n';
  assert.equal(allowed(stars, 'x', '/a'), false);
  assert.equal(allowed(stars, 'x', '/b'), false);
});

test('robots: longest match wins and allow wins a tie', () => {
  assert.equal(allowed('User-agent: *\nAllow: /page\nDisallow: /page\n', 'x', '/page'), true);
  assert.equal(allowed('User-agent: *\nDisallow: /page\nAllow: /page\n', 'x', '/page'), true, 'order does not matter');
  assert.equal(allowed('User-agent: *\nAllow: /p\nDisallow: /\n', 'x', '/page'), true);
  assert.equal(allowed('User-agent: *\nAllow: /p\nDisallow: /\n', 'x', '/other'), false);
  assert.equal(allowed('User-agent: *\nAllow: /$\nDisallow: /\n', 'x', '/'), true);
  assert.equal(allowed('User-agent: *\nAllow: /$\nDisallow: /\n', 'x', '/page.htm'), false);
  assert.equal(allowed('User-agent: *\nAllow: /folder\nDisallow: /folder/*.html\n', 'x', '/folder/page.html'), false);
});

test('robots: * and $ patterns', () => {
  assert.equal(matchesPattern('/fish*', '/fish'), true);
  assert.equal(matchesPattern('/fish*', '/fishheads/yummy.html'), true);
  assert.equal(matchesPattern('/fish*', '/Fish.asp'), false, 'case-sensitive');
  assert.equal(matchesPattern('/*.php', '/folder/filename.php?parameters'), true);
  assert.equal(matchesPattern('/*.php$', '/filename.php'), true);
  assert.equal(matchesPattern('/*.php$', '/folder/filename.php'), true);
  assert.equal(matchesPattern('/*.php$', '/filename.php?parameters'), false);
  assert.equal(matchesPattern('/*.php$', '/filename.php/'), false);
  assert.equal(matchesPattern('/fish*.php', '/fishheads/catfish.php?parameters'), true);
  assert.equal(matchesPattern('/fish*.php', '/Fish.PHP'), false);
  assert.equal(matchesPattern('/a$b', '/a$b/c'), true, 'a $ that is not last is literal');
  assert.equal(matchesPattern('/**x', '/abx'), true);
  assert.equal(matchesPattern('*', '/anything'), true);
  // Backtracking stays cheap on a hostile pattern.
  const started = Date.now();
  assert.equal(matchesPattern(`${'*a'.repeat(50)}b`, `/${'a'.repeat(5_000)}`), false);
  assert.ok(Date.now() - started < 1_000);
});

test('robots: percent-encoding is normalised as in RFC 9309 §2.2.2', () => {
  assert.equal(normalisePath('/foo/bar/ツ'), '/foo/bar/%E3%83%84');
  assert.equal(normalisePath('/foo/bar/%e3%83%84'), '/foo/bar/%E3%83%84');
  assert.equal(normalisePath('/foo/bar/%62%61%7A'), '/foo/bar/baz');
  assert.equal(normalisePath('/foo/bar?baz=quz'), '/foo/bar?baz=quz');
  assert.equal(normalisePath('/a%2Fb'), '/a%2Fb', 'an encoded reserved character stays encoded');
  assert.equal(normalisePath('/100%'), '/100%');

  assert.equal(allowed('User-agent: *\nDisallow: /foo/bar/%62%61%7A\n', 'x', '/foo/bar/baz'), false);
  assert.equal(allowed('User-agent: *\nDisallow: /foo/bar/ツ\n', 'x', '/foo/bar/%E3%83%84'), false);
  assert.equal(allowed('User-agent: *\nDisallow: /foo/bar/%E3%83%84\n', 'x', '/foo/bar/%e3%83%84'), false);
  assert.equal(allowed('User-agent: *\nDisallow: /a%2Fb\n', 'x', '/a/b'), true, '%2F is not /');
});

test('robots: /robots.txt is always allowed', () => {
  assert.equal(allowed('User-agent: *\nDisallow: /\n', 'x', '/robots.txt'), true);
  assert.equal(allowed('User-agent: *\nDisallow: /\n', 'x', '/robots.txt.bak'), false);
});

test('robots: syntax tolerance — comments, CRLF, BOM, case, spacing, unknown directives, orphan rules', () => {
  const robots =
    '﻿Disallow: /orphan\r\n' +
    '# comment line\r\n' +
    'USER-AGENT : web-fetch-mcp # trailing comment\r\n' +
    'Crawl-delay: 10\r\n' +
    'Sitemap: https://example.com/sitemap.xml\r\n' +
    'Content-Signal: search=yes, ai-train=no\r\n' +
    'DISALLOW :   /private   # why\r' +
    'Disallow:\n' +
    'Allow: /private/ok\n' +
    'this line has no colon\n' +
    'Noindex: /x\n';
  const rules = rulesFor(parseRobotsTxt(robots), 'web-fetch-mcp');
  assert.deepEqual(rules, [
    { allow: false, pattern: '/private' },
    { allow: true, pattern: '/private/ok' }
  ]);
  assert.equal(isPathAllowed(rules, '/orphan'), true, 'rules before any user-agent line are ignored');
  assert.equal(isPathAllowed(rules, '/private/x'), false);
  assert.equal(isPathAllowed(rules, '/private/ok/x'), true);
  assert.equal(isPathAllowed(rules, '/x'), true, 'empty Disallow and unknown directives match nothing');
});

test('robots: unknown directives between user-agent lines keep one group; a rule line ends it', () => {
  const robots = 'User-agent: a\nCrawl-delay: 5\nUser-agent: b\nDisallow: /x\nUser-agent: c\nDisallow: /y\n';
  assert.equal(allowed(robots, 'a', '/x'), false);
  assert.equal(allowed(robots, 'b', '/x'), false);
  assert.equal(allowed(robots, 'c', '/x'), true);
  assert.equal(allowed(robots, 'c', '/y'), false);
});

test('robots: empty or HTML bodies allow everything', () => {
  assert.equal(allowed('', 'x', '/'), true);
  assert.equal(allowed('<html><body>Not found</body></html>', 'x', '/a'), true);
});

test('robots: product token from the configured User-Agent', () => {
  assert.equal(productToken('web-fetch-mcp/1.0'), 'web-fetch-mcp');
  assert.equal(productToken('  Web-Fetch-MCP/1.0 (+https://example.com)'), 'web-fetch-mcp');
  assert.equal(productToken('Mozilla/5.0 (compatible; ExampleBot/2.1; +https://example.com/bot)'), 'examplebot');
  assert.equal(productToken('Googlebot'), 'googlebot');
  assert.equal(productToken('Mozilla/5.0'), 'mozilla');
  assert.equal(productToken('test-agent'), 'test-agent');
  assert.equal(productToken(''), undefined);
  assert.equal(productToken('1.0/2'), undefined);
});

/** Reference matcher: the pattern as an anchored regular expression. Slow, but obviously right. */
function referenceMatch(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`, 's').test(path);
}

test('robots: the wildcard matcher agrees with a regular-expression reference', () => {
  let seed = 7;
  const random = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % n;
  };
  const pick = (alphabet: string, max: number) =>
    Array.from({ length: random(max + 1) }, () => alphabet[random(alphabet.length)]).join('');

  for (let run = 0; run < 20_000; run += 1) {
    const pattern = `/${pick('ab*$', 7)}${random(3) === 0 ? '$' : ''}`;
    const path = `/${pick('ab$', 9)}`;
    assert.equal(matchesPattern(pattern, path), referenceMatch(pattern, path), `${pattern} vs ${path}`);
  }
});

test('robots: matching a hostile robots.txt stays fast (no backtracking blow-up)', () => {
  // Review finding: ~504 rules of "/*" + 1000 x "a" + "b" against a 4000-char path took ~7 s.
  const line = `Disallow: /*${'a'.repeat(1_000)}b`;
  const body = `User-agent: *\n${`${line}\n`.repeat(Math.floor((ROBOTS_MAX_BYTES - 20) / (line.length + 1)))}`;
  assert.ok(body.length <= ROBOTS_MAX_BYTES);
  const rules = rulesFor(parseRobotsTxt(body), 'web-fetch-mcp');
  assert.ok(rules.length > 500);
  assert.equal(withinEvaluationLimits(rules), true);

  const started = performance.now();
  assert.equal(isPathAllowed(rules, `/${'a'.repeat(4_000)}`), true);
  assert.equal(isPathAllowed(rules, `/${'a'.repeat(4_000)}b`), false);
  assert.ok(performance.now() - started < 500, `took ${performance.now() - started} ms`);

  // Many short wildcard segments, up to the evaluation limit.
  const many = Array.from({ length: ROBOTS_MAX_WILDCARD_RULES }, (_, index) => `Disallow: /*aa-${index}`);
  const manyRules = rulesFor(parseRobotsTxt(`User-agent: *\n${many.join('\n')}\n`), 'x');
  assert.equal(withinEvaluationLimits(manyRules), true);
  const start2 = performance.now();
  assert.equal(isPathAllowed(manyRules, `/${'a'.repeat(4_095)}`), true);
  assert.ok(performance.now() - start2 < 500, `took ${performance.now() - start2} ms`);
});

test('robots: evaluation limits count all rules and wildcard rules separately', () => {
  assert.equal(isWildcardRule('/fish'), false);
  assert.equal(isWildcardRule('/fish*'), false, 'a trailing * needs no search');
  assert.equal(isWildcardRule('/fish**$'), false);
  assert.equal(isWildcardRule('/*.php'), true);
  assert.equal(isWildcardRule('/*$x'), true, 'a $ that is not last is literal');
  assert.equal(isWildcardRule('*.gif$'), true);

  const rules = (count: number, pattern: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => ({ allow: false, pattern: pattern(index) }));
  assert.equal(withinEvaluationLimits(rules(ROBOTS_MAX_RULES, (i) => `/p${i}`)), true);
  assert.equal(withinEvaluationLimits(rules(ROBOTS_MAX_RULES + 1, (i) => `/p${i}`)), false);
  assert.equal(withinEvaluationLimits(rules(ROBOTS_MAX_WILDCARD_RULES, (i) => `/*p${i}`)), true);
  assert.equal(withinEvaluationLimits(rules(ROBOTS_MAX_WILDCARD_RULES + 1, (i) => `/*p${i}`)), false);
  assert.equal(withinEvaluationLimits(rules(ROBOTS_MAX_WILDCARD_RULES + 1, (i) => `/p${i}*`)), true);
});

test('robots: normalisation keeps non-ASCII and escapes exact when built from parts', () => {
  assert.equal(normalisePath('/a b%7e%2f/é?q=ツ'), '/a%20b~%2F/%C3%A9?q=%E3%83%84');
  assert.equal(normalisePath('😀/x'), '%F0%9F%98%80/x');
  assert.equal(normalisePath('/plain/path'), '/plain/path');
  assert.equal(normalisePath(''), '');
});
