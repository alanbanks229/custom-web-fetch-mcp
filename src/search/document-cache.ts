import type { DocumentRequest, DocumentService, RetrievedDocument } from '../services/document.js';
import { WebFetchError } from '../services/errors.js';
import type { RobotsGate } from '../services/robots.js';
import { validateUrlInput } from '../utils/validators.js';
import { dedupeKey, defaultCandidatePolicy, normaliseUrl, type CandidatePolicy } from './candidates.js';
import { DOCUMENT_CACHE_TTL_MS, type TtlCacheHandle } from './cache.js';

/**
 * Document cache for search page reading (M6-T2). `web_fetch` never uses it.
 *
 * - Key: the dedupe key of the requested URL plus the size options, so a page read with other limits
 *   is never mixed up with this one.
 * - Only documents this server fetched through the guarded document service are stored (never
 *   provider payloads), in memory, for 600 s.
 * - Concurrent reads of one page share one fetch, which is not tied to any one search's
 *   cancellation (05 — Caching); a search that stops waiting does not stop it for the others, and
 *   the fetch is aborted once no search waits for it (so it never outlives the per-host limits).
 * - A cache hit is re-checked before it is served: the URL policy for search candidates and URL
 *   syntax for both the requested and the final URL, and robots.txt for both (through the same
 *   process-wide robots policy as the fetch path, which caches per origin). DNS is not re-resolved:
 *   a hit opens no connection, and the page was read through the connect-time SSRF guard.
 * - A hit keeps its original `fetchedAt` (how a caller can tell) and reports zero fetch and convert
 *   time.
 */
export interface CachingDocuments {
  /** A document service for one search; `maxAgeMs` refuses older cached pages (freshness, news). */
  forSearch(options: { maxAgeMs?: number }): DocumentService;
  /** Whether this document object was served from the cache. */
  wasCached(document: RetrievedDocument): boolean;
}

export function createCachingDocuments(
  inner: DocumentService,
  options: { cache: TtlCacheHandle<RetrievedDocument>; robots?: RobotsGate; policy?: CandidatePolicy }
): CachingDocuments {
  const served = new WeakSet<RetrievedDocument>();
  const policy = options.policy ?? defaultCandidatePolicy;

  const recheck = async (document: RetrievedDocument, request: DocumentRequest) => {
    const deadline = Date.now() + request.timeoutMs;
    // The URL asked for now (it may differ from the cached one in `www.`, a trailing slash or tracking
    // parameters), the URL first read and the final URL all pass the policy and robots.txt.
    for (const value of new Set([request.url, document.requestedUrl, document.finalUrl])) {
      const url = validateUrlInput(value);
      if (!policy.accept(url)) throw new WebFetchError('UNSAFE_URL', 'The cached page URL is not allowed for search.');
      if (options.robots) await options.robots.assertAllowed(url, { signal: request.signal, deadline });
    }
  };

  return {
    wasCached: (document) => served.has(document),
    forSearch({ maxAgeMs }) {
      return async (request) => {
        let key: string;
        try {
          key = cacheKey(request);
        } catch {
          return inner(request); // an unparsable URL fails in the guarded path with its usual error
        }

        const hit = options.cache.peek(key, maxAgeMs);
        if (hit) {
          try {
            await recheck(hit.value, request);
          } catch (error) {
            if (error instanceof WebFetchError && error.type === 'ACCESS_DENIED') options.cache.delete(key);
            throw error;
          }
          const copy: RetrievedDocument = { ...hit.value, timings: { fetchMs: 0, convertMs: 0 } };
          served.add(copy);
          return copy;
        }

        // The shared load runs on its own signal, aborted when no search waits for it any more.
        const { signal, ...shared } = request;
        return options.cache.getOrLoad(key, () => DOCUMENT_CACHE_TTL_MS, (loadSignal) => inner({ ...shared, signal: loadSignal }), signal, maxAgeMs);
      };
    }
  };
}

function cacheKey(request: DocumentRequest): string {
  const url = dedupeKey(normaliseUrl(new URL(request.url)));
  const scheme = new URL(request.url).protocol;
  return JSON.stringify([
    scheme,
    url,
    request.maxBytes ?? null,
    request.maxMarkdownChars ?? null,
    Boolean(request.extractMain),
    Boolean(request.includeLinks),
    Boolean(request.includeImages),
    Boolean(request.extractMetadata),
    Boolean(request.flattenLayoutTables),
    request.selector ?? null
  ]);
}
