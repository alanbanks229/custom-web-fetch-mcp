import test from 'node:test';
import assert from 'node:assert/strict';

import { estimateTokens } from '../src/search/budget.js';
import { chunkDocument, type Chunk, type ScoredChunk } from '../src/search/chunker.js';
import {
  BUDGET_STOP_FACTOR,
  EVIDENCE_POOL_BALANCED,
  jaccard,
  selectEvidence,
  type SelectedPassage
} from '../src/search/evidence.js';

let unique = 0;
/** Text of `words` tokens that share nothing with any other generated text. */
function distinct(words = 20): string {
  unique += 1;
  return Array.from({ length: words }, (_, i) => `w${unique}x${i}`).join(' ');
}

function scored(sourceIndex: number, index: number, text = distinct(), score = 1): ScoredChunk {
  const chunk: Chunk = { sourceIndex, index, headingPath: [`H${sourceIndex}`], text, kind: 'prose' };
  return { chunk, score };
}

const everything = () => true;
const BIG = 100_000;
const pick = (passages: readonly SelectedPassage[]) => passages.map((p) => [p.sourceIndex, p.firstIndex]);

test('evidence: two near-identical passages from different sources → one kept, corroboratedBy set', () => {
  const shared = 'If no encoding is specified then the raw buffer is returned to the callback function';
  const ranked = [scored(0, 3, shared), scored(1, 7, `${shared} here`), scored(2, 0)];
  assert.ok(jaccard(new Set(['a', 'b']), new Set(['a', 'b'])) === 1);
  const selected = selectEvidence(ranked, { pool: 16, budgetTokens: BIG, eligible: everything });
  assert.deepEqual(pick(selected), [
    [0, 3],
    [2, 0]
  ]);
  assert.deepEqual(selected[0].corroboratedBy, [1]);
  assert.deepEqual(selected[1].corroboratedBy, []);
});

test('evidence: near-identical passages from the same source → the second is skipped without corroboration', () => {
  const shared = 'Readiness probes tell the load balancer when a container can take traffic';
  const ranked = [scored(0, 1, shared), scored(0, 9, shared), scored(1, 0)];
  const selected = selectEvidence(ranked, { pool: 16, budgetTokens: BIG, eligible: everything });
  assert.deepEqual(pick(selected), [
    [0, 1],
    [1, 0]
  ]);
  assert.deepEqual(selected[0].corroboratedBy, []);
});

test('evidence: one source with ranks 1–6 and another with 7–8 → the second is represented before the first source’s sixth', () => {
  // Pool of 8: rel = 1 − r/8. A5: 0.375 × 0.85^5 = 0.166 < B6: 0.25 × 0.85^0 = 0.25.
  const ranked = [...Array.from({ length: 6 }, (_, i) => scored(0, i * 2)), scored(1, 0), scored(1, 2)];
  const selected = selectEvidence(ranked, { pool: 16, budgetTokens: BIG, eligible: everything });
  const order = pick(selected);
  const firstOfB = order.findIndex(([s]) => s === 1);
  const sixthOfA = order.findIndex(([s, i]) => s === 0 && i === 10);
  assert.ok(firstOfB >= 0 && firstOfB < sixthOfA, JSON.stringify(order));
  assert.deepEqual(order.slice(0, 5), [
    [0, 0],
    [0, 2],
    [0, 4],
    [0, 6],
    [0, 8]
  ]);
});

test('evidence: a clearly dominant single source still supplies most passages', () => {
  // Source 0 holds ranks 1–12, source 1 ranks 13–16; the budget stops selection at 8 passages.
  const ranked = [...Array.from({ length: 12 }, (_, i) => scored(0, i * 2)), ...Array.from({ length: 4 }, (_, i) => scored(1, i * 2))];
  const cost = estimateTokens(JSON.stringify(ranked[0].chunk.text));
  const selected = selectEvidence(ranked, { pool: EVIDENCE_POOL_BALANCED, budgetTokens: Math.floor((8 * cost) / BUDGET_STOP_FACTOR), eligible: everything });
  assert.equal(selected.length, 8);
  const fromFirst = selected.filter((p) => p.sourceIndex === 0).length;
  assert.ok(fromFirst >= 6, `source 0 supplied ${fromFirst} of 8`);
  assert.ok(fromFirst < 8, 'but the other source is heard');
});

