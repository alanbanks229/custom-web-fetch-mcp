import { assertUrlIsSafe, validateUrlInput } from '../utils/validators.js';

export type ContentKind = 'html' | 'markdown' | 'plain' | 'json' | 'xml';

export interface FetchUrlOptions {
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly maxRedirects: number;
  readonly userAgent: string;
  readonly allowPrivateHosts?: boolean;
  readonly fetchFn?: typeof fetch;
}

export interface FetchResult {
  readonly body: string;
  readonly contentType: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly kind: ContentKind;
}

export async function fetchUrl(urlValue: string, options: FetchUrlOptions): Promise<FetchResult> {
  const fetchFn = options.fetchFn ?? fetch;
  let currentUrl = validateUrlInput(urlValue);
  await assertUrlIsSafe(currentUrl, { allowPrivateHosts: options.allowPrivateHosts });

  const deadline = Date.now() + options.timeoutMs;
  let redirectCount = 0;

  while (true) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error('Request timed out while fetching URL');
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), remainingMs);

    try {
      const response = await fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': options.userAgent,
          Accept: 'text/html,application/xhtml+xml,text/markdown,text/plain,application/json,application/xml,text/xml;q=0.9,*/*;q=0.1'
        }
      });

      if (isRedirect(response.status)) {
        if (redirectCount >= options.maxRedirects) {
          throw new Error(`Redirect limit exceeded (${options.maxRedirects})`);
        }

        const location = response.headers.get('location');
        if (!location) {
          throw new Error(`Received redirect response without a Location header (${response.status})`);
        }

        currentUrl = validateUrlInput(new URL(location, currentUrl).toString());
        await assertUrlIsSafe(currentUrl, { allowPrivateHosts: options.allowPrivateHosts });
        redirectCount += 1;
        continue;
      }

      if (!response.ok) {
        throw new Error(`Upstream responded with HTTP ${response.status} ${response.statusText}`.trim());
      }

      const contentType = response.headers.get('content-type') ?? '';
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const contentLength = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
          throw new Error(`Response exceeds the maximum size of ${options.maxBytes} bytes`);
        }
      }

      const body = await readTextBody(response, options.maxBytes, contentType);
      const kind = classifyContent(body, contentType);
      if (!kind) {
        throw new Error(`Unsupported content type: ${contentType || 'unknown'}`);
      }

      return {
        body,
        contentType,
        finalUrl: currentUrl.toString(),
        status: response.status,
        kind
      };
    } catch (error) {
      if (isAbortError(error)) {
        throw new Error('Request timed out while fetching URL');
      }

      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

async function readTextBody(response: Response, maxBytes: number, contentType: string): Promise<string> {
  if (!response.body) {
    return '';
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
      throw new Error(`Response exceeds the maximum size of ${maxBytes} bytes`);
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
  return decoder.decode(merged);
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
