import test from 'node:test';
import assert from 'node:assert/strict';

import type { Chunk } from '../src/search/chunker.js';
import {
  NAV_PENALTY_ENABLED,
  extractPhrases,
  isNavigationLike,
  rankLexical,
  tokenize,
  type LexicalDoc
} from '../src/search/lexical.js';

function chunk(sourceIndex: number, index: number, text: string, headingPath: string[] = [], kind: Chunk['kind'] = 'prose'): Chunk {
  return { sourceIndex, index, headingPath, text, kind };
}

function doc(c: Chunk, title = 'Untitled page'): LexicalDoc {
  return { chunk: c, title };
}

const scoreOf = (result: ReturnType<typeof rankLexical>, sourceIndex: number, index: number) =>
  result.ranked.find((s) => s.chunk.sourceIndex === sourceIndex && s.chunk.index === index)?.score;

// ── Tokenizer ─────────────────────────────────────────────────────────────────────────────────

test('lexical tokenizer: identifiers survive whole and are also split into parts and pieces', () => {
  assert.deepEqual(tokenize('fs.readFile'), ['fs.readfile', 'fs', 'readfile', 'read', 'file']);
  assert.deepEqual(tokenize('ERR_MODULE_NOT_FOUND'), ['err_module_not_found', 'err', 'module', 'not', 'found']);
  assert.deepEqual(tokenize('C++'), ['c++', 'c']);
  assert.deepEqual(tokenize('v24.14.0'), ['v24.14.0', 'v24', '14', '0']);
  assert.deepEqual(tokenize('@scope/pkg'), ['scope/pkg', 'scope', 'pkg']);
  assert.deepEqual(tokenize("don't"), ["don't", 'don', 't']);
  assert.deepEqual(tokenize('XMLHttpRequest'), ['xmlhttprequest', 'xml', 'http', 'request']);
  // NFKC: full-width input gives the same tokens.
  assert.deepEqual(tokenize('ｆｓ．ｒｅａｄＦｉｌｅ'), tokenize('fs.readFile'));
  // Each occurrence of a compound counts once per token it produces.
  assert.deepEqual(tokenize('fs.readFile fs.readFile').filter((t) => t === 'fs'), ['fs', 'fs']);
});

test('lexical tokenizer: CJK runs become character bigrams', () => {
  assert.deepEqual(tokenize('日本語のテスト'), ['日本', '本語', '語の', 'のテ', 'テス', 'スト']);
  assert.deepEqual(tokenize('Node.jsの使い方'), ['node.js', 'node', 'js', 'の使', '使い', 'い方']);
  assert.deepEqual(tokenize('字'), ['字']);
});

test('lexical tokenizer: minimal plural stemming', () => {
  const pairs: [string, string][] = [
    ['files', 'file'],
    ['modules', 'module'],
    ['types', 'type'],
    ['packages', 'package'],
    ['values', 'value'],
    ['releases', 'release'],
    ['classes', 'class'],
    ['boxes', 'box'],
    ['policies', 'policy']
  ];
  for (const [plural, singular] of pairs) {
    assert.deepEqual(tokenize(plural), tokenize(singular), `${plural} / ${singular}`);
    assert.deepEqual(tokenize(plural), [singular]);
  }

  for (const word of ['status', 'analysis', 'process', 'this']) assert.deepEqual(tokenize(word), [word]);
  assert.deepEqual(tokenize('FILES'), ['file']);
  assert.deepEqual(tokenize('gas bus v2s'), ['gas', 'bus', 'v2s'], 'three letters or fewer, or not purely alphabetic: unchanged');
});

test('lexical tokenizer: query stopwords are removed unless nothing would be left', () => {
  assert.deepEqual(tokenize('how to read a file in node', { query: true }), ['read', 'file', 'node']);
  assert.deepEqual(tokenize('how to read a file in node'), ['how', 'to', 'read', 'a', 'file', 'in', 'node']);
  assert.deepEqual(tokenize('to be or not to be', { query: true }), ['to', 'be', 'or', 'not', 'to', 'be']);
  // Stopwords are checked before stemming ("does" is not left behind as "doe").
  assert.deepEqual(tokenize('does it work', { query: true }), ['work']);
});

test('lexical: extractPhrases returns the contents of double-quoted spans', () => {
  assert.deepEqual(extractPhrases('node "raw buffer" is "returned" ""'), ['raw buffer', 'returned']);
  assert.deepEqual(extractPhrases('no phrases'), []);
  assert.deepEqual(extractPhrases('one "unclosed phrase'), []);
});

// ── BM25 ──────────────────────────────────────────────────────────────────────────────────────

