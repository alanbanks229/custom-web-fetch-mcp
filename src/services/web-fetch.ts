import type { AppConfig } from '../config.js';
import type { Logger } from '../utils/logger.js';
import type { ConversionOptions } from './converter.js';
import { createDocumentService, type DocumentService } from './document.js';
import { WebFetchError } from './errors.js';
import type { ContentKind } from './fetcher.js';

export interface WebFetchResult {
  readonly markdown: string;
  readonly metadata: WebFetchMetadata;
  readonly pagination?: WebFetchPagination;
}

/** web_fetch never offers the search-only conversion flags. */
type WebFetchConversionOptions = Omit<ConversionOptions, 'extractMetadata' | 'flattenLayoutTables'>;

export interface WebFetchRequest extends WebFetchConversionOptions {
  readonly url: string;
  readonly chunk?: number;
  readonly chunkSize?: number;
  readonly timeoutMs?: number;
}

export interface WebFetchMetadata {
  readonly url: string;
  readonly finalUrl: string;
  readonly statusCode: number;
  readonly contentType: string;
  readonly contentKind: ContentKind;
  readonly title?: string;
  readonly fetchedAt: string;
  readonly contentBytes: number;
  readonly markdownChars: number;
  readonly estimatedTokens: number;
}

export interface WebFetchPagination {
  readonly chunk: number;
  readonly chunkSize: number;
  readonly totalChunks: number;
  readonly hasNext: boolean;
  readonly hasPrevious: boolean;
}

export interface WebFetchServiceOptions {
  readonly allowPrivateHosts?: boolean;
  readonly fetchFn?: typeof fetch;
  /** Use this document service instead of building one (`allowPrivateHosts` and `fetchFn` are then unused). */
  readonly documentService?: DocumentService;
}

interface ResolvedWebFetchRequest extends WebFetchConversionOptions {
  readonly url: string;
  readonly chunk: number;
  readonly chunkSize: number;
  readonly timeoutMs: number;
}

export type WebFetchService = (request: WebFetchRequest) => Promise<WebFetchResult>;

export function createWebFetchService(
  config: Pick<
    AppConfig,
    | 'requestTimeoutMs'
    | 'maxFetchBytes'
    | 'maxRedirects'
    | 'userAgent'
    | 'respectRobotsTxt'
    | 'defaultOutputChars'
    | 'maxOutputChars'
  >,
  logger: Logger,
  options: WebFetchServiceOptions = {}
): WebFetchService {
  const fetchDocument =
    options.documentService ??
    createDocumentService(config, logger, {
      allowPrivateHosts: options.allowPrivateHosts,
      fetchFn: options.fetchFn
    });

  return async (requestInput: WebFetchRequest) => {
    const request = normalizeRequest(requestInput, config);

    logger.debug('Fetching URL', {
      url: request.url,
      chunk: request.chunk,
      chunkSize: request.chunkSize,
      timeoutMs: request.timeoutMs,
      selector: request.selector,
      extractMain: request.extractMain,
      includeLinks: request.includeLinks,
      includeImages: request.includeImages
    });

    // The caller's conversion options only: no search-only flags, no Markdown limit.
    const retrieved = await fetchDocument({
      url: request.url,
      timeoutMs: request.timeoutMs,
      selector: request.selector,
      extractMain: request.extractMain,
      includeLinks: request.includeLinks,
      includeImages: request.includeImages
    });

    const chunked = paginateContent(retrieved.markdown, 'markdown', request.chunk, request.chunkSize);
    const metadata: WebFetchMetadata = {
      url: request.url,
      finalUrl: retrieved.finalUrl,
      statusCode: retrieved.statusCode,
      contentType: retrieved.contentType,
      contentKind: retrieved.contentKind,
      title: retrieved.title,
      fetchedAt: retrieved.fetchedAt,
      contentBytes: retrieved.contentBytes,
      markdownChars: retrieved.markdown.length,
      estimatedTokens: estimateTokens(retrieved.markdown)
    };

    logger.info('Fetched URL successfully', {
      url: request.url,
      finalUrl: retrieved.finalUrl,
      status: retrieved.statusCode,
      contentType: retrieved.contentType,
      totalChunks: chunked.pagination?.totalChunks ?? 1,
      returnedChunk: chunked.pagination?.chunk ?? 0
    });

    return {
      markdown: chunked.content,
      metadata,
      pagination: chunked.pagination
    };
  };
}

function normalizeRequest(
  request: WebFetchRequest,
  config: Pick<AppConfig, 'requestTimeoutMs' | 'defaultOutputChars' | 'maxOutputChars'>
): ResolvedWebFetchRequest {
  const chunk = request.chunk ?? 0;
  const chunkSize = request.chunkSize ?? config.defaultOutputChars;
  const timeoutMs = request.timeoutMs ?? config.requestTimeoutMs;

  if (!Number.isInteger(chunk) || chunk < 0) {
    throw new WebFetchError('PARSE_ERROR', 'chunk must be a non-negative integer');
  }

  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > config.maxOutputChars) {
    throw new WebFetchError(
      'PARSE_ERROR',
      `chunkSize must be an integer between 1 and ${config.maxOutputChars}`
    );
  }

  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > config.requestTimeoutMs) {
    throw new WebFetchError(
      'PARSE_ERROR',
      `timeoutMs must be an integer between 1 and ${config.requestTimeoutMs}`
    );
  }

  return {
    ...request,
    chunk,
    chunkSize,
    timeoutMs
  };
}

