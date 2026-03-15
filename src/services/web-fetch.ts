import type { AppConfig } from '../config.js';
import type { Logger } from '../utils/logger.js';
import { convertToMarkdown } from './converter.js';
import { fetchUrl, type FetchUrlOptions } from './fetcher.js';

export interface WebFetchResult {
  readonly markdown: string;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly status: number;
  readonly title?: string;
}

export interface WebFetchServiceOptions {
  readonly allowPrivateHosts?: boolean;
  readonly fetchFn?: typeof fetch;
}

export type WebFetchService = (url: string) => Promise<WebFetchResult>;

export function createWebFetchService(
  config: Pick<AppConfig, 'requestTimeoutMs' | 'maxFetchBytes' | 'maxRedirects' | 'userAgent'>,
  logger: Logger,
  options: WebFetchServiceOptions = {}
): WebFetchService {
  const fetchOptions: FetchUrlOptions = {
    timeoutMs: config.requestTimeoutMs,
    maxBytes: config.maxFetchBytes,
    maxRedirects: config.maxRedirects,
    userAgent: config.userAgent,
    allowPrivateHosts: options.allowPrivateHosts,
    fetchFn: options.fetchFn
  };

  return async (url: string) => {
    logger.debug('Fetching URL', { url });
    const fetched = await fetchUrl(url, fetchOptions);
    const converted = convertToMarkdown(fetched);

    logger.info('Fetched URL successfully', {
      url,
      finalUrl: fetched.finalUrl,
      status: fetched.status,
      contentType: fetched.contentType
    });

    return {
      markdown: converted.markdown,
      finalUrl: fetched.finalUrl,
      contentType: fetched.contentType,
      status: fetched.status,
      title: converted.title
    };
  };
}