test('lexical BM25: 4-passage corpus with hand-computed scores', () => {
  // Query terms: alpha, beta. Titles contain no query term.
  //   P0 (S0 #0) body "alpha beta gamma"           len 3, tf alpha 1, tf beta 1
  //   P1 (S0 #1) body "alpha alpha delta delta"    len 4, tf alpha 2
  //   P2 (S1 #0) heading "Beta", body "gamma delta" len 2, tf' beta = 2 × 1 (heading weight 2)
  //   P3 (S1 #1) body "epsilon zeta eta theta iota kappa" len 6, no term
  // N = 4, avg len = 15 / 4 = 3.75; df(alpha) = 2 (P0, P1), df(beta) = 2 (P0, P2)
  // idf = ln(1 + (4 − 2 + 0.5) / (2 + 0.5)) = ln 2 = 0.693147
  // norm(len) = k1 · (1 − b + b · len / avg) with k1 = 1.2, b = 0.75
  //   P0: norm = 1.2 · (0.25 + 0.75 · 3/3.75) = 1.02
  //       alpha = 0.693147 · 1 · 2.2 / (1 + 1.02) = 0.754912; beta the same → 1.509825 (1.5098)
  //   P1: norm = 1.2 · (0.25 + 0.75 · 4/3.75) = 1.26
  //       alpha = 0.693147 · 2 · 2.2 / (2 + 1.26) = 0.935536 (0.9355)
  //   P2: norm = 1.2 · (0.25 + 0.75 · 2/3.75) = 0.78
  //       beta = 0.693147 · 2 · 2.2 / (2 + 0.78) = 1.097067 (1.0971)
  //   P3: 0
  const docs = [
    doc(chunk(0, 0, 'alpha beta gamma'), 'First'),
    doc(chunk(0, 1, 'alpha alpha delta delta'), 'First'),
    doc(chunk(1, 0, 'gamma delta', ['Beta']), 'Second'),
    doc(chunk(1, 1, 'epsilon zeta eta theta iota kappa'), 'Second')
  ];
  const result = rankLexical(['alpha beta'], docs);
  assert.equal(result.allZero, false);
  assert.deepEqual(
    result.ranked.map((s) => [s.chunk.sourceIndex, s.chunk.index, Number(s.score.toFixed(4))]),
    [
      [0, 0, 1.5098],
      [1, 0, 1.0971],
      [0, 1, 0.9355],
      [1, 1, 0]
    ]
  );

  // Alternates add their terms; the title field counts with weight 1.
  //   query terms alpha, beta, gamma: df(gamma) = 2 (P0, P2) → same idf
  //   P2 gains gamma tf 1: 0.693147 · 2.2 / (1 + 0.78) = 0.856698 → 1.953765 (1.9538)
  const withAlternate = rankLexical(['alpha beta', 'gamma'], docs);
  assert.equal(Number(scoreOf(withAlternate, 1, 0)?.toFixed(4)), 1.9538);
});

test('lexical BM25: a heading match outranks an otherwise equal body match', () => {
  // Same body length (7 tokens); the term is in the heading of one passage and the body of the other.
  // The heading passage is the later source, so the tie-break cannot explain the order.
  const docs = [
    doc(chunk(0, 0, 'run the install command from a terminal', ['Overview'])),
    doc(chunk(1, 0, 'run the command from a terminal window', ['Install']))
  ];
  const result = rankLexical(['install'], docs);
  assert.deepEqual(result.ranked.map((s) => s.chunk.sourceIndex), [1, 0]);
  assert.ok(result.ranked[0].score > result.ranked[1].score);
});

test('lexical BM25: a quoted phrase multiplies the score by 1.25 when present', () => {
  const docs = [
    doc(chunk(0, 0, 'If no encoding is given, the raw buffer is returned to the caller.')),
    doc(chunk(1, 0, 'The buffer is raw when nothing else is returned to the caller.')),
    doc(chunk(2, 0, 'Unrelated passage about streams and pipes.'))
  ];
  const plain = rankLexical(['raw buffer returned'], docs);
  const quoted = rankLexical(['"raw buffer" returned'], docs);
  const ratio = (s: number, i: number) => (scoreOf(quoted, s, i) ?? 0) / (scoreOf(plain, s, i) ?? 1);
  assert.equal(Number(ratio(0, 0).toFixed(6)), 1.25);
  assert.equal(Number(ratio(1, 0).toFixed(6)), 1);
  // Case-insensitive, whitespace-tolerant.
  const upper = rankLexical(['"RAW   Buffer" returned'], docs);
  assert.equal(scoreOf(upper, 0, 0), scoreOf(quoted, 0, 0));
});

