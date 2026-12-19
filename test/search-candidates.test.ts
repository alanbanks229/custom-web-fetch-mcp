import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OVERLAP_FACTOR_ENABLED,
  createSelector,
  dedupeKey,
  defaultCandidatePolicy,
  normaliseUrl,
  overlapFactor,
  queryTerms,
  rankCandidates
} from '../src/search/candidates.js';
import type { SearchCandidate } from '../src/search/types.js';

function c(url: string, engines: string[], positions: number[], extra: Partial<SearchCandidate> = {}): SearchCandidate {
  return { url, title: `T ${url}`, snippet: 's', engines, positions, category: 'general', queryIndex: 0, ...extra };
}

const NO_FILTERS = { includeDomains: [], excludeDomains: [] };

test('candidates: default policy rejections', () => {
  const rejected = [
    'http://192.168.1.1/a',
    'http://8.8.8.8/a',
    'http://[2001:4860:4860::8888]/a',
    'http://intranet/a',
    'https://example.com:8443/a',
    'https://user:pw@example.com/a',
    'https://printer.local/a',
    'https://svc.internal/a',
    'https://x.localhost/a',
    'https://nas.lan/a',
    'https://router.home.arpa/a',
    'ftp://example.com/a',
    'javascript:alert(1)',
    `https://example.com/${'a'.repeat(4100)}`
  ];
  for (const url of rejected) {
    assert.equal(defaultCandidatePolicy.accept(new URL(url)), false, url);
  }

  for (const url of ['https://example.com/a', 'http://docs.example.org/x?y=1', 'https://example.com:443/a']) {
    assert.equal(defaultCandidatePolicy.accept(new URL(url)), true, url);
  }

  const { ranked, counts } = rankCandidates([[c('http://10.0.0.1/', ['e'], [1]), c('not a url', ['e'], [2]), c('https://ok.example/', ['e'], [3])]], NO_FILTERS);
  assert.equal(ranked.length, 1);
  assert.equal(counts.rejectedByPolicy, 2);
  assert.equal(counts.received, 3);
});

test('candidates: tracking parameters and fragments are stripped; dedupe key ignores scheme and trailing slash', () => {
  const url = normaliseUrl(new URL('https://www.example.com/a/?utm_source=x&b=2&gclid=1&a=1#frag'));
  assert.equal(url.href, 'https://www.example.com/a/?b=2&a=1');
  assert.equal(dedupeKey(url), 'example.com/a?a=1&b=2');
  assert.equal(dedupeKey(new URL('http://example.com/a')), 'example.com/a');
});

test('candidates: http://www.example.com/a/ and https://example.com/a merge and prefer https', () => {
  const { ranked, counts } = rankCandidates(
    [[
      c('http://www.example.com/a/', ['e1'], [1], { snippet: 'short', publishedAt: '2026-05-01T00:00:00.000Z' }),
      c('https://example.com/a', ['e2'], [3], { snippet: 'a much longer snippet', publishedAt: '2026-04-01T00:00:00.000Z' })
    ]],
    NO_FILTERS
  );
  assert.equal(ranked.length, 1);
  assert.equal(counts.merged, 1);
  assert.equal(ranked[0].url, 'https://example.com/a');
  assert.deepEqual(ranked[0].engines.sort(), ['e1', 'e2']);
  assert.deepEqual(ranked[0].positions, [1, 3]);
  assert.equal(ranked[0].snippet, 'a much longer snippet');
  assert.equal(ranked[0].publishedAt, '2026-04-01T00:00:00.000Z');
});

test('candidates: worked RRF example (two queries, three engines), hand-computed', () => {
  // Query 0 (weight 1.0): A via e1 pos 1 and e2 pos 2; B via e1 pos 2.
  // Query 1 (weight 0.8): A via e3 pos 3; C via e3 pos 1.
  // rrf(A) = 1/61 + 1/62 + 0.8/63 = 0.045221;  rrf(B) = 1/62 = 0.016129;  rrf(C) = 0.8/61 = 0.013115
  const { ranked } = rankCandidates(
    [
      [c('https://a.example/', ['e1', 'e2'], [1, 2]), c('https://b.example/', ['e1'], [2])],
      [c('https://a.example/', ['e3'], [3], { queryIndex: 1 }), c('https://c.example/', ['e3'], [1], { queryIndex: 1 })]
    ],
    NO_FILTERS
  );
  assert.deepEqual(ranked.map((r) => r.host), ['a.example', 'b.example', 'c.example']);
  assert.equal(ranked[0].rrf.toFixed(6), '0.045221');
  assert.equal(ranked[1].rrf.toFixed(6), '0.016129');
  assert.equal(ranked[2].rrf.toFixed(6), '0.013115');
});

