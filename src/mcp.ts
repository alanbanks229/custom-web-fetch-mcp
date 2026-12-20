import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';

import type { AppConfig } from './config.js';
import type { Logger } from './utils/logger.js';
import { buildSaveCommand, createDownloadUrl } from './services/download-link.js';
import { redactUrl, sanitizeFilename, type DownloadProgress, type DownloadService } from './services/downloader.js';
import { WebFetchError, toWebFetchError } from './services/errors.js';
import type { ResourceReadService } from './services/resource-read.js';
import type { ResourceMetadata } from './services/resource-store.js';
import type { WebFetchService } from './services/web-fetch.js';
import {
  WEB_SEARCH_ANNOTATIONS,
  WEB_SEARCH_DESCRIPTION,
  webSearchInputSchema,
  webSearchOutputSchema
} from './search/contract.js';
import { toSearchToolError, type WebSearchService } from './search/web-search.js';

const webFetchOutputSchema = z.object({
  ok: z.literal(true),
  content: z.string(),
  metadata: z.object({
    url: z.string(),
    finalUrl: z.string(),
    statusCode: z.number().int(),
    contentType: z.string(),
    contentKind: z.enum(['html', 'markdown', 'plain', 'json', 'xml']),
    title: z.string().optional(),
    fetchedAt: z.string(),
    contentBytes: z.number().int(),
    markdownChars: z.number().int(),
    estimatedTokens: z.number().int()
  }),
  pagination: z
    .object({
      chunk: z.number().int().min(0),
      chunkSize: z.number().int().min(1),
      totalChunks: z.number().int().min(1),
      hasNext: z.boolean(),
      hasPrevious: z.boolean()
    })
    .optional()
});

const resourceMetadataSchema = z.object({
  resourceId: z.string(),
  sha256: z.string(),
  size: z.number().int(),
  contentType: z.string(),
  filename: z.string().optional(),
  finalUrl: z.string(),
  status: z.number().int(),
  storedAt: z.string(),
  expiresAt: z.string()
});

const webDownloadOutputSchema = z.object({
  ok: z.literal(true),
  state: z.enum(['complete', 'downloading']),
  resourceId: z.string().optional(),
  filename: z.string().optional(),
  sha256: z.string().optional(),
  size: z.number().int().optional(),
  contentType: z.string().optional(),
  finalUrl: z.string().optional(),
  status: z.number().int().optional(),
  expiresAt: z.string().optional(),
  downloadUrl: z.string().optional(),
  saveCommand: z.string().optional(),
  progress: z
    .object({
      bytesReceived: z.number().int(),
      totalBytes: z.number().int().optional(),
      startedAt: z.string()
    })
    .optional()
});

const webDownloadReadOutputSchema = z.object({
  ok: z.literal(true),
  content: z.string(),
  encoding: z.enum(['utf-8', 'base64']),
  resource: resourceMetadataSchema,
  pagination: z
    .object({
      chunk: z.number().int().min(0),
      chunkSize: z.number().int().min(1),
      totalChunks: z.number().int().min(1),
      hasNext: z.boolean(),
      hasPrevious: z.boolean()
    })
    .optional(),
  range: z
    .object({
      offset: z.number().int().min(0),
      length: z.number().int().min(0),
      totalSize: z.number().int().min(0),
      hasMore: z.boolean()
    })
    .optional()
});

