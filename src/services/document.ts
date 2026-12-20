import type { AppConfig } from '../config.js';
import type { Logger } from '../utils/logger.js';
import { convertToMarkdown, type ConversionOptions, type PageMetadata } from './converter.js';
import { WebFetchError, toWebFetchError } from './errors.js';
import { fetchUrl, type ContentKind } from './fetcher.js';
import { createRobotsPolicy, sharedRobotsPolicy, type RobotsGate } from './robots.js';
import type { LookupFunction } from '../utils/validators.js';
import { tokenizeMarkdownBlocks } from './web-fetch.js';

/**
 * Shared "fetch and convert, unpaginated" service (ADR-04). `web_fetch` and search both use it,
 * so there is one SSRF-guarded fetch path and one converter.
 *
 * Nothing in a request can permit private hosts or replace the fetch function: those are
 * constructor seams for tests only. The service keeps no page cache (the robots.txt policy caches
 * per origin) and writes no log lines (so `web_fetch` logs exactly what it logged before the refactor).
 */
export interface DocumentRequest extends ConversionOptions {
  readonly url: string;
  /** 1..config.requestTimeoutMs. Covers the whole fetch, redirects included; `signal` cannot extend it. */
  readonly timeoutMs: number;
  /** Defaults to config.maxFetchBytes and may not exceed it. */
  readonly maxBytes?: number;
  /** Caller cancellation: the fetch stops and throws `ABORTED`. The timeout still applies. */
  readonly signal?: AbortSignal;
  /** Read publication dates and the canonical URL into `metadata`. Default false (search only). */
  readonly extractMetadata?: boolean;
  /** Turn header-less layout tables into text lines. Default false (search only). */
  readonly flattenLayoutTables?: boolean;
  /** Truncate at a block boundary; default unlimited. */
  readonly maxMarkdownChars?: number;
  /**
   * Extra URL policy for the first URL and every redirect hop (search: the candidate URL policy).
   * It can only refuse (`UNSAFE_URL`); the SSRF checks always apply as well.
   */
  readonly acceptUrl?: (url: URL) => boolean;
}

export interface RetrievedDocument {
  readonly requestedUrl: string;
  readonly finalUrl: string;
  readonly title?: string;
  /** Full cleaned document, unpaginated (cut at a block boundary when `truncated`). */
  readonly markdown: string;
  readonly contentType: string;
  readonly contentKind: ContentKind;
  readonly statusCode: number;
  readonly fetchedAt: string;
  readonly contentBytes: number;
  /** Present only when `extractMetadata` was true; each field only when the page stated it validly. */
  readonly metadata?: PageMetadata;
  readonly truncated: boolean;
  readonly quality: { readonly chars: number; readonly thin: boolean };
  /** Wall-clock milliseconds spent fetching (redirects and body included) and converting. */
  readonly timings: { readonly fetchMs: number; readonly convertMs: number };
}

export type DocumentService = (request: DocumentRequest) => Promise<RetrievedDocument>;

export interface DocumentServiceOptions {
  /** Test seam only. Never derived from a request. */
  readonly allowPrivateHosts?: boolean;
  /** Test seam only. Never derived from a request. */
  readonly fetchFn?: typeof fetch;
  /** Test seam only (resolves fixture hostnames). Never derived from a request. */
  readonly lookup?: LookupFunction;
  /** Test seam only: the robots.txt policy. Ignored when `respectRobotsTxt` is false. */
  readonly robots?: RobotsGate;
}

/** A document whose trimmed Markdown is shorter than this is thin. */
export const THIN_CONTENT_CHARS = 400;

