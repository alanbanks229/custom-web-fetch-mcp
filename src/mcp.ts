import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';

import type { AppConfig } from './config.js';
import type { Logger } from './utils/logger.js';
import type { WebFetchService } from './services/web-fetch.js';

export function createMcpServer(
  config: Pick<AppConfig, 'serverName' | 'serverVersion'>,
  logger: Logger,
  webFetch: WebFetchService
): McpServer {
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
      inputSchema: {
        url: z.string().min(1).describe('The URL to fetch (must be http:// or https://)')
      },
      annotations: {
        readOnlyHint: true
      }
    },
    async ({ url }) => {
      logger.info('Handling web_fetch tool call', { url });
      const result = await webFetch(url);
      return {
        content: [
          {
            type: 'text',
            text: result.markdown
          }
        ]
      };
    }
  );

  return server;
}
