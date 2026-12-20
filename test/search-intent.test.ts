import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyIntent, comparisonSides, isNarrow } from '../src/search/intent.js';

const general = (query: string) => classifyIntent({ query, category: 'general' });

test('intent: one synthetic query per product domain gets the expected class', () => {
  const table: Array<[string, string]> = [
    // software engineering
    ['ERR_MODULE_NOT_FOUND when importing an ESM package', 'technical'],
    ['TypeError: Cannot read properties of undefined (reading map)', 'technical'],
    ['how to configure eslint flat config for typescript monorepo', 'technical'],
    // community research
    ['reddit experiences with mechanical keyboard switches for typing', 'community'],
    ['is a standing desk worth it', 'community'],
    // career development
    ['senior backend engineer salary in berlin', 'career'],
    ['system design interview preparation for staff engineer', 'career'],
    // company research
    ['anthropic funding rounds and valuation history', 'company'],
    ['what is it like working at stripe culture', 'company'],
    // technology adoption and product comparisons
    ['postgres vs mysql for analytics workloads', 'comparison'],
    ['difference between kafka and rabbitmq', 'comparison'],
    ['alternatives to notion for personal knowledge management', 'comparison'],
    // cryptocurrency and time-sensitive
    ['bitcoin price today', 'fresh'],
    ['latest ethereum etf flows news', 'fresh'],
    // academic
    ['dense passage retrieval paper arxiv', 'academic'],
    // general information
    ['how do tides work', 'reference']
  ];
  for (const [query, expected] of table) assert.equal(general(query).intent, expected, query);
});

test('intent: the caller decides category and freshness; intent never overrides them', () => {
  assert.equal(classifyIntent({ query: 'anything at all', category: 'news' }).intent, 'fresh');
  assert.equal(classifyIntent({ query: 'how do tides work', category: 'general', freshness: 'week' }).intent, 'fresh');
  assert.equal(classifyIntent({ query: 'reddit thoughts on rust', category: 'it' }).intent, 'technical');
  assert.equal(classifyIntent({ query: 'cell biology basics', category: 'science' }).intent, 'academic');
});

test('intent: narrow queries are identifiers, exact phrases, specific documents, or domain-restricted', () => {
  for (const query of ['ERR_REQUIRE_ESM', 'ValueError in pandas read_csv', '"headersTimeout"', 'undici@7.30.5 changelog', 'fs.readFile( callback', 'RFC 9110 Retry-After', 'valkey.io default port', 'nodejs docs fs promises']) {
    assert.equal(isNarrow(query), true, query);
  }
  for (const query of ['best laptop for programming', 'how do tides work', 'reddit experiences with standing desks', 'postgres vs mysql']) {
    assert.equal(isNarrow(query), false, query);
  }
  assert.equal(classifyIntent({ query: 'pathlib glob', category: 'general', includeDomains: ['python.org'] }).narrow, true);
});

test('intent: comparison sides are extracted from the common phrasings', () => {
  assert.deepEqual(comparisonSides('postgres vs mysql for analytics'), ['postgres', 'mysql']);
  assert.deepEqual(comparisonSides('difference between kafka and rabbitmq'), ['kafka', 'rabbitmq']);
  assert.deepEqual(comparisonSides('compare bun and deno'), ['bun', 'deno']);
  assert.deepEqual(comparisonSides('react versus vue versus svelte'), ['react', 'vue', 'svelte']);
  assert.equal(comparisonSides('how do tides work'), undefined);
});

test('intent: adversarial input is bounded and never throws', () => {
  for (const query of ['', ' '.repeat(400), 'vs '.repeat(130), 'a'.repeat(400), '‮​ vs \u0000', '"'.repeat(400), 'or or or or or']) {
    const result = classifyIntent({ query, category: 'general' });
    assert.ok(result.intent);
  }
  const started = Date.now();
  classifyIntent({ query: `${'aB'.repeat(200)}`, category: 'general' });
  classifyIntent({ query: `${'x.'.repeat(200)}(`, category: 'general' });
  assert.ok(Date.now() - started < 100, 'no catastrophic backtracking');
});
