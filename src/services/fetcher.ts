import { WebFetchError, isWebFetchError } from './errors.js';
import { createGuardedFetch, isUnsafeAddressError } from '../utils/guarded-fetch.js';
import {
  HostResolutionError,
  UnsafeUrlError,
  UrlValidationError,
  assertUrlIsSafe,
  validateUrlInput,
  type LookupFunction
} from '../utils/validators.js';

export type ContentKind = 'html' | 'markdown' | 'plain' | 'json' | 'xml';

export interface FetchUrlOptions {
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly maxRedirects: number;
  readonly userAgent: string;
  readonly allowPrivateHosts?: boolean;
  readonly fetchFn?: typeof fetch;
  /** Test seam: used for both the pre-request check and the connect-time guard. */
  readonly lookup?: LookupFunction;
  /** Caller cancellation. When it aborts, the fetch stops and throws `ABORTED`. A timeout still throws `TIMEOUT`. */
  readonly signal?: AbortSignal;
}

export interface FetchResult {
  readonly body: string;
  readonly contentType: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly kind: ContentKind;
  readonly fetchedAt: string;
  readonly contentBytes: number;
}

export async function fetchUrl(urlValue: string, options: FetchUrlOptions): Promise<FetchResult> {
  const fetchFn =
    options.fetchFn ?? createGuardedFetch({ allowPrivateHosts: options.allowPrivateHosts, lookup: options.lookup });
  let currentUrl = parseRequestedUrl(urlValue);
  await assertSafeUrl(currentUrl, options.allowPrivateHosts, options.lookup);

  const deadline = Date.now() + options.timeoutMs;
  let redirectCount = 0;

  while (true) {
    throwIfCallerAborted(options.signal);
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error('Request timed out while fetching URL');
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), remainingMs);
    const requestSignal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

    try {
      const response = await fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: requestSignal,
        headers: {
          'User-Agent': options.userAgent,
          Accept: 'text/html,application/xhtml+xml,text/markdown,text/plain,application/json,application/xml,text/xml;q=0.9,*/*;q=0.1'
        }
      });

      if (isRedirect(response.status)) {
        await discardBody(response);
        if (redirectCount >= options.maxRedirects) {
          throw new WebFetchError('NETWORK', `Redirect limit exceeded (${options.maxRedirects})`, {
            statusCode: response.status
          });
        }

        const location = response.headers.get('location');
        if (!location) {
          throw new WebFetchError(
            'HTTP_ERROR',
            `Received redirect response without a Location header (${response.status})`,
            {
              statusCode: response.status
            }
          );
        }

        currentUrl = toRedirectUrl(location, currentUrl);
        await assertSafeUrl(currentUrl, options.allowPrivateHosts, options.lookup);
        redirectCount += 1;
        continue;
      }

      if (!response.ok) {
        await discardBody(response);
        throw new WebFetchError(
          'HTTP_ERROR',
          `Upstream responded with HTTP ${response.status} ${response.statusText}`.trim(),
          {
            statusCode: response.status
          }
        );
      }

      const contentType = response.headers.get('content-type') ?? '';
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const contentLength = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
          await discardBody(response);
          throw new WebFetchError('SIZE_LIMIT', `Response exceeds the maximum size of ${options.maxBytes} bytes`);
        }
      }

      const { body, contentBytes } = await readTextBody(response, options.maxBytes, contentType);
      const kind = classifyContent(body, contentType);
      if (!kind) {
        throw new WebFetchError('UNSUPPORTED_CONTENT', `Unsupported content type: ${contentType || 'unknown'}`);
      }

      return {
        body,
        contentType,
        finalUrl: currentUrl.toString(),
        status: response.status,
        kind,
        fetchedAt: new Date().toISOString(),
        contentBytes
      };
    } catch (error) {
      if (options.signal?.aborted) {
        throw new WebFetchError('ABORTED', 'Request was cancelled', { cause: error });
      }

      if (isAbortError(error)) {
        throw new WebFetchError('TIMEOUT', 'Request timed out while fetching URL');
      }

      if (isWebFetchError(error)) {
        throw error;
      }

      if (error instanceof UrlValidationError) {
        throw new WebFetchError('INVALID_URL', error.message, { cause: error });
      }

      if (error instanceof UnsafeUrlError) {
        throw new WebFetchError('UNSAFE_URL', error.message, { cause: error });
      }

      if (isUnsafeAddressError(error)) {
        throw new WebFetchError('UNSAFE_URL', 'Access to private or reserved IP ranges is not allowed', { cause: error });
      }

      if (error instanceof HostResolutionError) {
        throw new WebFetchError('NETWORK', error.message, {
          cause: error,
          details: error.cause instanceof Error ? error.cause.message : undefined
        });
      }

      throw new WebFetchError('NETWORK', getErrorMessage(error), { cause: error });
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

export function parseRequestedUrl(urlValue: string): URL {
  try {
    return validateUrlInput(urlValue);
  } catch (error) {
    if (error instanceof UrlValidationError) {
      throw new WebFetchError('INVALID_URL', error.message, { cause: error });
    }

    throw error;
  }
}

export async function assertSafeUrl(
  url: URL,
  allowPrivateHosts: boolean | undefined,
  lookup?: LookupFunction
): Promise<void> {
  try {
    await assertUrlIsSafe(url, { allowPrivateHosts, lookup });
  } catch (error) {
    if (error instanceof UnsafeUrlError) {
      throw new WebFetchError('UNSAFE_URL', error.message, { cause: error });
    }

    if (error instanceof HostResolutionError) {
      throw new WebFetchError('NETWORK', error.message, {
        cause: error,
        details: error.cause instanceof Error ? error.cause.message : undefined
      });
    }

    throw error;
  }
}

export function toRedirectUrl(location: string, currentUrl: URL): URL {
  try {
    return validateUrlInput(new URL(location, currentUrl).toString());
  } catch (error) {
    if (error instanceof UrlValidationError) {
      throw new WebFetchError('INVALID_URL', error.message, { cause: error });
    }

    throw error;
  }
}

function throwIfCallerAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new WebFetchError('ABORTED', 'Request was cancelled');
  }
}

