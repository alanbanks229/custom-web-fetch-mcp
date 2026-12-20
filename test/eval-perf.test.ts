import assert from 'node:assert/strict';
import test from 'node:test';

import { pooledLoopStats, summarise, type ChildResult, type RerankerMode, type RunKind, type WindowDistribution } from '../eval/perf.js';

/** A rerank window whose samples all sit at `stallMs` above the 10 ms resolution. */
const window = (count: number, stallMs: number): WindowDistribution => {
  const ns = (stallMs + 10) * 1e6;
  return { count, maxNs: ns, points: [[ns, 1]] };
};

const child = (kind: RunKind, reranker: RerankerMode, windows: WindowDistribution[], peakMb: number): ChildResult => ({
  kind,
  reranker,
  searches: [{ task: 'T-1', mode: 'balanced', outcome: 'ok', wallMs: 1, ms: { rerank: reranker === 'neural' ? 300 : 0 }, rerankCalled: true }],
  rerankLoop: pooledLoopStats(windows),
  rerankWindows: windows,
  runLoop: pooledLoopStats([]),
  rss: { startMb: 100, readyMb: 100, peakMb, endMb: 100 },
  cpuMs: 1,
  replayMisses: 0
});

test('the event-loop gate figure pools every neural rerank window, cold included', () => {
  // Warm windows stall 5 ms; each cold process's first window stalls 120 ms while the model loads.
  const results = [
    child('warm', 'lexical', [], 300),
    child('warm', 'neural', [window(90, 5)], 400),
    child('cold', 'lexical', [], 300),
    child('cold', 'neural', [window(10, 120)], 400),
    child('concurrency', 'lexical', [], 300),
    child('concurrency', 'neural', [window(5, 5)], 400)
  ];
  const summary = summarise(results);
  assert.equal(Math.round(summary.rerankLoopP99By.warm), 5);
  assert.equal(Math.round(summary.rerankLoopP99By.cold), 120);
  assert.equal(summary.rerankLoopP99Warm, summary.rerankLoopP99By.warm);
  // 10 of 105 samples stall 120 ms, so the pooled p99 is 120 ms: the warm-only figure would pass.
  assert.equal(Math.round(summary.rerankLoopP99), 120);
  assert.equal(summary.rerankP95Warm, 300);
  assert.equal(summary.addedPeakRssMb, 100);
});
