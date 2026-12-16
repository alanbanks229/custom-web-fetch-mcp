import { NOTES } from './notes.js';

/** Token budget (docs/web-search/04-mcp-contract.md#budget-resolution, 05#token-budget-and-packing). */

export type SearchMode = 'discovery' | 'balanced' | 'deep';

export const MODE_DEFAULT_BUDGET: Readonly<Record<SearchMode, number>> = { discovery: 1_500, balanced: 2_500, deep: 6_000 };
export const MIN_BUDGET = 600;

/** A deliberately high typical estimate, not a guarantee (E6): ceil(UTF-8 bytes / 3). */
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

export interface ResolvedBudget {
  readonly limit: number;
  readonly basis: 'caller' | 'context_window' | 'mode_default';
  readonly notes: string[];
}

export function resolveBudget(
  input: { tokenBudget?: number; contextWindow?: number },
  mode: SearchMode,
  operatorMax: number
): ResolvedBudget {
  const notes: string[] = [];
  let requested: number;
  let basis: ResolvedBudget['basis'];
  if (input.tokenBudget !== undefined) {
    requested = input.tokenBudget;
    basis = 'caller';
  } else if (input.contextWindow !== undefined) {
    requested = Math.max(800, Math.floor(0.15 * input.contextWindow));
    basis = 'context_window';
  } else {
    requested = MODE_DEFAULT_BUDGET[mode];
    basis = 'mode_default';
  }

  let limit = Math.min(requested, operatorMax);
  if (input.tokenBudget !== undefined && limit < input.tokenBudget) {
    notes.push(NOTES.budgetClampedToServerMax(operatorMax));
  }

  if (input.tokenBudget !== undefined && input.contextWindow !== undefined && limit > 0.25 * input.contextWindow) {
    limit = Math.max(MIN_BUDGET, Math.floor(0.25 * input.contextWindow));
    notes.push(NOTES.budgetClampedToContextWindow());
  }

  return { limit: Math.max(MIN_BUDGET, limit), basis, notes };
}
