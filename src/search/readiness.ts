import type { Logger } from '../utils/logger.js';
import type { ProbeResult, SearchProvider } from './types.js';

/**
 * Process-wide, timer-free availability tracker for SearXNG with a cached, single-flight probe
 * (docs/web-search/02-architecture.md#availability-lifecycle). Knows nothing about HTTP.
 * Metered providers have their own network-free availability check (meter.ts); this module never
 * triggers an external request.
 */

export type ReadinessState =
  | { kind: 'starting' }
  | { kind: 'ready' }
  | { kind: 'misconfigured'; reason: 'json_disabled' | 'unexpected_response' }
  | { kind: 'unavailable'; reason: 'unreachable' | 'timeout' };

export interface Readiness {
  current(): ReadinessState & { checkedAt?: number };
  refreshIfStale(): Promise<ReadinessState>;
  ensureReady(): Promise<ReadinessState>;
  markReady(): void;
  markUnavailable(reason: 'unreachable' | 'timeout'): void;
  markMisconfigured(reason: 'json_disabled' | 'unexpected_response'): void;
}

export const READY_TTL_MS = 30_000;
export const NOT_READY_TTL_MS = 5_000;
/** Safety net only: the provider's probe has its own 1,500 ms timeout. */
const PROBE_GUARD_MS = 2_000;

export function createReadiness(deps: { provider: SearchProvider; logger: Logger; now?: () => number }): Readiness {
  const now = deps.now ?? Date.now;
  let state: ReadinessState = { kind: 'starting' };
  let checkedAt: number | undefined;
  let sequence = 0;
  let inFlight: Promise<ReadinessState> | undefined;

  function setState(next: ReadinessState, at: number | undefined): void {
    const wasReady = state.kind === 'ready';
    const isReady = next.kind === 'ready';
    state = next;
    checkedAt = at;

    if (isReady && !wasReady) {
      deps.logger.info('Web search backend ready', { provider: deps.provider.name });
      // Learn the version and engine capabilities; the adapter caches the result. Failure is ignored.
      void deps.provider.describe(AbortSignal.timeout(5_000)).catch(() => undefined);
    } else if (wasReady && !isReady) {
      deps.logger.warn('Web search backend not ready', {
        provider: deps.provider.name,
        state: next.kind,
        reason: 'reason' in next ? next.reason : undefined
      });
    }
  }

  function isStale(): boolean {
    if (checkedAt === undefined) {
      return true;
    }

    const ttl = state.kind === 'ready' ? READY_TTL_MS : NOT_READY_TTL_MS;
    return now() - checkedAt >= ttl;
  }

  function probe(): Promise<ReadinessState> {
    if (inFlight) {
      return inFlight;
    }

    const startedAt = sequence;
    inFlight = (async () => {
      let result: ProbeResult;
      try {
        result = await deps.provider.probe(AbortSignal.timeout(PROBE_GUARD_MS));
      } catch {
        result = { kind: 'unavailable', reason: 'unreachable' };
      }

      // A newer passive signal wins over a late probe result.
      if (sequence === startedAt) {
        sequence += 1;
        setState(result, now());
      }

      return state;
    })().finally(() => {
      inFlight = undefined;
    });

    return inFlight;
  }

  return {
    current: () => (checkedAt === undefined ? { ...state } : { ...state, checkedAt }),
    refreshIfStale: async () => (isStale() ? probe() : state),
    ensureReady: async () => (state.kind === 'ready' && !isStale() ? state : probe()),
    markReady: () => {
      sequence += 1;
      setState({ kind: 'ready' }, now());
    },
    markUnavailable: (reason) => {
      sequence += 1;
      setState({ kind: 'unavailable', reason }, undefined); // expired: the next refresh probes
    },
    markMisconfigured: (reason) => {
      sequence += 1;
      setState({ kind: 'misconfigured', reason }, now());
    }
  };
}
