import { estimateTokens } from './budget.js';
import type { Chunk, ScoredChunk } from './chunker.js';
import { tokenize } from './lexical.js';
import { DEFAULT_TUNING, tuning } from './tuning.js';

/**
 * Evidence selection (docs/web-search/05-retrieval-and-ranking.md#evidence-selection): choose
 * which ranked passages to present — relevant, not redundant, and not monopolised by one source
 * without reason. Uses ranks, not scores, so it works the same for lexical and neural ranking.
 */

export const EVIDENCE_POOL_BALANCED = 16;
export const EVIDENCE_POOL_DEEP = 24;
/** Soft per-source decay: value × DECAY^(passages already selected from that source). */
export const SOURCE_DECAY = DEFAULT_TUNING.sourceDecay;
/** Weight of the redundancy penalty (max Jaccard against the selection). */
export const REDUNDANCY_WEIGHT = DEFAULT_TUNING.redundancyWeight;
/** Token Jaccard at or above which a passage is a near-duplicate of a selected one. */
export const DUPLICATE_THRESHOLD = 0.8;
/** Selection stops once the selected passages are estimated at this multiple of the budget. */
export const BUDGET_STOP_FACTOR = 1.2;

export interface SelectedPassage {
  readonly sourceIndex: number;
  readonly firstIndex: number; // passage index of the first merged chunk
  readonly headingPath: readonly string[];
  readonly text: string;
  readonly rank: number; // 1-based, best of merged
  readonly corroboratedBy: readonly number[]; // sourceIndex values
}

export interface EvidenceOptions {
  /** Size of the pool: the first `pool` eligible entries of `ranked`. */
  readonly pool: number;
  readonly budgetTokens: number;
  /** Lexical: score above zero; neural: scored by the model; all-zero fallback: the lead passages. */
  readonly eligible: (chunk: Chunk) => boolean;
  /** false: plain top-N in rank order (evaluation variant E). Default true. */
  readonly diversity?: boolean;
}

interface PoolEntry {
  readonly chunk: Chunk;
  readonly rank: number; // 0-based position in the pool
  readonly tokens: ReadonlySet<string>;
  readonly cost: number;
}