const WEB_DOWNLOAD_DESCRIPTION = [
  'Downloads a file of any size or type (e.g. Hugging Face .safetensors/.gguf/.bin weights) into this MCP ' +
    "server's cache. It does NOT put the file on your machine: the server is usually a different computer, so " +
    'the bytes stay there until you pull them.',
  'When state is "complete", you (the calling agent) MUST immediately run the returned saveCommand with your ' +
    'shell tool to save the file locally (it saves to ~/Downloads; change only the destination path if the user ' +
    'asked for another location), then report the saved path. Rerun the same command if it is interrupted: it ' +
    'resumes. Do not stop after this tool call or hand the user a bare URL unless saving fails.',
  'When state is "downloading", the transfer is still running on the server: call web_download again with the ' +
    'same arguments until state is "complete".',
  'To look inside a small text or JSON file without saving it (e.g. a repo\'s config.json), call ' +
    'web_download_read with the returned resourceId instead of running saveCommand.',
  'For Hugging Face, pass a single-file URL such as https://huggingface.co/<org>/<repo>/resolve/main/<file>. If ' +
    'you only have a repo or page URL, list its files first (web_fetch ' +
    'https://huggingface.co/api/models/<org>/<repo>, see siblings[].rfilename).',
  'Ask the user only for what you cannot resolve yourself: which file to fetch when several are plausible, an ' +
    'access token after a 401/403 (gated repo; pass it as headers {"Authorization": "Bearer <token>"}), or ' +
    'whether to overwrite when the destination file already exists and is not a partial copy of this same download.'
].join('\n\n');

export interface McpServices {
  readonly webFetch: WebFetchService;
  readonly download: DownloadService;
  readonly resourceRead: ResourceReadService;
  /** Present only when web_search should be registered for this request. */
  readonly webSearch?: WebSearchService;
}

export interface McpRequestContext {
  /** Origin (plus any path prefix) the calling client reaches this server at. */
  readonly publicBaseUrl: string;
  /** TCP peer address of the caller (per-client search limits). */
  readonly clientIp?: string;
}

