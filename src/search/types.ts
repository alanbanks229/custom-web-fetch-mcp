/**
 * Provider-neutral search interfaces (docs/web-search/02-architecture.md#provider-srcsearchtypests,
 * amended 2026-12-16 for metered providers). No provider-specific shape leaves an adapter.
 */

export type SearchCategory = 'general' | 'news' | 'it' | 'science';
export type Freshness = 'day' | 'week' | 'month' | 'year';

export interface SearchRequest {
  readonly query: string; // normalised; may include site: operators added by query.ts
  readonly category: SearchCategory;
  readonly language?: string; // sent only when the caller supplied it
  readonly freshness?: Freshness;
  readonly queryIndex: number; // 0 = primary, 1.. = caller alternates
  /** Normalised alternates. Only providers that accept several queries in one request use them. */
  readonly alternates?: readonly string[];
  /** Normalised domain filters; providers with native filters may use them (the post-filter stays authoritative). */
  readonly includeDomains?: readonly string[];
  readonly excludeDomains?: readonly string[];
}

export interface SearchCandidate {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
  readonly engines: readonly string[]; // provenance: which engines (or metered provider) returned it
  readonly positions: readonly number[]; // 1-based rank in each engine
  readonly publishedAt?: string; // ISO 8601; only when the engine stated it
  readonly category: string;
  readonly queryIndex: number;
  /** Longer extracts supplied by the provider (Exa highlights, Tavily content). Untrusted. */
  readonly excerpts?: readonly string[];
  /** Name of the provider that returned it ("searxng", "brave", "exa", "tavily"). */
  readonly provider?: string;
  /** When this server received the provider response (ISO 8601). */
  readonly retrievedAt?: string;
  /** Provider request identifier, when the provider returns one. */
  readonly requestId?: string;
  /**
   * Internal, set by the router only: scales this candidate's RRF contribution (results of a provider
   * that was not sufficient on its own follow the leading provider's as a down-weighted tail).
   */
  readonly rankWeight?: number;
}

export type EngineFailureReason =
  | 'access_denied'
  | 'captcha'
  | 'rate_limited'
  | 'timeout'
  | 'http_error'
  | 'connection_error'
  | 'parse_error'
  | 'crash'
  | 'other';

export interface ProviderDiagnostics {
  readonly provider: string; // "searxng", "brave", "exa", "tavily"
  readonly version?: string;
  readonly enginesResponded: readonly string[]; // engines that contributed at least one result
  readonly enginesUnresponsive: readonly { engine: string; reason: EngineFailureReason }[];
  readonly latencyMs: number;
  readonly timeRangeApplied: boolean; // false when freshness must be post-filtered
  readonly requestId?: string;
  /** SearXNG only: served from the in-memory identical-query cache (no upstream request). */
  readonly cached?: boolean;
  /** SearXNG only: engines left out of the request to respect their quota or spacing. */
  readonly enginesSkipped?: readonly { readonly engine: string; readonly reason: 'quota' | 'spacing' }[];
}

export interface SearchProviderResponse {
  readonly candidates: readonly SearchCandidate[];
  readonly diagnostics: ProviderDiagnostics;
  /** Metered providers only: what this request cost against the local allowance (estimated). */
  readonly usage?: { readonly unit: 'usd' | 'credits'; readonly charged: number; readonly remaining: number };
}

export interface SearchCallOptions {
  readonly signal: AbortSignal;
  readonly deadline: number;
  /** Metered providers: ledger attribution. */
  readonly toolCallId?: string;
  readonly clientKey?: string;
}

export type ProbeResult =
  | { readonly kind: 'ready' }
  | { readonly kind: 'misconfigured'; readonly reason: 'json_disabled' | 'unexpected_response' }
  | { readonly kind: 'unavailable'; readonly reason: 'unreachable' | 'timeout' };

export interface ProviderInfo {
  readonly version?: string;
  readonly engines: readonly {
    readonly name: string;
    readonly categories: readonly string[];
    readonly timeRangeSupport: boolean;
  }[];
}

export interface SearchProvider {
  readonly name: string;
  search(request: SearchRequest, options: SearchCallOptions): Promise<SearchProviderResponse>;
  probe(signal: AbortSignal): Promise<ProbeResult>;
  describe(signal: AbortSignal): Promise<ProviderInfo>;
}

export type SearchProviderErrorKind =
  | 'unreachable'
  | 'timeout'
  | 'json_disabled'
  | 'rate_limited'
  | 'local_rate_limit' // our own SearXNG pacing cap (engine etiquette), not SearXNG's limiter
  | 'bad_request'
  | 'server_error'
  | 'invalid_response'
  // Metered providers (amendment 2026-12-16):
  | 'quota_exhausted'
  | 'auth'
  | 'budget_exhausted'
  | 'not_usable'
  | 'blocked'
  | 'privacy_refused';

export class SearchProviderError extends Error {
  constructor(
    readonly kind: SearchProviderErrorKind,
    message: string,
    readonly status?: number,
    /** `local_rate_limit` only: when the local cap frees a slot. */
    readonly retryAfterMs?: number,
    /** `local_rate_limit` only: 'engines' when every engine of the request is at its own limit. */
    readonly limit?: 'hourly' | 'engines'
  ) {
    super(message);
    this.name = 'SearchProviderError';
  }
}
