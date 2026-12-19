export type WebFetchErrorType =
  | 'INVALID_URL'
  | 'UNSAFE_URL'
  /** The site's robots.txt does not let this server fetch the URL (details: `robots_txt`). */
  | 'ACCESS_DENIED'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'HTTP_ERROR'
  | 'UNSUPPORTED_CONTENT'
  | 'SIZE_LIMIT'
  | 'SELECTOR_NOT_FOUND'
  | 'PARSE_ERROR'
  | 'POINTER_NOT_FOUND'
  | 'RESOURCE_NOT_FOUND'
  | 'ABORTED'
  | 'SEARCH_UNAVAILABLE'
  | 'SEARCH_PROVIDER_ERROR'
  | 'SEARCH_BUSY'
  | 'SEARCH_RATE_LIMITED';

export interface WebFetchErrorOptions {
  readonly statusCode?: number;
  readonly details?: string;
  readonly cause?: unknown;
}

export class WebFetchError extends Error {
  readonly type: WebFetchErrorType;
  readonly statusCode?: number;
  readonly details?: string;

  constructor(type: WebFetchErrorType, message: string, options: WebFetchErrorOptions = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'WebFetchError';
    this.type = type;
    this.statusCode = options.statusCode;
    this.details = options.details;
  }
}

export function isWebFetchError(error: unknown): error is WebFetchError {
  return error instanceof WebFetchError;
}

export function toWebFetchError(error: unknown, fallbackType: WebFetchErrorType = 'PARSE_ERROR'): WebFetchError {
  if (isWebFetchError(error)) {
    return error;
  }

  if (error instanceof Error) {
    return new WebFetchError(fallbackType, error.message, { cause: error });
  }

  return new WebFetchError(fallbackType, String(error));
}