export function createMcpServer(
  config: Pick<
    AppConfig,
    'serverName' | 'serverVersion' | 'requestTimeoutMs' | 'defaultOutputChars' | 'maxOutputChars' | 'apiKey'
  >,
  logger: Logger,
  services: McpServices,
  context: McpRequestContext
): McpServer {
  const webFetchInputSchema = z.object({
    url: z.string().min(1).describe('The URL to fetch (must be http:// or https://)'),
    chunk: z.number().int().min(0).default(0).describe('Zero-based chunk index to return'),
    chunkSize: z
      .number()
      .int()
      .min(1)
      .max(config.maxOutputChars)
      .default(config.defaultOutputChars)
      .describe(`Maximum characters to return in one chunk (1-${config.maxOutputChars})`),
    selector: z.string().min(1).max(1_000).optional().describe('Optional CSS selector for targeted HTML extraction'),
    extractMain: z.boolean().default(true).describe('Whether to prefer main content extraction heuristics'),
    includeLinks: z.boolean().default(true).describe('Whether markdown links should include destination URLs'),
    includeImages: z.boolean().default(false).describe('Whether images should be preserved as markdown image text'),
    timeoutMs: z
      .number()
      .int()
      .min(1)
      .max(config.requestTimeoutMs)
      .optional()
      .describe(`Optional per-request timeout in milliseconds (max ${config.requestTimeoutMs})`)
  });

  const server = new McpServer(
    {
      name: config.serverName,
      version: config.serverVersion
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.registerTool(
    'web_fetch',
    {
      title: 'Web Fetch',
      description:
        'Fetches content from a URL and returns it as clean, readable markdown for downstream analysis.',
      inputSchema: webFetchInputSchema,
      outputSchema: webFetchOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true
      }
    },
    async (request) => {
      logger.info('Handling web_fetch tool call', {
        url: request.url,
        chunk: request.chunk,
        chunkSize: request.chunkSize,
        selector: request.selector
      });

      try {
        const result = await services.webFetch(request);
        return {
          content: [
            {
              type: 'text',
              text: result.markdown
            }
          ],
          structuredContent: {
            ok: true,
            content: result.markdown,
            metadata: result.metadata,
            pagination: result.pagination
          }
        };
      } catch (error) {
        const webFetchError = toWebFetchError(error);
        logger.warn('web_fetch failed', {
          url: request.url,
          type: webFetchError.type,
          statusCode: webFetchError.statusCode,
          details: webFetchError.details,
          message: webFetchError.message
        });

        return {
          content: [
            {
              type: 'text',
              text: webFetchError.message
            }
          ],
          structuredContent: {
            ok: false,
            error: {
              type: webFetchError.type,
              message: webFetchError.message,
              statusCode: webFetchError.statusCode,
              details: webFetchError.details
            }
          },
          isError: true
        };
      }
    }
  );

  server.registerTool(
    'web_download',
    {
      title: 'Web Download',
      description: WEB_DOWNLOAD_DESCRIPTION,
      inputSchema: z.object({
        url: z.string().min(1).describe('URL of the single file to download (http:// or https://)'),
        headers: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Extra request headers, e.g. {"Authorization": "Bearer hf_..."} for a gated Hugging Face repo when the ' +
              "server has no HF_TOKEN. Sent only to the requested URL's origin, never to redirect targets on other hosts."
          ),
        filename: z
          .string()
          .min(1)
          .max(255)
          .optional()
          .describe('Override the suggested local filename (it is sanitized to letters, digits, ".", "_" and "-")'),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(600)
          .default(240)
          .describe(
            'How long this call waits for the transfer before returning state "downloading". The transfer continues ' +
              "on the server either way. Keep it below your MCP client's tool timeout."
          )
      }),
      outputSchema: webDownloadOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (request, extra) => {
      logger.info('Handling web_download tool call', {
        url: redactUrl(request.url),
        headerNames: Object.keys(request.headers ?? {}),
        waitSeconds: request.waitSeconds
      });

      try {
        const filenameOverride = request.filename === undefined ? undefined : requireFilename(request.filename);
        const outcome = await services.download({
          url: request.url,
          headers: request.headers,
          waitMs: request.waitSeconds * 1000,
          signal: extra.signal
        });

        if (outcome.state === 'downloading') {
          return {
            content: [{ type: 'text', text: describeProgress(outcome.progress) }],
            structuredContent: { ok: true, state: 'downloading', progress: outcome.progress }
          };
        }

        const { resource } = outcome;
        const filename = filenameOverride ?? sanitizeFilename(resource.filename) ?? resource.sha256;
        const downloadUrl = createDownloadUrl(context.publicBaseUrl, resource, config.apiKey);
        const saveCommand = buildSaveCommand(downloadUrl, filename);

        return {
          content: [{ type: 'text', text: describeCompletedDownload(resource, filename, saveCommand) }],
          structuredContent: {
            ok: true,
            state: 'complete',
            resourceId: resource.resourceId,
            filename,
            sha256: resource.sha256,
            size: resource.size,
            contentType: resource.contentType,
            finalUrl: resource.finalUrl,
            status: resource.status,
            expiresAt: resource.expiresAt,
            downloadUrl,
            saveCommand
          }
        };
      } catch (error) {
        return toToolError('web_download', error, logger, { url: redactUrl(request.url) });
      }
    }
  );

  server.registerTool(
    'web_download_read',
    {
      title: 'Read Downloaded File',
      description:
        'Reads back a file that web_download cached on this server, inline: a JSON Pointer selection from a JSON document, ' +
        'chunked UTF-8 text, or a byte range as base64. Meant for inspecting moderately sized text or JSON. To get ' +
        'a large or binary file onto your machine, run the saveCommand/downloadUrl from web_download instead.',
      inputSchema: z.object({
        resourceId: z.string().min(1).describe('resourceId returned by web_download'),
        jsonPointer: z
          .string()
          .optional()
          .describe('RFC 6901 JSON Pointer into a JSON resource, e.g. "/siblings/0". Cannot be combined with offset/length'),
        chunk: z.number().int().min(0).optional().describe('Zero-based chunk index of the text to return'),
        chunkSize: z
          .number()
          .int()
          .min(1)
          .max(config.maxOutputChars)
          .optional()
          .describe(`Maximum characters per chunk (1-${config.maxOutputChars})`),
        offset: z.number().int().min(0).optional().describe('Byte offset for a raw byte-range read'),
        length: z
          .number()
          .int()
          .min(1)
          .max(config.maxOutputChars)
          .optional()
          .describe(`Number of bytes for a raw byte-range read (1-${config.maxOutputChars})`),
        encoding: z
          .enum(['utf-8', 'base64'])
          .optional()
          .describe('"base64" for binary byte ranges; requires offset/length')
      }),
      outputSchema: webDownloadReadOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (request) => {
      logger.info('Handling web_download_read tool call', {
        resourceId: request.resourceId,
        jsonPointer: request.jsonPointer,
        chunk: request.chunk,
        offset: request.offset,
        length: request.length
      });

      try {
        const result = await services.resourceRead(request);
        return {
          content: [{ type: 'text', text: result.content }],
          structuredContent: {
            ok: true,
            content: result.content,
            encoding: result.encoding,
            resource: result.resource,
            pagination: result.pagination,
            range: result.range
          }
        };
      } catch (error) {
        return toToolError('web_download_read', error, logger, { resourceId: request.resourceId });
      }
    }
  );

  const webSearch = services.webSearch;
  if (webSearch) {
    server.registerTool(
      'web_search',
      {
        title: 'Web Search',
        description: WEB_SEARCH_DESCRIPTION,
        inputSchema: webSearchInputSchema,
        outputSchema: webSearchOutputSchema,
        annotations: WEB_SEARCH_ANNOTATIONS
      },
      async (input, extra) => {
        try {
          const result = await webSearch(input, { signal: extra.signal, clientIp: context.clientIp ?? 'unknown' });
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(result) }],
            structuredContent: result
          };
        } catch (error) {
          const searchError = toSearchToolError(error);
          logger.warn('web_search failed', { type: searchError.type, retryable: searchError.retryable, ...searchError.info });
          // Errors carry text only: SDK 1.x clients validate structuredContent even on errors (R9).
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(searchError.toJSON()) }],
            isError: true
          };
        }
      }
    );
  }

  return server;
}