export function createDocumentService(
  config: Pick<AppConfig, 'requestTimeoutMs' | 'maxFetchBytes' | 'maxRedirects' | 'userAgent' | 'respectRobotsTxt'>,
  // Part of the planned signature; unused so that web_fetch's log lines stay unchanged.
  _logger: Logger,
  options: DocumentServiceOptions = {}
): DocumentService {
  const robots = resolveRobots(config, options);
  return async (request: DocumentRequest) => {
    const timeoutMs = checkInteger(request.timeoutMs, 'timeoutMs', 1, config.requestTimeoutMs);
    const maxBytes =
      request.maxBytes === undefined
        ? config.maxFetchBytes
        : checkInteger(request.maxBytes, 'maxBytes', 1, config.maxFetchBytes);
    const maxMarkdownChars =
      request.maxMarkdownChars === undefined
        ? undefined
        : checkInteger(request.maxMarkdownChars, 'maxMarkdownChars', 1, Number.MAX_SAFE_INTEGER);

    // Built field by field: a request object can never carry fetch options such as
    // allowPrivateHosts, fetchFn or lookup into the fetcher.
    const fetchStarted = Date.now();
    const fetched = await fetchUrl(request.url, {
      timeoutMs,
      maxBytes,
      maxRedirects: config.maxRedirects,
      userAgent: config.userAgent,
      allowPrivateHosts: options.allowPrivateHosts,
      fetchFn: options.fetchFn,
      ...(options.lookup ? { lookup: options.lookup } : {}),
      ...(robots ? { robots } : {}),
      ...(request.acceptUrl ? { acceptUrl: request.acceptUrl } : {}),
      signal: request.signal
    });
    const convertStarted = Date.now();

    let converted;
    try {
      converted = convertToMarkdown(fetched, {
        selector: request.selector,
        extractMain: request.extractMain,
        includeLinks: request.includeLinks,
        includeImages: request.includeImages,
        extractMetadata: request.extractMetadata,
        flattenLayoutTables: request.flattenLayoutTables
      });
    } catch (error) {
      throw toWebFetchError(error, 'PARSE_ERROR');
    }

    const { markdown, truncated } = truncateAtBlockBoundary(converted.markdown, maxMarkdownChars);
    const timings = { fetchMs: convertStarted - fetchStarted, convertMs: Date.now() - convertStarted };

    return {
      requestedUrl: request.url,
      finalUrl: fetched.finalUrl,
      title: converted.title,
      markdown,
      contentType: fetched.contentType,
      contentKind: fetched.kind,
      statusCode: fetched.status,
      fetchedAt: fetched.fetchedAt,
      contentBytes: fetched.contentBytes,
      ...(converted.metadata ? { metadata: converted.metadata } : {}),
      truncated,
      quality: {
        chars: markdown.length,
        thin: markdown.trim().length < THIN_CONTENT_CHARS
      },
      timings
    };
  };
}

/**
 * robots.txt is respected unless the configuration says `respectRobotsTxt: false` (an absent value
 * means true). With test seams the policy fetches through the same seams and keeps its own cache;
 * production shares one process-wide cache.
 */
function resolveRobots(
  config: Pick<AppConfig, 'userAgent' | 'respectRobotsTxt'>,
  options: DocumentServiceOptions
): RobotsGate | undefined {
  if (config.respectRobotsTxt === false) return undefined;
  if (options.robots) return options.robots;
  if (options.allowPrivateHosts || options.fetchFn || options.lookup) {
    return createRobotsPolicy({
      userAgent: config.userAgent,
      allowPrivateHosts: options.allowPrivateHosts,
      fetchFn: options.fetchFn,
      lookup: options.lookup
    });
  }

  return sharedRobotsPolicy(config.userAgent);
}

/**
 * Keeps whole blocks (as `web_fetch` pagination sees them) while the result stays within
 * `maxChars`. Never cuts inside a block: if even the first block is longer than the limit,
 * the result is empty (and therefore thin).
 */
export function truncateAtBlockBoundary(
  markdown: string,
  maxChars: number | undefined
): { markdown: string; truncated: boolean } {
  if (maxChars === undefined || markdown.length <= maxChars) {
    return { markdown, truncated: false };
  }

  const kept: string[] = [];
  let length = 0;
  for (const block of tokenizeMarkdownBlocks(markdown)) {
    const nextLength = kept.length === 0 ? block.length : length + 2 + block.length;
    if (nextLength > maxChars) {
      break;
    }

    kept.push(block);
    length = nextLength;
  }

  return { markdown: kept.join('\n\n'), truncated: true };
}

function checkInteger(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new WebFetchError('PARSE_ERROR', `${name} must be an integer between ${min} and ${max}`);
  }

  return value;
}
