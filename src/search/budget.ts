import { tokenizeMarkdownBlocks } from '../services/web-fetch.js';
import type { WebSearchResult, WebSearchSource } from './contract.js';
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

// ── Packing (05 — Token budget and packing) ──────────────────────────────────────────────────

/** The envelope (everything but sources and evidence) may use at most this share of the budget. */
export const ENVELOPE_SHARE = 0.4;

export function measure(result: WebSearchResult): number {
  return estimateTokens(JSON.stringify(result));
}

/**
 * Step 5's estimate: `budget.estimated` equals the estimate of the result that contains it. Starts
 * from `limit` (so the field's own digits are counted) and iterates to the fixed point; the value
 * only shrinks, and if it could not settle the larger value is kept, so it never under-states.
 */
export function fillEstimate(result: WebSearchResult, limit: number): number {
  let estimate = limit;
  for (let i = 0; i < 5; i += 1) {
    result.budget.estimated = estimate;
    const measured = measure(result);
    if (measured === estimate) return estimate;
    if (measured > estimate && i > 0) break;
    estimate = measured;
  }

  result.budget.estimated = Math.max(estimate, measure(result));
  return measure(result);
}

/** Step 1: shorten echoed request fields, in a fixed order, until the envelope fits its share. */
export function shrinkEnvelope(result: WebSearchResult, limit: number): void {
  const fits = () => measure(result) <= ENVELOPE_SHARE * limit;
  if (fits()) {
    return;
  }

  const steps: Array<() => void> = [
    () => delete result.applied.intent, // informative only (routing amendment 2026-12-20)
    () => delete result.applied.excludeDomains,
    () => delete result.applied.includeDomains,
    () => delete result.applied.queries,
    () => {
      result.diagnostics.engines.unresponsive = result.diagnostics.engines.unresponsive.slice(0, 3);
    },
    () => {
      result.diagnostics.notes = result.diagnostics.notes.slice(0, 3);
    },
    () => {
      if (result.query.length > 120) result.query = `${result.query.slice(0, 120)}…`;
    },
    // Beyond the plan's list, so that the envelope stays small for any valid input:
    () => {
      result.diagnostics.engines.unresponsive = result.diagnostics.engines.unresponsive.slice(0, 1);
    },
    () => {
      result.diagnostics.notes = result.diagnostics.notes.slice(0, 2);
    },
    () => {
      if (result.query.length > 61) result.query = `${result.query.slice(0, 60)}…`;
    }
  ];

  const before = JSON.stringify(result);
  for (const step of steps) {
    step();
    if (fits()) break;
  }

  // The note says that echoed fields were shortened, so it appears exactly when one was.
  if (JSON.stringify(result) !== before) result.diagnostics.notes.push(NOTES.envelopeShortened());
}

type Evidence = WebSearchResult['evidence'][number];

/** A source that may be listed: with evidence, or alone (step 4, e.g. keeping its snippet). */
export interface PackSource {
  readonly withEvidence: WebSearchSource;
  readonly alone: WebSearchSource;
}

/** One evidence entry, offered in selection order. Ids use temporary source ids. */
export interface PackItem {
  readonly evidence: Evidence;
  /** Document order within its source (the passage index). */
  readonly order: number;
}

export interface PackInput {
  /** Final envelope: sources and evidence empty, diagnostics final apart from sourcesWithEvidence. */
  readonly envelope: WebSearchResult;
  readonly limit: number;
  readonly maxResults: number;
  /** Temporary id ("S<n>") → source. Temporary ids are never shorter than the final ones. */
  readonly sources: ReadonlyMap<string, PackSource>;
  /** Evidence in selection order (best choice first). */
  readonly items: readonly PackItem[];
  /** Step 4: temporary ids of sources to list without evidence, in order. */
  readonly extras: readonly string[];
}

