import type { Chunk, ScoredChunk } from './chunker.js';

/**
 * Reranker interface (docs/web-search/02-architecture.md#ranking-srcsearchchunkerts-rerankerts)
 * and the always-available lexical implementation. M5 adds the neural one behind the same
 * interface.
 */

export type RerankerFallbackReason =
  | 'not_configured'
  | 'deps_missing'
  | 'model_missing'
  | 'model_integrity_failed'
  | 'load_failed'
  | 'busy'
  | 'deadline';

export interface RerankOutcome {
  readonly ranked: readonly ScoredChunk[]; // best first
  readonly ranking: 'lexical' | 'neural';
  readonly rerankedCount: number; // pairs actually scored by the model
  readonly fallback?: RerankerFallbackReason;
}

/** `/health/search` → `reranker`. */
export interface RerankerStatus {
  readonly configured: 'lexical' | 'neural';
  /** The model session exists (neural only). */
  readonly loaded: boolean;
  /**
   * The reason of the most recent rerank that fell back to lexical order. A later rerank that the
   * model completed in full (`ranking: 'neural'`, no fallback) clears it to `null`, so a value here
   * means the latest model-ranked attempt did not finish cleanly, not merely that one ever failed.
   * A remembered load failure never clears (no rerank can succeed until restart).
   */
  readonly lastFallback: RerankerFallbackReason | null;
}

export interface Reranker {
  rerank(query: string, shortlist: readonly ScoredChunk[], options: { signal: AbortSignal; deadlineMs: number }): Promise<RerankOutcome>;
  status?(): RerankerStatus;
}

/** A reranker could not rank: `withFallback` answers with lexical order and this reason. */
export class RerankerFallbackError extends Error {
  constructor(readonly reason: RerankerFallbackReason) {
    super(`Reranker fell back: ${reason}`);
    this.name = 'RerankerFallbackError';
  }
}

/** Returns the shortlist unchanged (it is already in BM25 order). */
export function createLexicalReranker(): Reranker {
  return {
    rerank: async (_query, shortlist) => ({ ranked: shortlist, ranking: 'lexical', rerankedCount: 0 }),
    status: () => ({ configured: 'lexical', loaded: false, lastFallback: null })
  };
}

/**
 * `primary` (the neural reranker) with lexical fallback: any thrown error, including a remembered
 * load failure, becomes `fallback`'s outcome with the reason (`RerankerFallbackError.reason`;
 * anything else counts as `load_failed`). Outcomes `primary` returns itself (`busy`, `deadline`)
 * pass through. The caller never sees an exception from reranking.
 */
export function withFallback(primary: Reranker, fallback: Reranker): Reranker {
  let lastFallback: RerankerFallbackReason | null = null;
  return {
    async rerank(query, shortlist, options) {
      let outcome: RerankOutcome;
      try {
        outcome = await primary.rerank(query, shortlist, options);
      } catch (error) {
        const reason: RerankerFallbackReason = error instanceof RerankerFallbackError ? error.reason : 'load_failed';
        let lexical: readonly ScoredChunk[] = shortlist;
        try {
          lexical = (await fallback.rerank(query, shortlist, options)).ranked;
        } catch {
          // The shortlist is already in BM25 order.
        }
        outcome = { ranked: lexical, ranking: 'lexical', rerankedCount: 0, fallback: reason };
      }
      if (outcome.fallback && outcome.fallback !== 'not_configured') lastFallback = outcome.fallback;
      else if (outcome.ranking === 'neural' && !outcome.fallback) lastFallback = null;
      return outcome;
    },
    status: () => ({ configured: 'neural', loaded: primary.status?.().loaded ?? false, lastFallback })
  };
}

/**
 * Evidence eligibility after reranking (05 — Evidence selection): the first `rerankedCount`
 * entries of the outcome (the passages the model actually scored) are eligible whatever their BM25
 * score; every other passage is eligible only with a BM25 score above zero.
 */
export function evidenceEligibility(outcome: RerankOutcome, lexicalRanked: readonly ScoredChunk[]): (chunk: Chunk) => boolean {
  const bm25 = new Map(lexicalRanked.map((scored) => [scored.chunk, scored.score]));
  const modelScored = new Set(outcome.ranked.slice(0, outcome.rerankedCount).map((scored) => scored.chunk));
  return (chunk) => (bm25.get(chunk) ?? 0) > 0 || modelScored.has(chunk);
}

export const SHORTLIST_BALANCED = 32;
export const SHORTLIST_DEEP = 48;

/**
 * Shortlist (05 — Neural reranking): for every fetched page, its best BM25 passage and its first
 * passage; then the remaining slots in BM25 order. The shortlist is returned **in BM25 order**,
 * so a reranker that changes nothing leaves the BM25 ranking intact; `rest` is everything else,
 * also in BM25 order.
 */
export function buildShortlist(
  ranked: readonly ScoredChunk[],
  size: number,
  isFetchedPage: (sourceIndex: number) => boolean
): { shortlist: ScoredChunk[]; rest: ScoredChunk[] } {
  const best = new Map<number, number>(); // sourceIndex → position in `ranked`
  const first = new Map<number, number>();
  ranked.forEach((scored, position) => {
    const { sourceIndex, index } = scored.chunk;
    if (!isFetchedPage(sourceIndex)) return;
    if (!best.has(sourceIndex)) best.set(sourceIndex, position);
    const current = first.get(sourceIndex);
    if (current === undefined || index < ranked[current].chunk.index) first.set(sourceIndex, position);
  });

  const chosen = new Set<number>();
  for (const sourceIndex of [...best.keys()].sort((a, b) => a - b)) {
    for (const position of [best.get(sourceIndex) as number, first.get(sourceIndex) as number]) {
      if (chosen.size < size) chosen.add(position);
    }
  }

  for (let position = 0; position < ranked.length && chosen.size < size; position += 1) chosen.add(position);

  const shortlist: ScoredChunk[] = [];
  const rest: ScoredChunk[] = [];
  ranked.forEach((scored, position) => (chosen.has(position) ? shortlist : rest).push(scored));
  return { shortlist, rest };
}