function requireFilename(raw: string): string {
  const filename = sanitizeFilename(raw);
  if (!filename) {
    throw new WebFetchError('PARSE_ERROR', 'filename must contain at least one letter or digit');
  }

  return filename;
}

function describeCompletedDownload(resource: ResourceMetadata, filename: string, saveCommand: string): string {
  const lines = [
    `Cached ${filename} (${formatBytes(resource.size)}, sha256 ${resource.sha256}) on the MCP server. ` +
      'It is NOT on this machine yet. Save it now by running:',
    saveCommand,
    'If curl is interrupted, rerun the same command; it resumes. Verify afterwards with: ' +
      `shasum -a 256 "$HOME/Downloads/${filename}" (expect ${resource.sha256}).`,
    `The download link expires at ${resource.expiresAt}.`
  ];

  if (/^text\/html\b/i.test(resource.contentType)) {
    lines.push(
      `Warning: the upstream returned an HTML page (${resource.contentType}), not a file. If you expected a ` +
        'model file, you probably passed a repo or page URL; use a .../resolve/<revision>/<file> URL instead.'
    );
  }

  return lines.join('\n');
}

function describeProgress(progress: DownloadProgress): string {
  const total = progress.totalBytes === undefined ? '' : ` of ${formatBytes(progress.totalBytes)}`;
  return (
    `Still downloading on the MCP server: ${formatBytes(progress.bytesReceived)}${total} received since ` +
    `${progress.startedAt}. The transfer continues server-side; call web_download again with the same ` +
    'arguments to keep waiting for it.'
  );
}

function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }

  return unit === 0 ? `${bytes} B` : `${value.toFixed(2)} ${units[unit]}`;
}

function toToolError(toolName: string, error: unknown, logger: Logger, meta: Record<string, unknown>) {
  const webFetchError = toWebFetchError(error);
  logger.warn(`${toolName} failed`, {
    ...meta,
    type: webFetchError.type,
    statusCode: webFetchError.statusCode,
    details: webFetchError.details,
    message: webFetchError.message
  });

  return {
    content: [
      {
        type: 'text' as const,
        text: webFetchError.details ? `${webFetchError.message}\n${webFetchError.details}` : webFetchError.message
      }
    ],
    structuredContent: {
      ok: false,
      error: {
        type: webFetchError.type,
        message: webFetchError.message,
        statusCode: webFetchError.statusCode,
        details: webFetchError.details
      }
    },
    isError: true
  };
}