test('evidence: eligibility decides, not the score', () => {
  const ranked = [scored(0, 0, distinct(), 5), scored(1, 0, distinct(), 0), scored(2, 0, distinct(), 3)];
  const notSource0 = (chunk: Chunk) => chunk.sourceIndex !== 0;
  const selected = selectEvidence(ranked, { pool: 16, budgetTokens: BIG, eligible: notSource0 });
  assert.ok(!selected.some((p) => p.sourceIndex === 0), 'an ineligible passage is never selected');
  assert.ok(selected.some((p) => p.sourceIndex === 1), 'an eligible passage with score 0 can be selected (neural case)');
  // Ranks are positions in the pool of eligible passages.
  assert.deepEqual(selected.map((p) => [p.sourceIndex, p.rank]), [
    [1, 1],
    [2, 2]
  ]);

  // The pool is the first `pool` eligible entries.
  const many = Array.from({ length: 30 }, (_, i) => scored(i, 0));
  const pooled = selectEvidence(many, { pool: 4, budgetTokens: BIG, eligible: (c) => c.sourceIndex % 2 === 1 });
  assert.deepEqual(pooled.map((p) => p.sourceIndex).sort((a, b) => a - b), [1, 3, 5, 7]);
});

test('evidence: adjacent passages of one source are merged with the better rank', () => {
  const a = scored(0, 4);
  const b = scored(1, 0);
  const c = scored(0, 3);
  const d = scored(0, 5);
  const selected = selectEvidence([a, b, c, d], { pool: 16, budgetTokens: BIG, eligible: everything });
  assert.equal(selected.length, 2);
  assert.deepEqual(selected[0], {
    sourceIndex: 0,
    firstIndex: 3,
    headingPath: ['H0'],
    text: [c.chunk.text, a.chunk.text, d.chunk.text].join('\n\n'),
    rank: 1,
    corroboratedBy: []
  });
  assert.equal(selected[1].sourceIndex, 1);
  assert.equal(selected[1].rank, 2);
});

test('evidence: selection stops near 1.2 × budget', () => {
  const ranked = Array.from({ length: 16 }, (_, i) => scored(i, 0, distinct(30)));
  const cost = estimateTokens(JSON.stringify(ranked[0].chunk.text));
  const budget = 5 * cost;
  const selected = selectEvidence(ranked, { pool: 16, budgetTokens: budget, eligible: everything });
  const spent = selected.reduce((sum, p) => sum + estimateTokens(JSON.stringify(p.text)), 0);
  assert.equal(selected.length, 6);
  assert.ok(spent >= BUDGET_STOP_FACTOR * budget && spent < BUDGET_STOP_FACTOR * budget + cost, `${spent} vs ${budget}`);

  // An oversized passage counts at most one budget, so it cannot end selection on its own.
  const huge = scored(99, 0, 'x'.repeat(50_000));
  const withHuge = selectEvidence([huge, ...ranked], { pool: 16, budgetTokens: budget, eligible: everything });
  assert.equal(withHuge[0].sourceIndex, 99);
  assert.ok(withHuge.length > 1);
});

test('evidence: diversity false is plain top-N in rank order', () => {
  const shared = 'the same words in both passages about caching headers and validators';
  const ranked = [scored(0, 0, shared), scored(0, 1, shared), scored(1, 0), scored(0, 2), scored(2, 5)];
  const cost = estimateTokens(JSON.stringify(ranked[2].chunk.text));
  const selected = selectEvidence(ranked, { pool: 16, budgetTokens: BIG, eligible: everything, diversity: false });
  assert.deepEqual(pick(selected), pick(ranked.map((r) => ({ sourceIndex: r.chunk.sourceIndex, firstIndex: r.chunk.index }) as SelectedPassage)));
  assert.deepEqual(selected.map((p) => p.rank), [1, 2, 3, 4, 5]);
  const limited = selectEvidence(ranked, { pool: 16, budgetTokens: Math.ceil((2 * cost) / BUDGET_STOP_FACTOR), eligible: everything, diversity: false });
  assert.ok(limited.length >= 1 && limited.length < 5);
  assert.deepEqual(pick(limited), pick(selected).slice(0, limited.length));
});

test('evidence: empty input → []; deterministic', () => {
  assert.deepEqual(selectEvidence([], { pool: 16, budgetTokens: 2_500, eligible: everything }), []);
  assert.deepEqual(selectEvidence([scored(0, 0)], { pool: 16, budgetTokens: 2_500, eligible: () => false }), []);

  const ranked = Array.from({ length: 24 }, (_, i) => scored(i % 5, i, i % 7 === 0 ? 'shared words about the same topic here' : distinct()));
  const options = { pool: 24, budgetTokens: 1_000, eligible: everything };
  assert.deepEqual(selectEvidence(ranked, options), selectEvidence(ranked, options));
});

const normalise = (text: string) => text.replace(/\s+/g, ' ').trim();

test('evidence: a detached passage (a heading line before it) is not merged into its predecessor', () => {
  const a = scored(0, 3);
  const b = scored(0, 4);
  const detached: ScoredChunk = { chunk: { ...b.chunk, headingPath: ['H0', 'Next'], detached: true }, score: 1 };
  const c = scored(0, 5);
  const selected = selectEvidence([detached, a, c], { pool: 16, budgetTokens: BIG, eligible: everything });
  // 3 and 4 stay apart; 4 and 5 are contiguous and merge, at 4's (better) position.
  assert.deepEqual(
    selected.map((p) => [p.firstIndex, p.headingPath, p.text, p.rank]),
    [
      [4, ['H0', 'Next'], `${b.chunk.text}\n\n${c.chunk.text}`, 1],
      [3, ['H0'], a.chunk.text, 2]
    ]
  );
});

