import type { DocumentService, RetrievedDocument } from '../services/document.js';
import { WebFetchError } from '../services/errors.js';
import { dedupeKey, normaliseUrl, type CandidatePolicy, type RankedCandidate, type Selector } from './candidates.js';
import { canonicalKey, jaccard, NEAR_DUPLICATE_JACCARD, shingles } from './dedupe.js';
import {
  DOCUMENT_MARKDOWN_MAX_CHARS,
  FETCH_ATTEMPTS_HARD_CAP,
  PAGE_FETCHES_PER_SEARCH,
  RANKING_RESERVE_MS,
  SEARCH_PAGE_BYTES_MAX,
  SOFT_STOP_ELAPSED_FRACTION,
  SOFT_STOP_MIN_PAGES,
  type Deadline,
  type KeyedSemaphore,
  type Release
} from './limits.js';

/**
 * Concurrent page retrieval with work-stealing replacements (05 — Page retrieval).
 *
 * Every fetch goes through the guarded document service. Each fetch also has its own deadline and
 * honours the stage signal here, independently of the fetcher: a fetch whose underlying work does
 * not react in time (for example a slow DNS lookup, which the fetcher does not bound) still gives up
 * its per-host slot and its place in the search when its page timeout passes or the stage stops.
 */

export type StopReason = 'enough' | 'exhausted' | 'window' | 'soft_stop' | 'bytes' | 'aborted';

export interface RetrievedPage {
  readonly candidate: RankedCandidate;
  readonly document: RetrievedDocument;
}

export interface FailedPage {
  readonly candidate: RankedCandidate;
  /** `sources[].failure` vocabulary; `not_attempted` when the fetch never started. */
  readonly failure: string;
}

export interface DuplicatePage extends RetrievedPage {
  /** The kept page whose final URL has the same dedupe key. */
  readonly of: RankedCandidate;
}

export interface RetrievalTrace {
  /** For each fetch start: bytes read so far and fetches in flight including this one. */
  readonly starts: { readonly bytes: number; readonly active: number }[];
  fetchMs: number;
  convertMs: number;
  elapsedMs: number;
}

export interface RetrievalResult {
  readonly pages: RetrievedPage[];
  readonly failures: FailedPage[];
  readonly duplicates: DuplicatePage[];
  /** Fetches that reached the document service. */
  readonly attempted: number;
  readonly stoppedBy: StopReason;
  readonly bytes: number;
  readonly trace: RetrievalTrace;
}

export interface RetrievalArgs {
  readonly selector: Selector;
  /** Effective maxPages. */
  readonly pages: number;
  readonly replacements: number;
  /** Already `min(profile.pageTimeoutMs, config.requestTimeoutMs)`. */
  readonly pageTimeoutMs: number;
  /** `min(config.maxFetchBytes, 3 MiB)`. */
  readonly pageCap: number;
  readonly deadline: Deadline;
  /** Caller cancellation (normally the deadline signal, which includes the caller's). */
  readonly signal: AbortSignal;
  readonly fetchPerHost: KeyedSemaphore;
  readonly document: DocumentService;
  /** Defaults: the 02 constants. Overridable for tests only. */
  readonly reserveMs?: number;
  readonly byteBudget?: number;
  readonly concurrency?: number;
  /**
   * Candidate rank (lower is better) for document dedupe; defaults to RRF order. With
   * `dedupeDocuments: false` only the same-final-URL rule applies (evaluation ablations).
   */
  readonly rankOf?: (candidate: RankedCandidate) => number;
  readonly dedupeDocuments?: boolean;
  /** Applied to every redirect hop as well as the candidate URL (search: the candidate URL policy). */
  readonly urlPolicy?: CandidatePolicy;
  /** Each settled page fetch (successes and failures), for the caches' bookkeeping. */
  readonly onOutcome?: (candidate: RankedCandidate, outcome: { readonly failure?: string; readonly document?: RetrievedDocument }) => void;
}

type Outcome =
  | { readonly kind: 'ok'; readonly candidate: RankedCandidate; readonly document: RetrievedDocument }
  | { readonly kind: 'failed'; readonly candidate: RankedCandidate; readonly failure: string }
  | { readonly kind: 'not_started'; readonly candidate: RankedCandidate };

/** Failure classification (05 — Page retrieval). Anything that is not a WebFetchError is `network`. */
export function classifyFetchError(error: unknown): string {
  if (!(error instanceof WebFetchError)) return 'network';
  switch (error.type) {
    case 'HTTP_ERROR':
      return error.statusCode ? `http_${error.statusCode}` : 'network';
    case 'TIMEOUT':
    case 'ABORTED':
      return 'timeout';
    case 'UNSAFE_URL':
      return 'unsafe_url';
    case 'SIZE_LIMIT':
      return 'too_large';
    case 'UNSUPPORTED_CONTENT':
      return 'unsupported_type';
    case 'ACCESS_DENIED':
      return 'robots_disallowed';
    default:
      return 'network';
  }
}

