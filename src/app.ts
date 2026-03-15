import type { Express, NextFunction, Request, Response } from 'express';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import type { AppConfig } from './config.js';
import { createMcpServer } from './mcp.js';
import type { WebFetchService } from './services/web-fetch.js';
import { createWebFetchService } from './services/web-fetch.js';
import type { Logger } from './utils/logger.js';
import { createLogger } from './utils/logger.js';
import { RateLimiter } from './utils/rate-limiter.js';

export interface AppDependencies {
  readonly logger?: Logger;
  readonly webFetch?: WebFetchService;
}

export function createApp(config: AppConfig, dependencies: AppDependencies = {}): Express {
  const logger = dependencies.logger ?? createLogger(config.logLevel);
  const webFetch = dependencies.webFetch ?? createWebFetchService(config, logger);
  const rateLimiter = new RateLimiter(config.rateLimitWindowMs, config.rateLimitMax);
  const app = createMcpExpressApp({
    host: config.host,
    allowedHosts: config.allowedHosts.length > 0 ? [...config.allowedHosts] : undefined
  });

  app.disable('x-powered-by');

  app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
      logger.info('HTTP request complete', {
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        durationMs: Date.now() - startedAt
      });
    });

    next();
  });

  app.use((req, res, next) => applyCors(req, res, config.corsOrigins, next));

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      name: config.serverName,
      version: config.serverVersion
    });
  });

  app.post('/mcp', (req, res, next) => enforceApiKey(req, res, next, config.apiKey));
  app.post('/mcp', (req, res, next) => enforceRateLimit(req, res, next, rateLimiter));
  app.post('/mcp', async (req, res) => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    const server = createMcpServer(config, logger, webFetch);

    const cleanup = once(async () => {
      await Promise.allSettled([transport.close(), server.close()]);
    });

    res.once('close', () => {
      void cleanup();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logger.error('MCP request failed', formatError(error));

      if (!res.headersSent) {
        res.status(500).json(jsonRpcError(-32603, 'Internal server error'));
      }
    } finally {
      if (res.writableEnded) {
        await cleanup();
      }
    }
  });

  app.all('/mcp', (_req, res) => {
    res.status(405).set('Allow', 'POST').json(jsonRpcError(-32000, 'Method not allowed.'));
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logger.error('Unhandled application error', formatError(error));

    if (res.headersSent) {
      return;
    }

    if (isJsonSyntaxError(error)) {
      res.status(400).json(jsonRpcError(-32700, 'Invalid JSON body'));
      return;
    }

    res.status(500).json(jsonRpcError(-32603, 'Internal server error'));
  });

  return app;
}

function applyCors(
  req: Request,
  res: Response,
  allowedOrigins: readonly string[],
  next: NextFunction
): void {
  if (allowedOrigins.length === 0) {
    next();
    return;
  }

  const origin = req.header('origin');
  if (!origin) {
    next();
    return;
  }

  if (!allowedOrigins.includes(origin)) {
    if (req.method === 'OPTIONS') {
      res.status(403).json({ error: 'Origin not allowed' });
      return;
    }

    next();
    return;
  }

  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, MCP-Session-Id');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  next();
}

function enforceApiKey(
  req: Request,
  res: Response,
  next: NextFunction,
  apiKey: string | undefined
): void {
  if (!apiKey) {
    next();
    return;
  }

  if (req.header('x-api-key') !== apiKey) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  next();
}

function enforceRateLimit(
  req: Request,
  res: Response,
  next: NextFunction,
  rateLimiter: RateLimiter
): void {
  const ip = getClientIp(req);
  const result = rateLimiter.check(ip);

  res.setHeader('X-RateLimit-Limit', String(result.limit));
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));
  res.setHeader('X-RateLimit-Reset', String(result.resetAt));

  if (!result.allowed) {
    if (typeof result.retryAfterSeconds === 'number') {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
    }

    res.status(429).json({ error: 'Too Many Requests' });
    return;
  }

  next();
}

function getClientIp(req: Request): string {
  const forwardedFor = req.header('x-forwarded-for');
  if (forwardedFor) {
    return forwardedFor.split(',', 1)[0]?.trim() || 'unknown';
  }

  return req.ip || req.socket.remoteAddress || 'unknown';
}

function jsonRpcError(code: number, message: string): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    error: { code, message },
    id: null
  };
}

function isJsonSyntaxError(error: unknown): boolean {
  return (
    error instanceof SyntaxError &&
    'body' in error &&
    typeof (error as Record<string, unknown>).body === 'string'
  );
}

function formatError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      message: error.message,
      name: error.name,
      stack: error.stack
    };
  }

  return { error };
}

function once<T extends Array<unknown>>(callback: (...args: T) => Promise<void>): (...args: T) => Promise<void> {
  let invoked = false;
  return async (...args: T) => {
    if (invoked) {
      return;
    }

    invoked = true;
    await callback(...args);
  };
}