test('candidates: alternate weight 0.8 and deterministic tie-breaks', () => {
  const { ranked } = rankCandidates(
    [[c('https://p.example/', ['e'], [5])], [c('https://q.example/', ['e'], [5], { queryIndex: 1 })]],
    NO_FILTERS
  );
  assert.equal(ranked[0].host, 'p.example');
  assert.ok(Math.abs(ranked[1].rrf - 0.8 / 65) < 1e-12);

  // Equal rrf: best single position first, then URL order.
  const ties = rankCandidates(
    [[c('https://z.example/', ['e1', 'e2'], [2, 2]), c('https://y.example/', ['e1'], [1]), c('https://x.example/', ['e3'], [1])]],
    NO_FILTERS
  ).ranked;
  // y and x have 1/61 each; z has 2/62 (higher).
  assert.deepEqual(ties.map((r) => r.host), ['z.example', 'x.example', 'y.example']);
});

test('candidates: include and exclude filters match subdomains', () => {
  const all = [[
    c('https://docs.python.org/3/', ['e'], [1]),
    c('https://python.org/', ['e'], [2]),
    c('https://notpython.org/', ['e'], [3]),
    c('https://blog.example.com/', ['e'], [4])
  ]];
  const included = rankCandidates(all, { includeDomains: ['python.org'], excludeDomains: [] });
  assert.deepEqual(included.ranked.map((r) => r.host).sort(), ['docs.python.org', 'python.org']);
  assert.equal(included.counts.filtered, 2);

  const excluded = rankCandidates(all, { includeDomains: [], excludeDomains: ['python.org', 'example.com'] });
  assert.deepEqual(excluded.ranked.map((r) => r.host), ['notpython.org']);
});

test('candidates: .pdf is kept but not fetchable; limit applies after ranking', () => {
  const { ranked } = rankCandidates([[c('https://example.com/paper.pdf', ['e'], [1]), c('https://example.com/page', ['e'], [2])]], NO_FILTERS);
  assert.equal(ranked[0].fetchable, false);
  assert.equal(ranked[0].skipReason, 'unsupported_type');
  assert.equal(ranked[1].fetchable, true);

  const many = Array.from({ length: 50 }, (_, i) => c(`https://h${i}.example/`, ['e'], [50 - i]));
  const limited = rankCandidates([many], NO_FILTERS);
  assert.equal(limited.ranked.length, 40);
  assert.equal(limited.ranked[0].host, 'h49.example', 'best position survives the limit');
});

test('candidates: excerpts and provenance survive merging', () => {
  const { ranked } = rankCandidates(
    [[
      c('https://example.com/a', ['exa'], [1], { excerpts: ['one'], provider: 'exa', requestId: 'r1', retrievedAt: '2026-12-16T00:00:00.000Z' }),
      c('https://example.com/a/', ['exa'], [4], { excerpts: ['two', 'one'], provider: 'exa' })
    ]],
    NO_FILTERS
  );
  assert.deepEqual(ranked[0].excerpts, ['one', 'two']);
  assert.equal(ranked[0].provider, 'exa');
  assert.equal(ranked[0].requestId, 'r1');
});

test('candidates: selector overlapFactor is 1.25 with every query term in the title and 0.75 with none', () => {
  assert.equal(OVERLAP_FACTOR_ENABLED, true);
  const terms = queryTerms('How does fs.readFile handle encodings?');
  assert.deepEqual(terms, ['fs.readfile', 'fs', 'readfile', 'read', 'file', 'handle', 'encoding']);
  assert.equal(overlapFactor(terms, { title: 'Handle encodings in fs.readFile', snippet: '' }), 1.25);
  assert.equal(overlapFactor(terms, { title: 'Unrelated page', snippet: 'about something else' }), 0.75);
  // Title and snippet together; a share in between scales linearly (3 of 7 terms: fs, read, file).
  assert.equal(overlapFactor(terms, { title: 'fs', snippet: 'read a file' }), 0.75 + 0.5 * (3 / 7));
  assert.equal(overlapFactor([], { title: 'anything', snippet: '' }), 0.75);
});

test('candidates: with two otherwise equal candidates the better-matching one is selected first', () => {
  // Same RRF (two engines, each at position 1), different hosts; fusion ties put the worse match first.
  const equal = rankCandidates(
    [[
      c('https://a.example/page', ['e1'], [1], { title: 'Release notes', snippet: 'What changed this month' }),
      c('https://b.example/page', ['e2'], [1], { title: 'Readiness probe', snippet: 'Configure a readiness probe' })
    ]],
    NO_FILTERS
  ).ranked;
  assert.equal(equal[0].rrf, equal[1].rrf);
  assert.equal(equal[0].host, 'a.example', 'fusion order alone would pick a.example first');

  const terms = queryTerms('readiness probe');
  const selector = createSelector(equal, { diversity: true, queryTerms: terms });
  assert.equal(selector.next()?.host, 'b.example');
  assert.equal(selector.next()?.host, 'a.example');

  // Switched off (M6-T5), the selector falls back to the neutral factor and fusion order.
  const neutral = createSelector(equal, { diversity: true, queryTerms: terms, overlap: false });
  assert.equal(neutral.next()?.host, 'a.example');
});