export async function retrievePages(args: RetrievalArgs): Promise<RetrievalResult> {
  const started = Date.now();
  const reserveMs = args.reserveMs ?? RANKING_RESERVE_MS;
  const byteBudget = args.byteBudget ?? SEARCH_PAGE_BYTES_MAX;
  const concurrency = args.concurrency ?? PAGE_FETCHES_PER_SEARCH;
  const cap = Math.min(FETCH_ATTEMPTS_HARD_CAP, args.pages + args.replacements);
  const windowAt = args.deadline.at - reserveMs;
  const softAt = args.deadline.at - (1 - SOFT_STOP_ELAPSED_FRACTION) * args.deadline.durationMs;
  const softMin = Math.min(SOFT_STOP_MIN_PAGES, args.pages);

  const pages: RetrievedPage[] = [];
  const failures: FailedPage[] = [];
  const duplicates: DuplicatePage[] = [];
  const keptKeys = new Map<string, RankedCandidate>();
  const trace: RetrievalTrace = { starts: [], fetchMs: 0, convertMs: 0, elapsedMs: 0 };
  let active = 0;
  let attempts = 0;
  let notStarted = 0;
  let bytes = 0;

  // The first `pages` picks form the slate; replacements come from the selector on demand.
  const slate: RankedCandidate[] = [];
  for (let i = 0; i < Math.min(args.pages, cap); i += 1) {
    const candidate = args.selector.next();
    if (!candidate) break;
    slate.push(candidate);
  }

  const stage = new AbortController();
  const onCallerAbort = () => stage.abort(args.signal.reason);
  if (args.signal.aborted) stage.abort(args.signal.reason);
  else args.signal.addEventListener('abort', onCallerAbort, { once: true });

  const settled: Outcome[] = [];
  const inflight = new Set<Promise<void>>();
  let wake: (() => void) | undefined;

  const dedupe = args.dedupeDocuments ?? true;
  const rankOf = args.rankOf ?? ((candidate: RankedCandidate) => -candidate.rrf);
  const shingleSets = new Map<RankedCandidate, Set<number>>();
  const canonicalOf = new Map<RankedCandidate, string | undefined>();

  /** Moves a kept page to the duplicates (of `keeper`); duplicates of it now point at `keeper`. */
  const demote = (index: number, keeper: RankedCandidate) => {
    const [dropped] = pages.splice(index, 1);
    for (const [key, owner] of [...keptKeys]) if (owner === dropped.candidate) keptKeys.delete(key);
    for (let i = 0; i < duplicates.length; i += 1) {
      if (duplicates[i].of === dropped.candidate) duplicates[i] = { ...duplicates[i], of: keeper };
    }
    duplicates.push({ ...dropped, of: keeper });
  };

  const handle = (outcome: Outcome) => {
    if (outcome.kind === 'not_started') {
      notStarted += 1;
      failures.push({ candidate: outcome.candidate, failure: 'not_attempted' });
      return;
    }

    if (outcome.kind === 'failed') {
      failures.push({ candidate: outcome.candidate, failure: outcome.failure });
      args.onOutcome?.(outcome.candidate, { failure: outcome.failure });
      return;
    }

    const { candidate, document } = outcome;
    bytes += document.contentBytes;
    trace.fetchMs += document.timings.fetchMs;
    trace.convertMs += document.timings.convertMs;
    if (document.quality.thin) {
      failures.push({ candidate, failure: 'thin_content' });
      args.onOutcome?.(candidate, { failure: 'thin_content' });
      return;
    }
    args.onOutcome?.(candidate, { document });

    const key = finalKey(document.finalUrl) ?? candidate.key;
    const of = keptKeys.get(key) ?? keptKeys.get(candidate.key);
    if (of) {
      duplicates.push({ candidate, document, of });
      return;
    }

    if (dedupe) {
      // Canonical link: this page names a page already read → this one is dropped.
      const canonical = canonicalKey(document);
      const target = canonical !== undefined && canonical !== key && canonical !== candidate.key ? keptKeys.get(canonical) : undefined;
      if (target) {
        duplicates.push({ candidate, document, of: target });
        return;
      }

      // A page already read names this one as canonical → that one is dropped, this one kept.
      for (let i = pages.length - 1; i >= 0; i -= 1) {
        const named = canonicalOf.get(pages[i].candidate);
        if (named !== undefined && (named === key || named === candidate.key)) demote(i, candidate);
      }

      // Near-duplicate text: the better-ranked document is kept.
      const own = shingles(document.markdown);
      for (let i = 0; i < pages.length; i += 1) {
        const other = pages[i];
        if (jaccard(own, shingleSets.get(other.candidate) ?? new Set()) < NEAR_DUPLICATE_JACCARD) continue;
        if (rankOf(other.candidate) <= rankOf(candidate)) {
          duplicates.push({ candidate, document, of: other.candidate });
          return;
        }
        demote(i, candidate);
        i -= 1;
      }
      shingleSets.set(candidate, own);
      canonicalOf.set(candidate, canonical);
    }

    keptKeys.set(key, candidate);
    keptKeys.set(candidate.key, candidate);
    pages.push({ candidate, document });
  };

  const fetchOne = async (candidate: RankedCandidate): Promise<void> => {
    let release: Release | undefined;
    try {
      release = await args.fetchPerHost.acquire(candidate.host, { signal: stage.signal });
    } catch {
      settled.push({ kind: 'not_started', candidate });
      return;
    }

    const page = new AbortController();
    const onStage = () => page.abort(stage.signal.reason);
    if (stage.signal.aborted) page.abort(stage.signal.reason);
    else stage.signal.addEventListener('abort', onStage, { once: true });
    let timer: NodeJS.Timeout | undefined;

    try {
      const timeoutMs = Math.max(1, Math.min(args.pageTimeoutMs, args.deadline.remaining()));
      const work = args
        .document({
          url: candidate.url,
          signal: page.signal,
          timeoutMs,
          maxBytes: args.pageCap,
          maxMarkdownChars: DOCUMENT_MARKDOWN_MAX_CHARS,
          extractMain: true,
          includeLinks: false,
          includeImages: false,
          extractMetadata: true,
          flattenLayoutTables: true,
          ...(args.urlPolicy ? { acceptUrl: (url: URL) => (args.urlPolicy as CandidatePolicy).accept(url) } : {})
        })
        .then(
          (document): Outcome => ({ kind: 'ok', candidate, document }),
          // A search that stopped waiting (its page timeout or the stage stopping) reads as a timeout.
          (error): Outcome => ({ kind: 'failed', candidate, failure: page.signal.aborted ? 'timeout' : classifyFetchError(error) })
        );
      // Our own bound: the page timeout or the stage stopping, whichever comes first.
      const cutOff = new Promise<Outcome>((resolve) => {
        const fail = () => resolve({ kind: 'failed', candidate, failure: 'timeout' });
        timer = setTimeout(fail, timeoutMs);
        if (page.signal.aborted) fail();
        else page.signal.addEventListener('abort', fail, { once: true });
      });
      settled.push(await Promise.race([work, cutOff]));
    } finally {
      if (timer) clearTimeout(timer);
      stage.signal.removeEventListener('abort', onStage);
      page.abort(); // stops anything still running underneath; the fetcher checks it before connecting
      release();
    }
  };

  const launch = (candidate: RankedCandidate) => {
    const running = fetchOne(candidate).finally(() => {
      inflight.delete(running);
      active -= 1;
      wake?.();
    });
    inflight.add(running);
  };

  const waitForEvent = (until: number) =>
    new Promise<void>((resolve) => {
      if (settled.length > 0 || stage.signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        stage.signal.removeEventListener('abort', done);
        wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, until - Date.now()));
      stage.signal.addEventListener('abort', done, { once: true });
      wake = done;
    });

  let stoppedBy: StopReason;
  try {
    while (true) {
      while (settled.length > 0) handle(settled.shift() as Outcome);

      if (stage.signal.aborted) {
        stoppedBy = 'aborted';
        break;
      }
      if (pages.length >= args.pages) {
        stoppedBy = 'enough';
        break;
      }
      const now = Date.now();
      if (now >= windowAt) {
        stoppedBy = 'window';
        break;
      }
      if (pages.length >= softMin && now >= softAt) {
        stoppedBy = 'soft_stop';
        break;
      }

      let blockedByBytes = false;
      while (active < concurrency && pages.length + active < args.pages && attempts < cap) {
        if (bytes + (active + 1) * args.pageCap > byteBudget) {
          blockedByBytes = true;
          break;
        }
        const candidate = slate.shift() ?? args.selector.next();
        if (!candidate) break;
        attempts += 1;
        active += 1;
        trace.starts.push({ bytes, active });
        launch(candidate);
      }

      if (active === 0) {
        stoppedBy = blockedByBytes ? 'bytes' : 'exhausted';
        break;
      }

      await waitForEvent(pages.length >= softMin ? Math.min(windowAt, softAt) : windowAt);
    }
  } finally {
    // Stop: cancel what is still running and wait for every fetch to give up its slots.
    if (!stage.signal.aborted) stage.abort();
    args.signal.removeEventListener('abort', onCallerAbort);
    await Promise.all([...inflight]);
  }

  while (settled.length > 0) handle(settled.shift() as Outcome);
  for (const candidate of slate) failures.push({ candidate, failure: 'not_attempted' });
  trace.elapsedMs = Date.now() - started;

  return { pages, failures, duplicates, attempted: attempts - notStarted, stoppedBy, bytes, trace };
}

function finalKey(finalUrl: string): string | undefined {
  try {
    return dedupeKey(normaliseUrl(new URL(finalUrl)));
  } catch {
    return undefined;
  }
}
