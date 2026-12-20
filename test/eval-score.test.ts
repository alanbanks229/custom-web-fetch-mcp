import assert from 'node:assert/strict';
import dns from 'node:dns';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadTasks } from '../eval/common.js';
import { answerPassagesLost, buildVariant, comparePair, cutToTokens, errorForFailure, readSnapshot, replayTask, scoreSnapshot } from '../eval/score.js';
import type { Reranker } from '../src/search/reranker.js';
import { estimateTokens } from '../src/search/budget.js';
import { classifyFetchError } from '../src/search/retrieval.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'eval');
const SNAPSHOT = path.join(FIXTURES, 'snapshots', '2026-01-15');
const tasks = () => loadTasks(path.join(FIXTURES, 'tasks.jsonl'));

/** Makes every outbound path throw (and counts attempts) while `run` executes. */
async function withoutNetwork<T>(run: () => Promise<T>): Promise<{ value: T; attempts: string[] }> {
  const attempts: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalConnect = net.Socket.prototype.connect;
  const originalLookup = dns.lookup;
  const originalPromisesLookup = dns.promises.lookup;
  globalThis.fetch = (async (input: unknown) => {
    attempts.push(`fetch ${String(input)}`);
    throw new Error('network disabled in this test');
  }) as typeof fetch;
  net.Socket.prototype.connect = function connect(...args: unknown[]) {
    attempts.push(`connect ${JSON.stringify(args[0])}`);
    throw new Error('network disabled in this test');
  } as typeof net.Socket.prototype.connect;
  (dns as { lookup: unknown }).lookup = (...args: unknown[]) => {
    attempts.push(`lookup ${String(args[0])}`);
    throw new Error('network disabled in this test');
  };
  (dns.promises as { lookup: unknown }).lookup = async (host: string) => {
    attempts.push(`lookup ${host}`);
    throw new Error('network disabled in this test');
  };
  try {
    return { value: await run(), attempts };
  } finally {
    globalThis.fetch = originalFetch;
    net.Socket.prototype.connect = originalConnect;
    (dns as { lookup: unknown }).lookup = originalLookup;
    (dns.promises as { lookup: unknown }).lookup = originalPromisesLookup;
  }
}