test('evidence: every passage selected from a chunked page is a verbatim span of it, also across headings', () => {
  // Distinct words per paragraph, so no passage is dropped as a near-duplicate of another.
  const para = (topic: string, n: number) => `Paragraph ${n} about ${topic}: ${distinct(18)}.`;
  const markdown = [
    '# Widget',
    '## Overview',
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => para('the widget', n)),
    '## Timeouts',
    'The widget frobnicate call has a default timeout of 30 seconds; pass timeoutMs to change it.',
    '## Other',
    ...[1, 2, 3].map((n) => para('widget internals', n))
  ].join('\n\n');
  const { chunks } = chunkDocument(markdown, 0);
  assert.ok(chunks.length >= 4);
  assert.ok(chunks.some((c, i) => i > 0 && !c.detached), 'the page has contiguous neighbours');
  assert.ok(chunks.filter((c) => c.detached).length >= 2, 'and heading-separated ones');

  const page = normalise(markdown);
  const ranked = chunks.map((chunk) => ({ chunk, score: 1 }));
  for (const diversity of [true, false]) {
    const selected = selectEvidence(ranked, { pool: 16, budgetTokens: BIG, eligible: everything, diversity });
    assert.equal(selected.length < chunks.length, diversity, 'diversity merges the contiguous neighbours; top-N does not merge');
    for (const passage of selected) assert.ok(page.includes(normalise(passage.text)), `passage ${passage.firstIndex} is verbatim`);
    // Nothing is lost: every chunk is in some passage, and no passage spans a heading.
    assert.equal(normalise(selected.map((p) => p.text).join(' ')).length, normalise(chunks.map((c) => c.text).join(' ')).length);
    for (const passage of selected) assert.ok(!passage.text.includes('#'), 'no heading line inside a passage');
  }
});

test('evidence: merging never makes a passage non-verbatim, also next to split fences and tables', () => {
  // Every chunk, including each piece of a split fence or table, is a verbatim span of the page
  // (no re-wrapped fence lines, no repeated header rows). Merging must add no violation of its own:
  // a selected passage is verbatim exactly when every chunk merged into it is, so every one is.
  const para = (n: number) => `Paragraph ${n}: ${distinct(18)}.`;
  const code = ['```js', ...Array.from({ length: 80 }, (_, i) => `const v${i} = ${distinct(2).replace(' ', '_')};`), '```'].join('\n');
  const header = '| Name | Value |';
  const separator = '|---|---|';
  const rows = Array.from({ length: 60 }, (_, i) => `| r${i} | ${distinct(3)} |`);
  const sentences = Array.from({ length: 14 }, () => `${distinct(12)}.`).join(' ');
  const markdown = [
    '# Page',
    ...[1, 2, 3].map(para),
    code,
    ...[4, 5].map(para),
    '## Table',
    [header, separator, ...rows].join('\n'),
    para(6),
    '## Prose',
    sentences,
    ...[7, 8, 9, 10, 11, 12].map(para)
  ].join('\n\n');
  const { chunks } = chunkDocument(markdown, 0);
  const page = normalise(markdown);
  const verbatim = (text: string) => page.includes(normalise(text));
  assert.ok(chunks.some((c) => c.kind === 'code' && c.detached), 'the fence is split');
  assert.ok(chunks.some((c) => c.kind === 'table' && c.detached), 'the table is split');

  const ranked = chunks.map((chunk) => ({ chunk, score: 1 }));
  const selected = selectEvidence(ranked, { pool: chunks.length, budgetTokens: BIG, eligible: everything });
  let merged = 0;
  for (const passage of selected) {
    // The chunks merged into this passage: consecutive from firstIndex, joined by a blank line.
    const members: Chunk[] = [];
    for (let i = passage.firstIndex; i < chunks.length; i += 1) {
      members.push(chunks[i]);
      if (members.map((c) => c.text).join('\n\n') === passage.text) break;
    }

    assert.equal(members.map((c) => c.text).join('\n\n'), passage.text, `passage ${passage.firstIndex} is a run of chunks`);
    if (members.length > 1) merged += 1;
    assert.equal(verbatim(passage.text), members.every((c) => verbatim(c.text)), `passage ${passage.firstIndex}`);
    // A passage built only from prose (no fence or table piece) is always verbatim.
    if (members.every((c) => c.kind === 'prose')) assert.ok(verbatim(passage.text), `prose passage ${passage.firstIndex}`);
    assert.ok(verbatim(passage.text), `passage ${passage.firstIndex} is verbatim`);
  }

  assert.ok(merged >= 2, `contiguous neighbours were merged (${merged})`);
});
