import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import type { AppConfig } from '../config.js';
import type { Logger } from '../utils/logger.js';
import { WebFetchError, isWebFetchError, toWebFetchError } from './errors.js';
import { assertSafeUrl, discardBody, isAbortError, isRedirect, parseRequestedUrl, toRedirectUrl } from './fetcher.js';
import { createGuardedFetch, isUnsafeAddressError } from '../utils/guarded-fetch.js';
import type { LookupFunction } from '../utils/validators.js';
import type { ResourceMetadata, ResourceStore } from './resource-store.js';

export interface DownloadRequest {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly waitMs: number;
  readonly signal?: AbortSignal;
}

export interface DownloadProgress {
  readonly bytesReceived: number;
  readonly totalBytes?: number;
  readonly startedAt: string;
}

export type DownloadOutcome =
  | { readonly state: 'complete'; readonly resource: ResourceMetadata }
  | { readonly state: 'downloading'; readonly progress: DownloadProgress };

export type DownloadService = (request: DownloadRequest) => Promise<DownloadOutcome>;

export interface DownloadServiceOptions {
  readonly allowPrivateHosts?: boolean;
  readonly fetchFn?: typeof fetch;
  /** Test seam: used for both the pre-request check and the connect-time guard. */
  readonly lookup?: LookupFunction;
}

interface JobProgress {
  bytesReceived: number;
  totalBytes?: number;
}

type JobSettlement =
  | { readonly resource: ResourceMetadata; readonly at: number }
  | { readonly error: WebFetchError; readonly at: number };

interface DownloadJob {
  readonly startedAt: Date;
  readonly progress: JobProgress;
  readonly done: Promise<void>;
  settled?: JobSettlement;
}

const FAILED_JOB_RETENTION_MS = 10 * 60 * 1000;
const MAX_FILENAME_CHARS = 200;
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'accept-encoding'
]);
const HUGGING_FACE_DOMAINS = ['huggingface.co', 'hf.co'];

/**
 * Streams a URL of any size or type into the resource store.
 *
 * Transfers run as jobs that outlive the call that started them: MCP clients
 * cut off a silent tool call after a few minutes, so a call waits at most
 * `waitMs` and a repeat call with the same arguments picks the job back up.
 */
