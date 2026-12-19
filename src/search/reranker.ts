import type { ScoredChunk } from './chunker.js';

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

export interface Reranker {
  rerank(query: string, shortlist: readonly ScoredChunk[], options: { signal: AbortSignal; deadlineMs: number }): Promise<RerankOutcome>;
}

/** Returns the shortlist unchanged (it is already in BM25 order). */
export function createLexicalReranker(): Reranker {
  return {
    rerank: async (_query, shortlist) => ({ ranked: shortlist, ranking: 'lexical', rerankedCount: 0 })
  };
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
