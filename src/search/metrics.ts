/**
 * In-memory search counters and summaries (M6-T4; 02 — GET /health/search). No timers, no
 * persistence, no histogram library: `observe` keeps count, sum and max. Reset on restart.
 */

export const COUNTER_NAMES = [
  'searches',
  'searchesPartial',
  'searchesNoResults',
  'searchesFailed',
  'busyRejections',
  'rateLimited',
  'pagesAttempted',
  'pagesFetched',
  'cacheHits',
  'documentCacheHits',
  'deadlineHits',
  'cancelled',
  'meteredDispatched',
  'meteredFallbacks',
  'meteredEscalations'
] as const;

export const SUMMARY_NAMES = ['providerMs', 'fetchStageMs', 'rerankMs', 'totalMs', 'responseTokens'] as const;

export type CounterName = (typeof COUNTER_NAMES)[number];
export type SummaryName = (typeof SUMMARY_NAMES)[number];

export interface SearchMetrics {
  count(name: CounterName, n?: number): void;
  observe(name: SummaryName, value: number): void;
  snapshot(): {
    counters: Record<CounterName, number>;
    summaries: Record<SummaryName, { count: number; avg: number; max: number }>;
  };
}

export function createSearchMetrics(): SearchMetrics {
  const counters = Object.fromEntries(COUNTER_NAMES.map((name) => [name, 0])) as Record<CounterName, number>;
  const sums = Object.fromEntries(SUMMARY_NAMES.map((name) => [name, { count: 0, sum: 0, max: 0 }])) as Record<
    SummaryName,
    { count: number; sum: number; max: number }
  >;

  return {
    count(name, n = 1) {
      if (Number.isFinite(n) && n > 0) counters[name] += n;
    },
    observe(name, value) {
      if (!Number.isFinite(value) || value < 0) return;
      const entry = sums[name];
      entry.count += 1;
      entry.sum += value;
      entry.max = Math.max(entry.max, value);
    },
    snapshot() {
      return {
        counters: { ...counters },
        summaries: Object.fromEntries(
          SUMMARY_NAMES.map((name) => {
            const { count, sum, max } = sums[name];
            return [name, { count, avg: count ? Math.round(sum / count) : 0, max: Math.round(max) }];
          })
        ) as Record<SummaryName, { count: number; avg: number; max: number }>
      };
    }
  };
}