export function createDownloadService(
  config: Pick<AppConfig, 'requestTimeoutMs' | 'maxDownloadBytes' | 'maxRedirects' | 'userAgent' | 'hfToken'>,
  logger: Logger,
  store: ResourceStore,
  options: DownloadServiceOptions = {}
): DownloadService {
  const fetchFn =
    options.fetchFn ?? createGuardedFetch({ allowPrivateHosts: options.allowPrivateHosts, lookup: options.lookup });
  const jobs = new Map<string, DownloadJob>();

  function prune(now: number): void {
    for (const [key, job] of jobs) {
      const settled = job.settled;
      if (!settled) {
        continue;
      }

      const retainUntil =
        'resource' in settled ? Date.parse(settled.resource.expiresAt) : settled.at + FAILED_JOB_RETENTION_MS;
      if (retainUntil <= now) {
        jobs.delete(key);
      }
    }
  }

  function startJob(requestedUrl: URL, headers: Record<string, string>): DownloadJob {
    const progress: JobProgress = { bytesReceived: 0 };
    const job: DownloadJob = {
      startedAt: new Date(),
      progress,
      // Settles instead of rejecting, so a job nobody is waiting on can't
      // surface as an unhandled rejection.
      done: transfer(requestedUrl, headers, progress).then(
        (resource) => {
          job.settled = { resource, at: Date.now() };
        },
        (error: unknown) => {
          const webFetchError = toWebFetchError(error, 'NETWORK');
          logger.warn('Download failed', {
            url: redactUrl(requestedUrl.toString()),
            type: webFetchError.type,
            statusCode: webFetchError.statusCode,
            message: webFetchError.message
          });
          job.settled = { error: webFetchError, at: Date.now() };
        }
      )
    };

    return job;
  }

  async function transfer(
    requestedUrl: URL,
    callerHeaders: Record<string, string>,
    progress: JobProgress
  ): Promise<ResourceMetadata> {
    const controller = new AbortController();
    // Bounds the wait for response headers across all redirect hops, then
    // becomes an idle watchdog that each body chunk refreshes, so a multi-GB
    // transfer is only cut off when it actually stalls.
    const watchdog = setTimeout(() => controller.abort(), config.requestTimeoutMs);
    const startedAt = Date.now();
    let receivingBody = false;

    logger.info('Download started', {
      url: redactUrl(requestedUrl.toString()),
      headerNames: Object.keys(callerHeaders)
    });

    try {
      // The watchdog bounds each safety check's DNS lookup too; when it fires, the
      // catch below reports TIMEOUT.
      await assertSafeUrl(requestedUrl, options.allowPrivateHosts, options.lookup, { signal: controller.signal });

      let currentUrl = requestedUrl;
      let redirectCount = 0;
      let response: Response;

      while (true) {
        response = await fetchFn(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': config.userAgent,
            Accept: '*/*',
            'Accept-Encoding': 'identity',
            // Caller headers (including an injected HF_TOKEN) never follow a
            // redirect to another origin, e.g. Hugging Face's presigned CDN:
            // that would hand the credential to a host the caller never chose.
            ...(currentUrl.origin === requestedUrl.origin ? callerHeaders : {})
          }
        });

        if (!isRedirect(response.status)) {
          break;
        }

        await discardBody(response);
        if (redirectCount >= config.maxRedirects) {
          throw new WebFetchError('NETWORK', `Redirect limit exceeded (${config.maxRedirects})`, {
            statusCode: response.status
          });
        }

        const location = response.headers.get('location');
        if (!location) {
          throw new WebFetchError(
            'HTTP_ERROR',
            `Received redirect response without a Location header (${response.status})`,
            { statusCode: response.status }
          );
        }

        currentUrl = toRedirectUrl(location, currentUrl);
        await assertSafeUrl(currentUrl, options.allowPrivateHosts, options.lookup, { signal: controller.signal });
        redirectCount += 1;
      }

      if (!response.ok) {
        await discardBody(response);
        throw new WebFetchError(
          'HTTP_ERROR',
          `Upstream responded with HTTP ${response.status} ${response.statusText}`.trim(),
          {
            statusCode: response.status,
            details:
              currentUrl.origin === requestedUrl.origin ? gatedRepoHint(requestedUrl, response.status) : undefined
          }
        );
      }

      const contentLength = parseContentLength(response.headers.get('content-length'));
      if (contentLength !== undefined && contentLength > config.maxDownloadBytes) {
        await discardBody(response);
        throw new WebFetchError(
          'SIZE_LIMIT',
          `Response is ${contentLength} bytes, which exceeds the maximum download size of ${config.maxDownloadBytes} bytes (MAX_DOWNLOAD_BYTES)`
        );
      }

      progress.totalBytes = contentLength;
      receivingBody = true;
      watchdog.refresh();

      const body = Readable.from(
        trackBody(response.body, (byteLength) => {
          watchdog.refresh();
          progress.bytesReceived += byteLength;
        })
      );

      const resource = await store.store(body, {
        contentType: response.headers.get('content-type') || 'application/octet-stream',
        filename: deriveFilename(response.headers.get('content-disposition'), requestedUrl, currentUrl),
        finalUrl: currentUrl.toString(),
        status: response.status
      });

      logger.info('Download complete', {
        url: redactUrl(requestedUrl.toString()),
        resourceId: resource.resourceId,
        size: resource.size,
        durationMs: Date.now() - startedAt
      });

      return resource;
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) {
        throw new WebFetchError(
          'TIMEOUT',
          receivingBody
            ? `Download stalled: no data received for ${config.requestTimeoutMs}ms`
            : `Timed out after ${config.requestTimeoutMs}ms waiting for the upstream response`
        );
      }

      if (isWebFetchError(error)) {
        throw error;
      }

      if (isUnsafeAddressError(error)) {
        throw new WebFetchError('UNSAFE_URL', 'Access to private or reserved IP ranges is not allowed', { cause: error });
      }

      throw new WebFetchError('NETWORK', error instanceof Error ? error.message : String(error), { cause: error });
    } finally {
      clearTimeout(watchdog);
    }
  }

  function withHuggingFaceToken(url: URL, headers: Record<string, string>): Record<string, string> {
    if (!config.hfToken || 'authorization' in headers || !isHuggingFaceHost(url.hostname)) {
      return headers;
    }

    return { ...headers, authorization: `Bearer ${config.hfToken}` };
  }

  async function currentResource(resourceId: string): Promise<ResourceMetadata | undefined> {
    try {
      return await store.getMetadata(resourceId);
    } catch (error) {
      if (isWebFetchError(error) && error.type === 'RESOURCE_NOT_FOUND') {
        return undefined;
      }

      throw error;
    }
  }

  function outcomeOf(key: string, job: DownloadJob): DownloadOutcome {
    const settled = job.settled;
    if (!settled) {
      return {
        state: 'downloading',
        progress: {
          bytesReceived: job.progress.bytesReceived,
          ...(job.progress.totalBytes !== undefined ? { totalBytes: job.progress.totalBytes } : {}),
          startedAt: job.startedAt.toISOString()
        }
      };
    }

    if ('error' in settled) {
      // Reported once; the next call retries from scratch.
      if (jobs.get(key) === job) {
        jobs.delete(key);
      }

      throw settled.error;
    }

    return { state: 'complete', resource: settled.resource };
  }

  return async (request: DownloadRequest) => {
    const requestedUrl = parseRequestedUrl(request.url);
    const callerHeaders = normalizeHeaders(request.headers);
    const key = jobKey(requestedUrl, callerHeaders);

    prune(Date.now());

    let job = jobs.get(key);
    const settled = job?.settled;
    if (job && settled && 'resource' in settled) {
      const resource = await currentResource(settled.resource.resourceId);
      if (resource) {
        return { state: 'complete', resource };
      }

      jobs.delete(key);
      job = undefined;
    }

    if (!job) {
      job = startJob(requestedUrl, withHuggingFaceToken(requestedUrl, callerHeaders));
      jobs.set(key, job);
    }

    if (!job.settled && request.waitMs > 0) {
      const waitDone = new AbortController();
      const signal = request.signal ? AbortSignal.any([waitDone.signal, request.signal]) : waitDone.signal;
      try {
        // A caller disconnecting only ends the wait; the transfer keeps going.
        await Promise.race([job.done, delay(request.waitMs, undefined, { signal }).catch(() => undefined)]);
      } finally {
        waitDone.abort();
      }
    }

    return outcomeOf(key, job);
  };
}

