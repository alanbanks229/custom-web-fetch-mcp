import test from 'node:test';
import assert from 'node:assert/strict';

import { rankCandidates } from '../src/search/candidates.js';
import { assessEvidenceQuality, isAuthoritativeHost } from '../src/search/evidence-quality.js';
import { classifyIntent } from '../src/search/intent.js';
import type { SearchCandidate } from '../src/search/types.js';

const candidate = (url: string, title: string, snippet = '', excerpts?: string[]): SearchCandidate => ({
  url,
  title,
  snippet,
  engines: ['test'],
  positions: [1],
  category: 'general',
  queryIndex: 0,
  ...(excerpts ? { excerpts } : {})
});

function assess(query: string, items: SearchCandidate[], kind: 'keyword' | 'semantic' = 'keyword', includeDomains: string[] = []) {
  const ranked = rankCandidates([items.map((c, i) => ({ ...c, positions: [i + 1] }))], { includeDomains, excludeDomains: [] }).ranked;
  return assessEvidenceQuality({ candidates: ranked, query, kind, intent: classifyIntent({ query, category: 'general', includeDomains }), includeDomains });
}

test('evidence quality: relevant results from several hosts are sufficient', () => {
  const out = assess('node fs readFile encoding', [
    candidate('https://nodejs.org/api/fs.html', 'File system | Node.js docs', 'fs.readFile encoding option'),
    candidate('https://stackoverflow.com/q/1', 'readFile encoding in node fs', 'Pass utf8 as the encoding'),
    candidate('https://blog.example.com/fs', 'Reading files in Node', 'readFile with an encoding returns a string; fs module')
  ]);
  assert.equal(out.sufficient, true, JSON.stringify(out));
});

test('evidence quality: count alone is not enough: many irrelevant results are weak', () => {
  const items = Array.from({ length: 10 }, (_, i) => candidate(`https://site${i}.example.com/p`, `Unrelated page ${i}`, 'cooking recipes and gardening'));
  const out = assess('kubernetes pod disruption budget eviction', items);
  assert.equal(out.sufficient, false);
  assert.ok(out.reasons.includes('low_relevance'));
});

test('evidence quality: one host only is weak for a broad query, unless the query is narrow and the host authoritative', () => {
  const single = [candidate('https://forum.example.com/a', 'mechanical keyboard switches typing experiences', 'typing on switches'), candidate('https://forum.example.com/b', 'keyboard switches typing', 'mechanical')];
  const broad = assess('mechanical keyboard switches typing experiences', single);
  assert.equal(broad.sufficient, false);
  assert.ok(broad.reasons.includes('low_diversity'));

  // Narrow: one strong authoritative result answers an identifier query; diversity is not required.
  const narrow = assess('ERR_REQUIRE_ESM node', [candidate('https://nodejs.org/api/errors.html', 'Errors | Node.js: ERR_REQUIRE_ESM', 'ERR_REQUIRE_ESM node require of ES module')]);
  assert.equal(narrow.sufficient, true, JSON.stringify(narrow));

  // The same single result from a non-authoritative host is not enough.
  const narrowWeakHost = assess('ERR_REQUIRE_ESM node', [candidate('https://random-blog.example.net/x', 'ERR_REQUIRE_ESM node fix', 'ERR_REQUIRE_ESM')]);
  assert.equal(narrowWeakHost.sufficient, false);
});

test('evidence quality: semantic providers need fewer of the query words than keyword engines', () => {
  // Each result carries about a third of the query's words: relevant for a semantic provider (≥ 0.25),
  // not for a keyword engine (≥ 0.5).
  const items = [
    candidate('https://a.example.com/1', 'Choosing a message broker', 'throughput notes', ['Kafka keeps a log with ordering.']),
    candidate('https://b.example.com/2', 'Streaming for beginners', 'brokers compared', ['Consumers can replay the log.']),
    candidate('https://c.example.com/3', 'Queues and storage', 'design notes', ['Queues delete messages; durable event storage differs.'])
  ];
  const query = 'durable event log replay ordering semantics';
  assert.equal(assess(query, items, 'semantic').sufficient, true);
  assert.equal(assess(query, items, 'keyword').sufficient, false);
});

test('evidence quality: a comparison needs both sides; disagreement between sources is not penalised', () => {
  const oneSided = [
    candidate('https://a.example.com/pg', 'Postgres for analytics', 'postgres columnar extensions'),
    candidate('https://b.example.com/pg2', 'Postgres analytics tuning', 'postgres parallel query'),
    candidate('https://c.example.com/pg3', 'Why postgres for analytics', 'postgres')
  ];
  const missing = assess('postgres vs mysql for analytics', oneSided);
  assert.equal(missing.sufficient, false);
  assert.ok(missing.reasons.includes('comparison_side_missing'));

  const both = [
    candidate('https://a.example.com/pg', 'Postgres is better than MySQL for analytics', 'postgres wins'),
    candidate('https://b.example.com/my', 'MySQL is better than Postgres for analytics', 'mysql wins'),
    candidate('https://c.example.com/x', 'Postgres vs MySQL analytics benchmarks', 'mixed results')
  ];
  assert.equal(assess('postgres vs mysql for analytics', both).sufficient, true, 'contradicting results are still sufficient evidence');
});

test('evidence quality: includeDomains keeps the one-result rule; no candidates is never sufficient', () => {
  assert.equal(assess('pathlib', [candidate('https://docs.python.org/3/library/pathlib.html', 'pathlib')], 'semantic', ['python.org']).sufficient, true);
  assert.equal(assess('pathlib', []).sufficient, false);
});

test('evidence quality: authority table, vendor sites and includeDomains', () => {
  assert.equal(isAuthoritativeHost('developer.mozilla.org'), true);
  assert.equal(isAuthoritativeHost('docs.rs'), true);
  assert.equal(isAuthoritativeHost('www.nih.gov'.replace(/^www\./, '')), true);
  assert.equal(isAuthoritativeHost('cs.stanford.edu'), true);
  assert.equal(isAuthoritativeHost('valkey.io', ['valkey']), true);
  assert.equal(isAuthoritativeHost('random-blog.example.net', ['valkey']), false);
  assert.equal(isAuthoritativeHost('intranet.example.com', [], ['example.com']), true);
});