export function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Releases the connection of a response whose body will not be read. */
export async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function readTextBody(
  response: Response,
  maxBytes: number,
  contentType: string
): Promise<{ body: string; contentBytes: number }> {
  if (!response.body) {
    return {
      body: '',
      contentBytes: 0
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    if (!value) {
      continue;
    }

    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new WebFetchError('SIZE_LIMIT', `Response exceeds the maximum size of ${maxBytes} bytes`);
    }

    chunks.push(value);
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const decoder = new TextDecoder(resolveCharset(contentType), { fatal: false });
  return {
    body: decoder.decode(merged),
    contentBytes: totalBytes
  };
}

function resolveCharset(contentType: string): string {
  const match = contentType.match(/charset=([^;]+)/i);
  if (!match) {
    return 'utf-8';
  }

  const candidate = match[1].trim().replace(/^"|"$/g, '');
  try {
    new TextDecoder(candidate);
    return candidate;
  } catch {
    return 'utf-8';
  }
}

function classifyContent(body: string, contentType: string): ContentKind | null {
  const mimeType = contentType.split(';', 1)[0]?.trim().toLowerCase();
  if (mimeType === 'text/html' || mimeType === 'application/xhtml+xml') {
    return 'html';
  }

  if (mimeType === 'text/markdown') {
    return 'markdown';
  }

  if (mimeType === 'text/plain') {
    return 'plain';
  }

  if (mimeType === 'application/json') {
    return 'json';
  }

  if (mimeType === 'application/xml' || mimeType === 'text/xml') {
    return 'xml';
  }

  if (!mimeType) {
    const trimmed = body.trimStart().toLowerCase();
    if (trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html')) {
      return 'html';
    }

    return 'plain';
  }

  return null;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return String(error);
}
