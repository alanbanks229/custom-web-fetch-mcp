import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';

import type { AppConfig } from './config.js';
import type { Logger } from './utils/logger.js';
import { toWebFetchError } from './services/errors.js';
import type { WebFetchService } from './services/web-fetch.js';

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

export function createMcpServer(
  config: Pick<
    AppConfig,
    'serverName' | 'serverVersion' | 'requestTimeoutMs' | 'defaultOutputChars' | 'maxOutputChars'
  >,
  logger: Logger,
  webFetch: WebFetchService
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
    selector: z.string().min(1).optional().describe('Optional CSS selector for targeted HTML extraction'),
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
      description:
        'Fetches content from a URL and returns it as clean, readable markdown for downstream analysis.',
      inputSchema: webFetchInputSchema,
      outputSchema: webFetchOutputSchema,
      annotations: {
        readOnlyHint: true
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
        const result = await webFetch(request);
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

  return server;
}