/**
 * The five packing steps of 05 over the exact serialised result:
 * 1. shrink the envelope to ≤ 40% of the budget;
 * 2. walk evidence in selection order; a passage costs its own size plus its source entry when the
 *    source is new; skip what does not fit (counted in omittedPassages) and try the next;
 * 3. never cut a passage, except: if nothing at all could be added, the first passage is shortened
 *    at a block boundary (then a line, then a character boundary) and marked `truncated`;
 * 4. list sources without evidence in the given order until the budget or maxResults is reached;
 * 5. number sources S1… by best evidence rank (then the step-4 order), group evidence by source in
 *    document order, fill `estimated` and assert it, dropping the last-added passage (or source)
 *    while over the limit.
 */
export function packResult(input: PackInput): WebSearchResult {
  const { limit, maxResults, sources } = input;
  const result: WebSearchResult = structuredClone(input.envelope);
  // Count-like fields hold upper bounds while packing, so their final digits are never longer
  // than what was measured: `estimated` ≤ limit (step 5), omitted ≤ items, sources ≤ all sources.
  result.budget.estimated = limit;
  result.budget.omittedPassages = input.items.length;
  result.diagnostics.counts.sourcesWithEvidence = sources.size;
  shrinkEnvelope(result, limit);

  const listed: string[] = []; // temporary ids, in the order they were added
  const added: { item: PackItem; addedSource: boolean }[] = []; // evidence, in the order added
  const orderOf = new Map<Evidence, number>();
  let omitted = 0;

  const tryAdd = (item: PackItem): boolean => {
    const id = item.evidence.source;
    const addedSource = !listed.includes(id);
    if (addedSource) result.sources.push((sources.get(id) as PackSource).withEvidence);
    result.evidence.push(item.evidence);
    if (measure(result) <= limit) {
      if (addedSource) listed.push(id);
      added.push({ item, addedSource });
      orderOf.set(item.evidence, item.order);
      return true;
    }

    result.evidence.pop();
    if (addedSource) result.sources.pop();
    return false;
  };

  // Steps 2–3.
  for (const item of input.items) {
    if (!tryAdd(item)) omitted += 1;
  }

  if (added.length === 0 && input.items.length > 0) {
    const first = input.items[0];
    const shortened = shortenToFit(first.evidence.text, (text) => {
      const ok = tryAdd({ ...first, evidence: { ...first.evidence, text, truncated: true } });
      if (ok) removeLastAdded();
      return ok;
    });
    if (shortened && tryAdd({ ...first, evidence: { ...first.evidence, text: shortened, truncated: true } })) omitted -= 1;
  }

  function removeLastAdded(): void {
    const last = added.pop();
    if (!last) return;
    result.evidence.splice(result.evidence.indexOf(last.item.evidence), 1);
    const stillUsed = result.evidence.some((e) => e.source === last.item.evidence.source);
    if (last.addedSource && !stillUsed) {
      const id = last.item.evidence.source;
      result.sources.splice(result.sources.indexOf((sources.get(id) as PackSource).withEvidence), 1);
      listed.splice(listed.indexOf(id), 1);
    }
  }

  // Step 4: sources without evidence.
  const aloneIds: string[] = [];
  for (const id of input.extras) {
    if (listed.includes(id)) continue;
    if (result.sources.length >= maxResults) break;
    result.sources.push((sources.get(id) as PackSource).alone);
    if (measure(result) > limit) {
      result.sources.pop();
      break;
    }

    listed.push(id);
    aloneIds.push(id);
  }

  // A caller with a tiny budget still gets one link (without its snippet, then with a shorter title).
  if (result.sources.length === 0 && input.extras.length > 0) {
    const id = input.extras[0];
    const { snippet: _snippet, ...bare } = (sources.get(id) as PackSource).alone;
    result.sources.push(bare);
    if (measure(result) > limit) result.sources[0] = { ...bare, title: bare.title.slice(0, 80) };
    listed.push(id);
    aloneIds.push(id);
  }

  // Step 5.
  const final = () => {
    const packed = arrange(result, orderOf);
    packed.budget.omittedPassages = omitted;
    packed.diagnostics.counts.sourcesWithEvidence = new Set(packed.evidence.map((e) => e.source)).size;
    fillEstimate(packed, limit);
    return packed;
  };

  let packed = final();
  while (measure(packed) > limit) {
    if (added.length > 0) {
      removeLastAdded();
      omitted += 1;
    } else if (aloneIds.length > 0 && result.sources.length > 1) {
      const id = aloneIds.pop() as string;
      result.sources.splice(result.sources.indexOf((sources.get(id) as PackSource).alone), 1);
    } else {
      break; // only the bare envelope and one shortened link are left
    }

    packed = final();
  }

  return packed;
}