test('lexical BM25: a navigation-like passage is penalised (code and tables are not)', () => {
  const nav = ['Home', 'Docs', 'API reference', 'Install guide', 'Blog', 'Contact'].join('\n');
  assert.equal(NAV_PENALTY_ENABLED, true);
  assert.equal(isNavigationLike(chunk(0, 0, nav)), true);
  assert.equal(isNavigationLike(chunk(0, 0, nav, [], 'code')), false);
  assert.equal(isNavigationLike(chunk(0, 0, 'Install it.\nThen run it.\nA\nB\nC')), false, 'sentence punctuation');
  assert.equal(isNavigationLike(chunk(0, 0, 'Home\nDocs\nInstall\nBlog')), false, 'fewer than 5 lines');
  assert.equal(isNavigationLike(chunk(0, 0, `${'long line of words without a stop '.repeat(2)}\n`.repeat(5))), false, 'long lines');

  const docs = [doc(chunk(0, 0, nav)), doc(chunk(1, 0, 'The install guide explains every step of the setup in detail.'))];
  const on = rankLexical(['install guide'], docs);
  const off = rankLexical(['install guide'], docs, { navPenalty: false });
  assert.equal(Number(((scoreOf(on, 0, 0) ?? 0) / (scoreOf(off, 0, 0) ?? 1)).toFixed(6)), 0.5);
  assert.equal(scoreOf(on, 1, 0), scoreOf(off, 1, 0));
});

test('lexical BM25: no query term anywhere → allZero and one lead passage per source in source order', () => {
  const docs = [
    doc(chunk(2, 1, 'second passage of source two')),
    doc(chunk(0, 1, 'second passage of source zero')),
    doc(chunk(2, 0, 'first passage of source two')),
    doc(chunk(1, 0, 'only passage of source one')),
    doc(chunk(0, 0, 'first passage of source zero'))
  ];
  const result = rankLexical(['kubernetes readiness'], docs);
  assert.equal(result.allZero, true);
  assert.deepEqual(
    result.ranked.map((s) => [s.chunk.sourceIndex, s.chunk.index, s.score]),
    [
      [0, 0, 0],
      [1, 0, 0],
      [2, 0, 0]
    ]
  );

  assert.deepEqual(rankLexical(['anything'], []), { ranked: [], allZero: false });
  assert.equal(rankLexical(['!!!'], docs).allZero, true, 'a query without tokens matches nothing');
});

test('lexical BM25: ties are resolved by source order, then passage index', () => {
  const text = 'the same text about caching headers';
  const docs = [doc(chunk(1, 1, text)), doc(chunk(1, 0, text)), doc(chunk(0, 2, text)), doc(chunk(0, 0, 'nothing relevant here'))];
  const result = rankLexical(['caching headers'], docs);
  assert.deepEqual(
    result.ranked.map((s) => [s.chunk.sourceIndex, s.chunk.index]),
    [
      [0, 2],
      [1, 0],
      [1, 1],
      [0, 0]
    ]
  );
});

test('lexical BM25: 3,000 passages are ranked in under 150 ms, deterministically', () => {
  const vocabulary = [
    'request', 'response', 'buffer', 'stream', 'encoding', 'readFile', 'callback', 'promise', 'error', 'module',
    'package', 'install', 'version', 'release', 'config', 'server', 'client', 'header', 'cache', 'timeout',
    'fs.readFile', 'ERR_MODULE_NOT_FOUND', 'utf8', 'returns', 'default', 'option', 'value', 'types', 'policy', 'process'
  ];
  let seed = 7;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
  const docs: LexicalDoc[] = [];
  for (let i = 0; i < 3_000; i += 1) {
    const words: string[] = [];
    let length = 0;
    while (length < 850) {
      const word = vocabulary[Math.floor(next() * vocabulary.length)];
      words.push(word);
      length += word.length + 1;
    }

    docs.push(doc(chunk(i % 8, Math.floor(i / 8), `${words.join(' ')}.`, ['Docs', `Section ${i % 40}`]), `Page ${i % 8} title`));
  }

  const queries = ['node fs.readFile default encoding returns buffer', 'readFile utf8 "raw buffer"'];
  // Best of three: `npm test` runs test files in parallel, so a single sample measures the
  // scheduler as much as the ranker (~40 ms alone on the development machine).
  const runs: { elapsed: number; result: ReturnType<typeof rankLexical> }[] = [];
  for (let i = 0; i < 3; i += 1) {
    const started = performance.now();
    const result = rankLexical(queries, docs);
    runs.push({ elapsed: performance.now() - started, result });
  }

  const best = Math.min(...runs.map((run) => run.elapsed));
  assert.equal(runs[0].result.ranked.length, 3_000);
  assert.ok(best < 150, `${best.toFixed(1)} ms`);
  assert.deepEqual(runs[1].result, runs[0].result);
  assert.deepEqual(runs[2].result, runs[0].result);
});