interface Picked {
  readonly entry: PoolEntry;
  readonly corroboratedBy: Set<number>;
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0; // empty token sets are never "near-identical"
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const token of small) if (large.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * Returns the selected passages in **selection order** (best choice first). Adjacent selected
 * passages of one source (consecutive `index`, and contiguous in the source: the later one is not
 * `detached`) are merged into one entry at the position of the earliest-selected member: text
 * joined by a blank line, the better rank, `firstIndex` of the first chunk. Only whitespace lies
 * between merged chunks on the page, so the merged text stays a verbatim span of it (modulo
 * whitespace). Chunks separated by a heading line stay separate passages with their own heading
 * path.
 */
export function selectEvidence(ranked: readonly ScoredChunk[], options: EvidenceOptions): SelectedPassage[] {
  const pool: PoolEntry[] = [];
  for (const scored of ranked) {
    if (pool.length >= options.pool) break;
    if (!options.eligible(scored.chunk)) continue;
    pool.push({
      chunk: scored.chunk,
      rank: pool.length,
      tokens: new Set(tokenize(scored.chunk.text)),
      // A single passage counts at most one budget towards the stop, so one oversized passage
      // (an unbreakable line) cannot end selection on its own; packing skips it if it doesn't fit.
      cost: Math.min(estimateTokens(JSON.stringify(scored.chunk.text)), options.budgetTokens)
    });
  }

  if (pool.length === 0) return [];
  const stopAt = BUDGET_STOP_FACTOR * options.budgetTokens;
  const picked: Picked[] = [];
  let spent = 0;

  if (options.diversity === false) {
    for (const entry of pool) {
      if (spent >= stopAt) break;
      picked.push({ entry, corroboratedBy: new Set() });
      spent += entry.cost;
    }

    return picked.map(({ entry }) => single(entry, []));
  }

  const size = pool.length;
  const remaining = [...pool];
  const perSource = new Map<number, number>();
  while (remaining.length > 0 && spent < stopAt) {
    let best = -1;
    let bestValue = -Infinity;
    remaining.forEach((entry, i) => {
      const relevance = 1 - entry.rank / size;
      const decay = tuning().sourceDecay ** (perSource.get(entry.chunk.sourceIndex) ?? 0);
      let redundancy = 0;
      for (const { entry: chosen } of picked) redundancy = Math.max(redundancy, jaccard(entry.tokens, chosen.tokens));
      const value = relevance * decay - tuning().redundancyWeight * redundancy;
      if (value > bestValue) {
        bestValue = value;
        best = i; // strict ">" keeps the better rank on ties
      }
    });

    const [entry] = remaining.splice(best, 1);
    let duplicateOf: Picked | undefined;
    let highest = 0;
    for (const chosen of picked) {
      const similarity = jaccard(entry.tokens, chosen.entry.tokens);
      if (similarity >= DUPLICATE_THRESHOLD && similarity > highest) {
        highest = similarity;
        duplicateOf = chosen;
      }
    }

    if (duplicateOf) {
      // Another source with the same text corroborates; the same source is dropped silently.
      if (duplicateOf.entry.chunk.sourceIndex !== entry.chunk.sourceIndex) duplicateOf.corroboratedBy.add(entry.chunk.sourceIndex);
      continue;
    }

    picked.push({ entry, corroboratedBy: new Set() });
    perSource.set(entry.chunk.sourceIndex, (perSource.get(entry.chunk.sourceIndex) ?? 0) + 1);
    spent += entry.cost;
  }

  return mergeAdjacent(picked);
}

function single(entry: PoolEntry, corroboratedBy: readonly number[]): SelectedPassage {
  return {
    sourceIndex: entry.chunk.sourceIndex,
    firstIndex: entry.chunk.index,
    headingPath: entry.chunk.headingPath,
    text: entry.chunk.text,
    rank: entry.rank + 1,
    corroboratedBy
  };
}

function mergeAdjacent(picked: readonly Picked[]): SelectedPassage[] {
  // Runs of consecutive, contiguous indices within a source, each keyed by the selection position
  // of its earliest-selected member.
  const bySource = new Map<number, { picked: Picked; order: number }[]>();
  picked.forEach((item, order) => {
    const list = bySource.get(item.entry.chunk.sourceIndex) ?? [];
    list.push({ picked: item, order });
    bySource.set(item.entry.chunk.sourceIndex, list);
  });

  const merged: { order: number; passage: SelectedPassage }[] = [];
  for (const list of bySource.values()) {
    list.sort((a, b) => a.picked.entry.chunk.index - b.picked.entry.chunk.index);
    let run: typeof list = [];
    const flush = () => {
      if (run.length === 0) return;
      const corroboratedBy = new Set<number>();
      for (const { picked: item } of run) for (const source of item.corroboratedBy) corroboratedBy.add(source);
      const first = run[0].picked.entry;
      merged.push({
        order: Math.min(...run.map((r) => r.order)),
        passage: {
          ...single(first, [...corroboratedBy].sort((a, b) => a - b)),
          text: run.map((r) => r.picked.entry.chunk.text).join('\n\n'),
          rank: Math.min(...run.map((r) => r.picked.entry.rank)) + 1
        }
      });
      run = [];
    };

    for (const item of list) {
      const last = run.at(-1);
      const chunk = item.picked.entry.chunk;
      if (last && (chunk.index !== last.picked.entry.chunk.index + 1 || chunk.detached === true)) flush();
      run.push(item);
    }

    flush();
  }

  return merged.sort((a, b) => a.order - b.order).map((m) => m.passage);
}
