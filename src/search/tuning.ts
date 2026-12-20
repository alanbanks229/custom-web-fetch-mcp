/**
 * Ranking constants under evaluation (risk R14, M6-T5). The production values are the defaults
 * below and never change at run time: only the offline tuner (`eval/tune.ts`) swaps them, one
 * ablation at a time, inside `withTuning`, and always restores them.
 *
 * The server never calls `withTuning`.
 */
export interface Tuning {
  /** Page selection: score factor for the 1st, 2nd and 3rd+ page of one host (05 — Page selection). */
  readonly hostFactors: readonly number[];
  /** Page selection: title-and-snippet overlap prior (0.75–1.25) on or off. */
  readonly overlap: boolean;
  /** Candidate fusion: weight of alternate-query lists (the primary query is 1.0). */
  readonly alternateWeight: number;
  /** BM25 field boosts. */
  readonly headingWeight: number;
  readonly titleWeight: number;
  /** BM25 multiplier per quoted phrase found verbatim. */
  readonly phraseBonus: number;
  /** Evidence selection: per-source decay and redundancy penalty. */
  readonly sourceDecay: number;
  readonly redundancyWeight: number;
}

export const DEFAULT_TUNING: Tuning = Object.freeze({
  hostFactors: Object.freeze([1.0, 0.6, 0.3]),
  overlap: true,
  alternateWeight: 0.8,
  headingWeight: 2,
  titleWeight: 1,
  phraseBonus: 1.25,
  sourceDecay: 0.85,
  redundancyWeight: 0.5
});

let current: Tuning = DEFAULT_TUNING;

/** The constants in force (the defaults, except inside `withTuning`). */
export function tuning(): Tuning {
  return current;
}

/** Evaluation only: runs `fn` with some constants replaced, then restores the defaults. Not re-entrant. */
export async function withTuning<T>(overrides: Partial<Tuning>, fn: () => Promise<T>): Promise<T> {
  if (current !== DEFAULT_TUNING) throw new Error('withTuning is not re-entrant');
  current = Object.freeze({ ...DEFAULT_TUNING, ...overrides });
  try {
    return await fn();
  } finally {
    current = DEFAULT_TUNING;
  }
}