/**
 * Final order and ids: sources with evidence by their best rank, then the others in the order
 * they were added; S1, S2, … in that order. Evidence grouped by source, in document order;
 * `corroboratedBy` and `duplicateOf` translated, dropping references to sources not listed.
 */
function arrange(result: WebSearchResult, orderOf: ReadonlyMap<Evidence, number>): WebSearchResult {
  const packed: WebSearchResult = { ...result, budget: { ...result.budget }, diagnostics: structuredClone(result.diagnostics) };
  const bestRank = new Map<string, number>();
  for (const evidence of result.evidence) {
    bestRank.set(evidence.source, Math.min(bestRank.get(evidence.source) ?? Infinity, evidence.rank));
  }

  const position = new Map(result.sources.map((source, index) => [source.id, index]));
  const ordered = [...result.sources].sort((a, b) => {
    const ra = bestRank.get(a.id) ?? Infinity;
    const rb = bestRank.get(b.id) ?? Infinity;
    return ra - rb || (position.get(a.id) as number) - (position.get(b.id) as number);
  });

  const mapping = new Map<string, string>();
  ordered.forEach((source, index) => mapping.set(source.id, `S${index + 1}`));
  packed.sources = ordered.map((source) => {
    const { duplicateOf, ...rest } = source;
    const target = duplicateOf ? mapping.get(duplicateOf) : undefined;
    return { ...rest, id: mapping.get(source.id) as string, ...(target ? { duplicateOf: target } : {}) };
  });

  const sourceNumber = (id: string) => Number(id.slice(1));
  packed.evidence = result.evidence
    .map((evidence) => {
      const id = mapping.get(evidence.source) as string;
      const { corroboratedBy, ...rest } = evidence;
      const corroborating = (corroboratedBy ?? []).map((other) => mapping.get(other)).filter((other): other is string => Boolean(other));
      return {
        evidence: {
          ...rest,
          source: id,
          id: `${id}${evidence.id.slice(evidence.id.indexOf('.'))}`,
          ...(corroborating.length ? { corroboratedBy: corroborating.sort((a, b) => sourceNumber(a) - sourceNumber(b)) } : {})
        },
        order: orderOf.get(evidence) ?? 0
      };
    })
    .sort((a, b) => sourceNumber(a.evidence.source) - sourceNumber(b.evidence.source) || a.order - b.order || a.evidence.rank - b.evidence.rank)
    .map((entry) => entry.evidence);
  return packed;
}

/**
 * Step 3's exception: the longest prefix of `text` that `fits`, cut at a block boundary, else
 * within the first block at a line boundary, else at a character (code point) boundary.
 * Undefined when not even one character fits.
 */
export function shortenToFit(text: string, fits: (text: string) => boolean): string | undefined {
  const blocks = tokenizeMarkdownBlocks(text);
  let kept = '';
  for (const block of blocks) {
    const next = kept ? `${kept}\n\n${block}` : block;
    if (!fits(next)) break;
    kept = next;
  }

  if (kept) return kept;
  const lines = (blocks[0] ?? text).split('\n');
  for (const line of lines) {
    const next = kept ? `${kept}\n${line}` : line;
    if (!fits(next)) break;
    kept = next;
  }

  if (kept) return kept;
  const chars = [...lines[0]];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(chars.slice(0, mid).join(''))) low = mid;
    else high = mid - 1;
  }

  return low > 0 ? chars.slice(0, low).join('') : undefined;
}
