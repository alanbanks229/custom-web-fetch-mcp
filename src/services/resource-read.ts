import type { Logger } from '../utils/logger.js';
import { WebFetchError, toWebFetchError } from './errors.js';
import { selectJsonPointer } from './json-pointer.js';
import { assertResourceId, type ResourceMetadata, type ResourceStore } from './resource-store.js';
import { paginateContent, type WebFetchPagination } from './web-fetch.js';

export type ResourceEncoding = 'utf-8' | 'base64';

export interface ResourceReadRequest {
  readonly resourceId: string;
  readonly jsonPointer?: string;
  readonly chunk?: number;
  readonly chunkSize?: number;
  readonly offset?: number;
  readonly length?: number;
  readonly encoding?: ResourceEncoding;
}

export interface ResourceRange {
  readonly offset: number;
  readonly length: number;
  readonly totalSize: number;
  readonly hasMore: boolean;
}

export interface ResourceReadResult {
  readonly content: string;
  readonly encoding: ResourceEncoding;
  readonly resource: ResourceMetadata;
  readonly pagination?: WebFetchPagination;
  readonly range?: ResourceRange;
}

export type ResourceReadService = (request: ResourceReadRequest) => Promise<ResourceReadResult>;

const DEFAULT_RANGE_LENGTH = 65_536;

export function createResourceReadService(
  config: { readonly defaultOutputChars: number; readonly maxOutputChars: number },
  logger: Logger,
  store: ResourceStore
): ResourceReadService {
  return async (request: ResourceReadRequest) => {
    assertResourceId(request.resourceId);

    const wantsRange = request.offset !== undefined || request.length !== undefined;
    const encoding = request.encoding ?? 'utf-8';
    assertRequestIsCoherent(request, wantsRange);

    const resource = await store.getMetadata(request.resourceId);

    logger.debug('Reading stored resource', {
      resourceId: request.resourceId,
      jsonPointer: request.jsonPointer,
      chunk: request.chunk,
      wantsRange,
      encoding
    });

    if (wantsRange) {
      const offset = request.offset ?? 0;
      const length = request.length ?? DEFAULT_RANGE_LENGTH;
      if (!Number.isInteger(offset) || offset < 0) {
        throw new WebFetchError('PARSE_ERROR', 'offset must be a non-negative integer');
      }

      if (!Number.isInteger(length) || length < 1) {
        throw new WebFetchError('PARSE_ERROR', 'length must be a positive integer');
      }

      const bytes = await store.readBytes(request.resourceId, offset, length);
      return {
        content: encoding === 'base64' ? bytes.toString('base64') : decodeUtf8(bytes),
        encoding,
        resource,
        range: {
          offset,
          length: bytes.byteLength,
          totalSize: resource.size,
          hasMore: offset + bytes.byteLength < resource.size
        }
      };
    }

    const bytes = await store.readBytes(request.resourceId, 0, resource.size);
    if (encoding === 'base64') {
      throw new WebFetchError(
        'PARSE_ERROR',
        'encoding "base64" requires a byte range: pass offset and length, since a whole binary resource should not be inlined'
      );
    }

    const text = decodeUtf8(bytes);
    const content = request.jsonPointer === undefined ? text : selectPointer(text, request.jsonPointer);

    const chunkSize = request.chunkSize ?? config.defaultOutputChars;
    if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > config.maxOutputChars) {
      throw new WebFetchError('PARSE_ERROR', `chunkSize must be an integer between 1 and ${config.maxOutputChars}`);
    }

    const chunk = request.chunk ?? 0;
    if (!Number.isInteger(chunk) || chunk < 0) {
      throw new WebFetchError('PARSE_ERROR', 'chunk must be a non-negative integer');
    }

    // Stored resources are always verbatim, so they always use the raw
    // partition splitter -- never the markdown one.
    const paginated = paginateContent(content, 'raw', chunk, chunkSize);

    return {
      content: paginated.content,
      encoding,
      resource,
      pagination: paginated.pagination
    };
  };
}

function assertRequestIsCoherent(request: ResourceReadRequest, wantsRange: boolean): void {
  if (!wantsRange) {
    return;
  }

  if (request.jsonPointer !== undefined) {
    throw new WebFetchError(
      'PARSE_ERROR',
      'jsonPointer cannot be combined with a byte range: a pointer selects from a parsed document, a range selects raw bytes'
    );
  }

  if (request.chunk !== undefined || request.chunkSize !== undefined) {
    throw new WebFetchError('PARSE_ERROR', 'chunk/chunkSize cannot be combined with a byte range');
  }
}

/**
 * Decodes strictly. Returning U+FFFD soup for a binary resource would be the
 * same class of bug as markdown-wrapping a JSON document, so a caller reaching
 * for bytes is told to ask for bytes.
 */
function decodeUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new WebFetchError(
      'PARSE_ERROR',
      'Resource is not valid UTF-8 text. Read it with offset/length and encoding "base64" instead.'
    );
  }
}

function selectPointer(text: string, pointer: string): string {
  try {
    return selectJsonPointer(text, pointer);
  } catch (error) {
    throw toWebFetchError(error, 'PARSE_ERROR');
  }
}