/**
 * Reduces an untrusted name to something safe to paste into a shell command
 * and to use as a single path segment: the calling agent puts it straight
 * into `curl -o`, so a hostile Content-Disposition must not be able to
 * traverse, inject, or masquerade as a flag.
 */
export function sanitizeFilename(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }

  const basename = safeDecodeURIComponent(raw).split(/[/\\]/).pop() ?? '';
  const cleaned = basename
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[.-]+/, '')
    .slice(0, MAX_FILENAME_CHARS);

  return /[A-Za-z0-9]/.test(cleaned) ? cleaned : undefined;
}

export function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '[invalid url]';
  }
}

function deriveFilename(contentDisposition: string | null, requestedUrl: URL, finalUrl: URL): string | undefined {
  return (
    sanitizeFilename(filenameFromContentDisposition(contentDisposition)) ??
    sanitizeFilename(lastPathSegment(requestedUrl)) ??
    sanitizeFilename(lastPathSegment(finalUrl))
  );
}

/**
 * Deliberately lenient: Hugging Face's CDN sends a trailing ";" that strict
 * RFC 6266 parsers reject, and a filename hint is not worth failing over.
 */
function filenameFromContentDisposition(header: string | null): string | undefined {
  if (!header) {
    return undefined;
  }

  const extended = /filename\*\s*=\s*"?[^']*'[^']*'([^;"]+)/i.exec(header)?.[1];
  if (extended) {
    return extended.trim();
  }

  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i.exec(header);
  return plain?.[1]?.replace(/\\(.)/g, '$1') ?? plain?.[2]?.trim();
}

function lastPathSegment(url: URL): string | undefined {
  return url.pathname.split('/').filter(Boolean).pop();
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const entries = Object.entries(headers ?? {}).map(([rawName, value]): [string, string] => {
    const name = rawName.trim().toLowerCase();
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new WebFetchError('PARSE_ERROR', `Invalid header name: ${rawName}`);
    }

    if (FORBIDDEN_HEADERS.has(name)) {
      throw new WebFetchError('PARSE_ERROR', `Header ${name} cannot be set on a download`);
    }

    if (/[\r\n\0]/.test(value)) {
      throw new WebFetchError('PARSE_ERROR', `Header ${name} has an invalid value`);
    }

    return [name, value];
  });

  return Object.fromEntries(entries);
}

function jobKey(url: URL, headers: Record<string, string>): string {
  const sortedHeaders = Object.entries(headers).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify([url.toString(), sortedHeaders])).digest('hex');
}

function isHuggingFaceHost(hostname: string): boolean {
  return HUGGING_FACE_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function gatedRepoHint(url: URL, status: number): string | undefined {
  if ((status !== 401 && status !== 403) || !isHuggingFaceHost(url.hostname)) {
    return undefined;
  }

  return (
    'This Hugging Face repo may be gated, private, or misspelled. For a gated repo, accept its terms on ' +
    'huggingface.co, then either set HF_TOKEN on the MCP server or retry with ' +
    'headers {"Authorization": "Bearer <hf token>"}.'
  );
}

function parseContentLength(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) {
    return undefined;
  }

  return Number.parseInt(value, 10);
}

async function* trackBody(
  body: ReadableStream<Uint8Array> | null,
  onChunk: (byteLength: number) => void
): AsyncGenerator<Buffer> {
  if (!body) {
    return;
  }

  const reader = body.getReader();
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return;
      }

      onChunk(value.byteLength);
      yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  } finally {
    if (!finished) {
      // The consumer stopped early (size limit, write error): release the
      // upstream connection instead of letting it drain.
      await reader.cancel().catch(() => undefined);
    }
  }
}
