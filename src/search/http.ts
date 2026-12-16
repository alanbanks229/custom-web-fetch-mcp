/** Small HTTP helpers shared by the SearXNG adapter and the metered dispatcher. */

export class BodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Response body exceeds ${maxBytes} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** Reads a response body as UTF-8 text, abandoning it (and cancelling the stream) beyond `maxBytes`. */
export async function readBodyCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError(maxBytes);
    }

    chunks.push(value);
  }

  return Buffer.concat(chunks).toString('utf8');
}

export async function discardResponse(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/** Network error code from an undici `fetch failed` TypeError, if any. */
export function networkErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      return code;
    }

    current = (current as { cause?: unknown }).cause;
  }

  return undefined;
}

export function errorMessages(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.message);
    }

    current = (current as { cause?: unknown }).cause;
  }

  return parts.join(' | ');
}

export function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/** Sleep that rejects when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Parses Retry-After in seconds (integer form only). */
export function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get('retry-after');
  if (!value || !/^\d{1,6}$/.test(value.trim())) {
    return undefined;
  }

  return Number.parseInt(value.trim(), 10) * 1000;
}

/** ISO 8601 from a provider date string, or undefined when it is missing, invalid or in the future. */
export function toIsoDate(value: unknown, now: number): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }

  // A date-time without a zone (e.g. Brave's page_age) is read as UTC, never as this machine's local time.
  const trimmed = value.trim();
  const zoneless = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(trimmed);
  const parsed = Date.parse(zoneless ? `${trimmed}Z` : trimmed);
  if (!Number.isFinite(parsed) || parsed > now + 24 * 60 * 60 * 1000) {
    return undefined;
  }

  return new Date(parsed).toISOString();
}

export function cut(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}
