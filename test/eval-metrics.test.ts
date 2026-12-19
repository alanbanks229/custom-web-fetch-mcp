import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compilePatterns,
  distinctHosts,
  duplicateRate,
  fetchSuccessRate,
  firstExpectedSourceRank,
  freshnessShare,
  hasAnswer,
  meanReciprocalRank,
  ndcgAtK,
  precisionAtK,
  reciprocalRank,
  sensesCovered
} from '../eval/metrics.js';

const T = true;
const F = false;
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-4, `${actual} ≉ ${expected}`);

test('reciprocal rank and MRR on hand-computed lists', () => {
  assert.equal(reciprocalRank([F, F, T, F]), 1 / 3);
  assert.equal(reciprocalRank([T]), 1);
  assert.equal(reciprocalRank([]), 0);
  assert.equal(reciprocalRank([F, F]), 0);
  // (1/2 + 1 + 0) / 3
  assert.equal(meanReciprocalRank([[F, T], [T], [F, F]]), 0.5);
  assert.equal(meanReciprocalRank([]), 0);
});

test('precision@5 divides by k, also for short lists', () => {
  assert.equal(precisionAtK([T, F, T, F, F, T], 5), 0.4); // the 6th item is outside the cut-off
  assert.equal(precisionAtK([T, F], 5), 0.2);
  assert.equal(precisionAtK([], 5), 0);
});

test('binary nDCG@5 on hand-computed lists', () => {
  // DCG = 1/log2(3) + 1/log2(5) = 0.63093 + 0.43068 = 1.06161; IDCG(2) = 1 + 0.63093 = 1.63093
  close(ndcgAtK([F, T, F, T, F], 5), 1.06161 / 1.63093);
  // With 3 relevant passages known in total: IDCG(3) = 1 + 0.63093 + 0.5 = 2.13093
  close(ndcgAtK([F, T, F, T, F], 5, 3), 1.06161 / 2.13093);
  assert.equal(ndcgAtK([T, F, F, F, F], 5), 1);
  assert.equal(ndcgAtK([F, F, F, F, F], 5), 0);
  // A relevant item below the cut-off contributes nothing, but counts for the ideal ordering.
  assert.equal(ndcgAtK([F, F, F, F, F, T], 5), 0);
});

test('answer-bearing recall: any pattern, or all patterns across passages', () => {
  const patterns = compilePatterns(['unidirectional|one-way', 'bidirectional|full-duplex']);
  assert.equal(hasAnswer(['SSE is ONE-WAY from server to client.'], patterns), true);
  assert.equal(hasAnswer(['SSE is one-way from server to client.'], patterns, 'all'), false);
  assert.equal(hasAnswer(['SSE is one-way.', 'WebSockets are full-duplex.'], patterns, 'all'), true);
  assert.equal(hasAnswer(['anything'], []), false);
});

test('expected-source rank ignores scheme and www and is case-insensitive', () => {
  assert.equal(firstExpectedSourceRank(['https://www.example.com/x', 'https://NodeJS.org/api/fs.html'], ['nodejs.org/api/fs']), 2);
  assert.equal(firstExpectedSourceRank(['https://example.com/'], ['nodejs.org']), undefined);
  assert.equal(firstExpectedSourceRank(['https://example.com/'], []), undefined);
});

test('duplicate rate, host diversity, fetch success', () => {
  // Pairs: (1,2) identical, (1,3) and (2,3) disjoint → 1 of 3.
  assert.equal(duplicateRate(['alpha beta gamma delta', 'alpha beta gamma delta', 'zeta eta theta iota']), 1 / 3);
  assert.equal(duplicateRate(['only one']), 0);
  assert.equal(distinctHosts(['https://www.a.com/1', 'https://a.com/2', 'https://b.org/', 'not a url']), 2);
  assert.equal(fetchSuccessRate(3, 4), 0.75);
  assert.equal(fetchSuccessRate(0, 0), undefined);
});

test('freshness share counts undated sources as outside the window', () => {
  const asOf = new Date('2026-01-15T23:59:59Z');
  assert.equal(freshnessShare(['2026-01-10T00:00:00Z', undefined, '2025-01-01T00:00:00Z'], asOf, 7), 1 / 3);
  assert.equal(freshnessShare([], asOf, 7), undefined);
});

test('senses covered by what the caller sees', () => {
  const senses = { planet: 'planet', element: 'chemical element|\\bHg\\b' };
  assert.deepEqual(sensesCovered(['Mercury is the smallest planet.', 'Symbol Hg.'], senses), ['planet', 'element']);
  assert.deepEqual(sensesCovered(['Freddie Mercury'], senses), []);
});