export type ContentPaginationMode = 'raw' | 'markdown';

/**
 * Splits `content` into chunks and returns the one at `chunk`.
 *
 * "markdown" mode splits on block boundaries (headings, fenced code, blank
 * lines) so a chunk edge never lands mid-structure. "raw" mode is for
 * content with no such structure to respect (e.g. a stored resource read
 * back verbatim) and just slices at `chunkSize`.
 */
export function paginateContent(
  content: string,
  mode: ContentPaginationMode,
  chunk: number,
  chunkSize: number
): { content: string; pagination?: WebFetchPagination } {
  const chunks = mode === 'markdown' ? splitMarkdownIntoChunks(content, chunkSize) : splitRawIntoChunks(content, chunkSize);
  if (chunk >= chunks.length) {
    throw new WebFetchError('PARSE_ERROR', `Requested chunk ${chunk} is out of range for ${chunks.length} chunk(s)`);
  }

  const pagination =
    chunks.length > 1
      ? {
          chunk,
          chunkSize,
          totalChunks: chunks.length,
          hasNext: chunk < chunks.length - 1,
          hasPrevious: chunk > 0
        }
      : undefined;

  return {
    content: chunks[chunk] ?? '',
    pagination
  };
}

function splitRawIntoChunks(content: string, chunkSize: number): string[] {
  if (content.length <= chunkSize) {
    return [content];
  }

  const chunks: string[] = [];
  for (let index = 0; index < content.length; index += chunkSize) {
    chunks.push(content.slice(index, index + chunkSize));
  }

  return chunks;
}

function splitMarkdownIntoChunks(markdown: string, chunkSize: number): string[] {
  if (markdown.length <= chunkSize) {
    return [markdown];
  }

  const blocks = tokenizeMarkdownBlocks(markdown);

  if (blocks.length === 0) {
    return [''];
  }

  const chunks: string[] = [];
  let currentChunk = '';

  for (const block of blocks) {
    const normalizedBlock = block.trim();
    if (!normalizedBlock) {
      continue;
    }

    if (normalizedBlock.length > chunkSize) {
      if (currentChunk) {
        chunks.push(currentChunk);
        currentChunk = '';
      }

      chunks.push(...splitOversizedBlock(normalizedBlock, chunkSize));
      continue;
    }

    const nextChunk = currentChunk ? `${currentChunk}\n\n${normalizedBlock}` : normalizedBlock;
    if (nextChunk.length <= chunkSize) {
      currentChunk = nextChunk;
      continue;
    }

    chunks.push(currentChunk);
    currentChunk = normalizedBlock;
  }

  if (currentChunk) {
    chunks.push(currentChunk);
  }

  return chunks.length > 0 ? chunks : [''];
}

/**
 * Splits Markdown into trimmed, non-empty blocks: paragraphs separated by blank lines, a new
 * block at each ATX heading, and fenced code kept whole. Used by pagination here and by the
 * document service's truncation.
 */
export function tokenizeMarkdownBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  const lines = markdown.split('\n');
  const currentBlock: string[] = [];
  let insideFence = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith('```')) {
      currentBlock.push(line);
      insideFence = !insideFence;
      continue;
    }

    if (!insideFence && trimmed.length === 0) {
      flushBlock(currentBlock, blocks);
      continue;
    }

    if (!insideFence && /^#{1,6}\s/.test(trimmed) && currentBlock.length > 0) {
      flushBlock(currentBlock, blocks);
    }

    currentBlock.push(line);
  }

  flushBlock(currentBlock, blocks);
  return blocks;
}

function splitOversizedBlock(block: string, chunkSize: number): string[] {
  if (isFencedCodeBlock(block)) {
    return splitFencedCodeBlock(block, chunkSize);
  }

  const lines = block.split('\n');
  const chunks: string[] = [];
  let currentChunk = '';

  for (const line of lines) {
    const nextChunk = currentChunk ? `${currentChunk}\n${line}` : line;
    if (nextChunk.length <= chunkSize) {
      currentChunk = nextChunk;
      continue;
    }

    if (currentChunk) {
      chunks.push(currentChunk);
      currentChunk = '';
    }

    if (line.length <= chunkSize) {
      currentChunk = line;
      continue;
    }

    for (let index = 0; index < line.length; index += chunkSize) {
      chunks.push(line.slice(index, index + chunkSize));
    }
  }

  if (currentChunk) {
    chunks.push(currentChunk);
  }

  return chunks;
}

function estimateTokens(markdown: string): number {
  return Math.ceil(markdown.length / 4);
}

function isFencedCodeBlock(block: string): boolean {
  const lines = block.split('\n');
  return lines.length >= 2 && lines[0]?.trim().startsWith('```') === true && lines.at(-1)?.trim() === '```';
}

function splitFencedCodeBlock(block: string, chunkSize: number): string[] {
  const lines = block.split('\n');
  const openingFence = lines[0] ?? '```';
  const closingFence = lines.at(-1) ?? '```';
  const codeBody = lines.slice(1, -1).join('\n');
  const maxBodyChars = Math.max(1, chunkSize - openingFence.length - closingFence.length - 2);
  const bodyChunks = splitOversizedBlock(codeBody, maxBodyChars);

  return bodyChunks.map((chunk) => `${openingFence}\n${chunk}\n${closingFence}`);
}

function flushBlock(source: string[], destination: string[]): void {
  const block = source.join('\n').trim();
  source.length = 0;
  if (block) {
    destination.push(block);
  }
}
