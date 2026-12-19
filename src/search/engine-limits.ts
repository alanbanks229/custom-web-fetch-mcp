import { SEARXNG_MIN_INTERVAL_MS, SEARXNG_WINDOW_MAX } from './limits.js';
import type { SearchCategory } from './types.js';

/**
 * Per-engine limits for the requests SearXNG makes on our behalf. Each SearXNG /search runs every
 * engine named in its `engines=` parameter once (PubMed makes two upstream calls: esearch + efetch).
 * SearXNG's own `outgoing.retries` is 0 (the default; not set in deploy/searxng/settings.yml), so it
 * does not repeat a request. It does resend once after a connection error (searx/network/network.py,
 * call_client); the upstream may have received the first attempt. That possible extra request per
 * engine per search is not counted; the safety margins below absorb it.
 *
 * Values sit below each provider's published limit (safety margin). Windows: minute and hour are
 * rolling; day is the UTC day; month is the UTC calendar month.
 */

export interface EngineLimit {
  /** Minimum spacing between two searches that include this engine. */
  readonly minIntervalMs: number;
  readonly perMinute?: number;
  readonly perHour?: number;
  readonly perDay?: number;
  readonly perMonth?: number;
  /** Upstream requests the engine makes per SearXNG search (charged per attempt). */
  readonly upstreamPerSearch: number;
}

export interface KnownEngine extends EngineLimit {
  readonly categories: readonly SearchCategory[];
}

const SECOND = 1_000;

// https://developer.mwmbl.org/ — anonymous: 1,000 requests per month at 1 req/s, per IP.
export const MWMBL_LIMIT: KnownEngine = { categories: ['general'], minIntervalMs: SECOND, perMonth: 900, upstreamPerSearch: 1 };

// https://api.wikimedia.org/wiki/Rate_limits — 200 req/min with a contact User-Agent
// (https://foundation.wikimedia.org/wiki/Policy:User-Agent_policy).
export const WIKIPEDIA_LIMIT: KnownEngine = { categories: ['general'], minIntervalMs: SECOND, perMinute: 100, upstreamPerSearch: 1 };

// https://www.mediawiki.org/wiki/Wikidata_Query_Service/User_Manual#Query_limits — 60 s of
// query processing per minute per client.
export const WIKIDATA_LIMIT: KnownEngine = { categories: ['general'], minIntervalMs: SECOND, perMinute: 100, upstreamPerSearch: 1 };

// https://fynd.bot/ — no published number; the operator asks to be contacted before high-volume use.
export const FYND_LIMIT: KnownEngine = { categories: ['general'], minIntervalMs: SECOND, perDay: 200, upstreamPerSearch: 1 };

// https://docs.github.com/en/rest/search/search#rate-limit — unauthenticated search: 10 req/min per IP.
export const GITHUB_LIMIT: KnownEngine = { categories: ['it'], minIntervalMs: 6_700, perMinute: 9, upstreamPerSearch: 1 };

// https://api.stackexchange.com/docs/throttle — 300 requests/day per IP without a key.
export const STACKOVERFLOW_LIMIT: KnownEngine = { categories: ['it'], minIntervalMs: SECOND, perDay: 250, upstreamPerSearch: 1 };

// https://api-docs.npms.io/ — no published limit.
export const NPM_LIMIT: KnownEngine = { categories: ['it'], minIntervalMs: SECOND, perMinute: 30, upstreamPerSearch: 1 };

// https://docs.docker.com/docker-hub/usage/ — no published limit for the catalog search endpoint.
export const DOCKER_HUB_LIMIT: KnownEngine = { categories: ['it'], minIntervalMs: SECOND, perMinute: 30, upstreamPerSearch: 1 };

// https://hn.algolia.com/api — 10,000 requests per hour per IP.
export const HACKERNEWS_LIMIT: KnownEngine = { categories: ['it'], minIntervalMs: SECOND, perHour: 5_000, upstreamPerSearch: 1 };

// https://info.arxiv.org/help/api/tou.html — no more than one request every three seconds.
export const ARXIV_LIMIT: KnownEngine = { categories: ['science'], minIntervalMs: 3 * SECOND, upstreamPerSearch: 1 };

// https://www.crossref.org/blog/announcing-changes-to-rest-api-rate-limits/ — public pool:
// 1 req/s, concurrency 1.
export const CROSSREF_LIMIT: KnownEngine = { categories: ['science'], minIntervalMs: SECOND, upstreamPerSearch: 1 };

// https://docs.openalex.org/how-to-use-the-api/rate-limits-and-authentication — keyless: $0.10/day
// per network; a search costs $0.001 (about 100 searches/day).
export const OPENALEX_LIMIT: KnownEngine = { categories: ['science'], minIntervalMs: SECOND, perDay: 80, upstreamPerSearch: 1 };

// https://www.ncbi.nlm.nih.gov/books/NBK25497/ — 3 req/s without a key; the engine makes two
// requests per search (esearch + efetch).
export const PUBMED_LIMIT: KnownEngine = { categories: ['science'], minIntervalMs: SECOND, upstreamPerSearch: 2 };

/** Engines enabled in deploy/searxng/settings.yml, by SearXNG engine name. */
export const KNOWN_ENGINE_LIMITS: Readonly<Record<string, KnownEngine>> = {
  mwmbl: MWMBL_LIMIT,
  wikipedia: WIKIPEDIA_LIMIT,
  wikidata: WIKIDATA_LIMIT,
  fynd: FYND_LIMIT,
  github: GITHUB_LIMIT,
  stackoverflow: STACKOVERFLOW_LIMIT,
  npm: NPM_LIMIT,
  'docker hub': DOCKER_HUB_LIMIT,
  hackernews: HACKERNEWS_LIMIT,
  arxiv: ARXIV_LIMIT,
  crossref: CROSSREF_LIMIT,
  openalex: OPENALEX_LIMIT,
  pubmed: PUBMED_LIMIT
};

/** Any engine not in the table: conservative defaults. */
export const UNKNOWN_ENGINE_LIMIT: EngineLimit = { minIntervalMs: SECOND, perDay: 500, upstreamPerSearch: 1 };

/**
 * Every SearXNG /search request, whatever engines it names: the process-wide etiquette that existed
 * before per-engine limits (SEARXNG_MIN_INTERVAL_MS, SEARXNG_WINDOW_MAX per hour), now also persistent.
 */
export const ALL_REQUESTS_KEY = '(all searxng requests)';
export const ALL_REQUESTS_LIMIT: EngineLimit = { minIntervalMs: SEARXNG_MIN_INTERVAL_MS, perHour: SEARXNG_WINDOW_MAX, upstreamPerSearch: 1 };

/** An engine is dropped when its spacing wait would leave less than this before the deadline. */
export const MIN_REQUEST_TIME_MS = 1_000;

export function engineLimit(engine: string): EngineLimit {
  if (engine === ALL_REQUESTS_KEY) return ALL_REQUESTS_LIMIT;
  return Object.hasOwn(KNOWN_ENGINE_LIMITS, engine) ? (KNOWN_ENGINE_LIMITS[engine] as KnownEngine) : UNKNOWN_ENGINE_LIMIT;
}

/** Known engines of a category: used only when SearXNG's /config could not be read. */
export function knownEnginesFor(category: string): string[] {
  return Object.entries(KNOWN_ENGINE_LIMITS)
    .filter(([, limit]) => (limit.categories as readonly string[]).includes(category))
    .map(([name]) => name);
}