test('eval:score is offline: scoring the fixture snapshot attempts no network access', async () => {
  const { value, attempts } = await withoutNetwork(() => scoreSnapshot({ snapshotDir: SNAPSHOT, tasks: tasks() }));
  assert.deepEqual(attempts, []);
  assert.equal(value.scores.length, 4);
  assert.match(value.markdown, /^# Evaluation report — snapshot 2026-01-15/);
});

test('engine_failure tasks are excluded from ranking comparisons and counted in the search stage', async () => {
  const { scores, markdown } = await scoreSnapshot({ snapshotDir: SNAPSHOT, tasks: tasks() });
  const failed = scores.find((score) => score.task.id === 'FX-3');
  assert.equal(failed?.status, 'engine_failure');
  assert.equal(failed?.variants, undefined);

  // Search stage, heldout: 2 tasks, 1 engine failure counted as a miss.
  assert.match(markdown, /## Search stage[\s\S]*?\| heldout \| 2 \| 1 \| 1\/2 \(50%\) \|/);
  // Retrieval and evidence: heldout has only FX-2 left.
  assert.match(markdown, /## Retrieval stage[\s\S]*?\| heldout \| 1 \|/);
  assert.match(markdown, /### heldout — budget 2500\n\n[^\n]+\n[^\n]+\n\| A \| 0\/1 \(0%\) \|/);
  assert.match(markdown, /## Gate G4 \(budget 2500\)[\s\S]*?\| heldout \| 1 \| 0 \| 1 \| 1 \| 1 \| 0 \| fail \|/);
  assert.match(markdown, /\| FX-3 \| troubleshooting \| engine_failure \|/);
});

test('the report has separate dev and heldout tables, and --split limits it to one', async () => {
  const all = await scoreSnapshot({ snapshotDir: SNAPSHOT, tasks: tasks() });
  for (const heading of ['### dev — budget 800', '### heldout — budget 800', '### dev — budget 6000', '### heldout — budget 6000']) {
    assert.ok(all.markdown.includes(heading), heading);
  }
  assert.match(all.markdown, /## Per task \(budget 2500\)[\s\S]*### dev[\s\S]*\| FX-1 \|[\s\S]*### heldout[\s\S]*\| FX-2 \|/);

  const dev = await scoreSnapshot({ snapshotDir: SNAPSHOT, tasks: tasks(), split: 'dev' });
  assert.ok(!dev.markdown.includes('heldout'));
  assert.deepEqual(dev.scores.map((score) => score.task.id), ['FX-1', 'FX-4']);
});

test('variants behave as designed on the fixture', async () => {
  const { scores } = await scoreSnapshot({ snapshotDir: SNAPSHOT, tasks: tasks() });
  const at = (id: string, variant: 'A' | 'B' | 'C' | 'C0' | 'E', budget = 2500) => scores.find((s) => s.task.id === id)?.variants?.get(budget)?.get(variant);
  // FX-1: the answer sits in the middle of the docs page; the Brave-only snippet carrying it was dropped.
  assert.equal(at('FX-1', 'A')?.hasAnswer, false);
  assert.equal(at('FX-1', 'C')?.hasAnswer, true);
  assert.equal(at('FX-1', 'C')?.firstAnswerRank, 1);
  // FX-4: the answer is only in the search snippet.
  assert.equal(at('FX-4', 'A')?.hasAnswer, true);
  assert.equal(at('FX-4', 'C')?.hasAnswer, false);
  // FX-2: the top result failed with 403; the answer is on the third result.
  const fx2 = scores.find((s) => s.task.id === 'FX-2');
  assert.equal(fx2?.sourceRank, 3);
  assert.equal(fx2?.pagesAttempted, 3);
  assert.equal(fx2?.pagesRead, 2);
  assert.equal(fx2?.expectedRead, true);
  assert.equal(fx2?.replayMisses, 0);
  // Every packed result stays within its budget.
  for (const score of scores) for (const [budget, variants] of score.variants ?? []) for (const m of variants.values()) assert.ok(m.estimated <= budget);
});

test('replayed variant C reads the same pages and lists the same sources as the live pipeline', async () => {
  const { tasks: snapshots } = readSnapshot(SNAPSHOT);
  for (const task of tasks().filter((t) => t.id !== 'FX-3')) {
    const snapshot = snapshots.get(task.id);
    assert.ok(snapshot?.live);
    const replay = await replayTask(task, snapshot);
    const result = await buildVariant(replay, 'C', 2500);
    assert.deepEqual(
      result.sources.map((source) => ({ url: source.url, retrieval: source.retrieval, ...(source.failure ? { failure: source.failure } : {}) })),
      snapshot.live.sources,
      task.id
    );
  }
});

test('recorded failure codes replay as the errors the fetcher throws', () => {
  for (const code of ['http_403', 'http_429', 'timeout', 'unsafe_url', 'too_large', 'unsupported_type', 'network']) {
    assert.equal(classifyFetchError(errorForFailure(code)), code);
  }
});

test('variant B cuts each page from the top within its token share', () => {
  const text = `${'line of text\n'.repeat(200)}tail`;
  const cut = cutToTokens(text, 100);
  assert.ok(estimateTokens(JSON.stringify(cut)) <= 100);
  assert.ok(text.startsWith(cut));
  assert.ok(cut.length > 200);
  assert.equal(cutToTokens('short', 100), 'short');
});

test('variant D: scored with the given reranker, compared with C, absent without one', async () => {
  // A stand-in for the neural reranker: reverses the shortlist and reports every pair as scored.
  const calls: number[] = [];
  const reversing: Reranker = {
    rerank: async (_query, shortlist) => {
      calls.push(shortlist.length);
      return { ranked: [...shortlist].reverse(), ranking: 'neural', rerankedCount: shortlist.length };
    }
  };
  const { value, attempts } = await withoutNetwork(() => scoreSnapshot({ snapshotDir: SNAPSHOT, tasks: tasks(), neural: reversing, neuralNote: 'D: fake.' }));
  assert.deepEqual(attempts, []);
  assert.ok(calls.length > 0);
  const fx1 = value.scores.find((s) => s.task.id === 'FX-1');
  const d = fx1?.variants?.get(2500)?.get('D');
  assert.ok(d);
  assert.equal(d.rerank?.ranking, 'neural');
  assert.equal(d.rerank?.rerankedCount, d.rerank?.shortlist);
  assert.match(value.markdown, /- Variants: A, B, C, C0, E, D\. D: fake\./);
  assert.match(value.markdown, /## Variant D vs C \(M5-T3 quality\)/);
  assert.match(value.markdown, /Quality criterion \(dev\): net wins -?\d+ ≥ 4: (yes|no);/);

  const comparison = comparePair(value.scores, 2500);
  assert.equal(comparison.wins + comparison.losses + comparison.ties, comparison.tasks.length);
  assert.ok(!comparison.tasks.some((t) => t.id === 'FX-3'), 'engine failures are excluded');
  assert.deepEqual(comparison.passageLost, comparison.tasks.filter((t) => t.passagesLost > 0).map((t) => t.id));
  assert.equal(typeof d.answerPassagesLostVsC, 'number', 'FX-1 has answer patterns, so D records passages lost against C');
  assert.match(value.markdown, /per task: (yes|no); per passage: (yes|no) → \*\*(pass|fail)\*\*/);

  const plain = await scoreSnapshot({ snapshotDir: SNAPSHOT, tasks: tasks() });
  assert.equal(plain.scores.find((s) => s.task.id === 'FX-1')?.variants?.get(2500)?.get('D'), undefined);
  assert.ok(!plain.markdown.includes('Variant D vs C'));
  const { tasks: snapshots } = readSnapshot(SNAPSHOT);
  const task = tasks().find((t) => t.id === 'FX-1');
  assert.ok(task);
  const replay = await replayTask(task, snapshots.get('FX-1') as never);
  await assert.rejects(() => buildVariant(replay, 'D', 2500), /needs a neural reranker/);
});

test('answerPassagesLost counts base answer-bearing passages the other result does not present', () => {
  const patterns = [/answer \d+/i];
  const base = ['The answer 42 is here.', 'No match in this one.', 'Another answer 7\n  with  spacing.'];
  // Same text with different whitespace, and a containing passage, both count as presented.
  assert.equal(answerPassagesLost(base, ['Intro. Another answer 7 with spacing. Outro.', 'The answer 42  is here.'], patterns), 0);
  // A different answer-bearing passage does not stand in for the one C had.
  assert.equal(answerPassagesLost(base, ['The answer 99 is elsewhere.', 'Another answer 7 with spacing.'], patterns), 1);
  assert.equal(answerPassagesLost(base, [], patterns), 2);
  // An answer-bearing span of C's passage (neighbouring chunks joined differently) is the same answer;
  // a span of it without the answer is not.
  assert.equal(answerPassagesLost(['Lead in. The answer 42 is here.'], ['The answer 42 is here.'], patterns), 0);
  assert.equal(answerPassagesLost(['Lead in. The answer 42 is here.'], ['Lead in.'], patterns), 1);
  assert.equal(answerPassagesLost(['No match.'], [], patterns), 0);
});
