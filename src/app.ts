import { createHash, timingSafeEqual } from 'node:crypto';
import { STATUS_CODES } from 'node:http';

import type { Express, NextFunction, Request, Response } from 'express';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import type { AppConfig } from './config.js';
import { createMcpServer } from './mcp.js';
import { hasValidDownloadSignature } from './services/download-link.js';
import type { DownloadService } from './services/downloader.js';
import { createDownloadService, sanitizeFilename } from './services/downloader.js';
import { toWebFetchError, type WebFetchError } from './services/errors.js';
import { createResourceReadService } from './services/resource-read.js';
import type { LocatedResource, ResourceStore } from './services/resource-store.js';
import { assertResourceId, createResourceStore } from './services/resource-store.js';
import type { WebFetchService } from './services/web-fetch.js';
import { createSearchServices, searchHealth, type SearchServices } from './search/web-search.js';
import { createWebFetchService } from './services/web-fetch.js';
import type { Logger } from './utils/logger.js';
import { createLogger } from './utils/logger.js';
import { RateLimiter } from './utils/rate-limiter.js';

export interface AppDependencies {
  readonly logger?: Logger;
  readonly webFetch?: WebFetchService;
  readonly resourceStore?: ResourceStore;
  readonly download?: DownloadService;
  /** The web search bundle. Built once here when absent and search is enabled. */
  readonly search?: SearchServices;
}

export function createAppResourceStore(
  config: Pick<AppConfig, 'resourceStoreDir' | 'resourceTtlMs' | 'maxDownloadBytes'>
): ResourceStore {
  return createResourceStore({
    directory: config.resourceStoreDir,
    ttlMs: config.resourceTtlMs,
    maxBytes: config.maxDownloadBytes
  });
}

export function createApp(config: AppConfig, dependencies: AppDependencies = {}): Express {
  const logger = dependencies.logger ?? createLogger(config.logLevel);
  const webFetch = dependencies.webFetch ?? createWebFetchService(config, logger);
  const resourceStore = dependencies.resourceStore ?? createAppResourceStore(config);
  const download = dependencies.download ?? createDownloadService(config, logger, resourceStore);
  const resourceRead = createResourceReadService(config, logger, resourceStore);
  // When search is disabled this constructs nothing and only carries the reason.
  const search: SearchServices = dependencies.search ?? createSearchServices(config, logger);
  const rateLimiter = new RateLimiter(config.rateLimitWindowMs, config.rateLimitMax);
  // Separate bucket: MCP polling while a transfer runs must not 429 the
  // client's curl, and vice versa.
  const downloadRateLimiter = new RateLimiter(config.rateLimitWindowMs, config.rateLimitMax);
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

  // Search status for the operator. Protected like /mcp; /health itself stays unchanged.
  app.get('/health/search', (req, res, next) => enforceApiKey(req, res, next, config.apiKey));
  app.get('/health/search', (req, res, next) => enforceRateLimit(req, res, next, rateLimiter));
  app.get('/health/search', async (_req, res) => {
    try {
      res.json(await searchHealth(search, config));
    } catch (error) {
      logger.warn('Search health check failed', { message: error instanceof Error ? error.message : String(error) });
      res.json({ enabled: search.enabled, state: 'unknown', reason: 'health_check_failed' });
    }
  });

  app.post('/mcp', (req, res, next) => enforceApiKey(req, res, next, config.apiKey));
  app.post('/mcp', (req, res, next) => enforceRateLimit(req, res, next, rateLimiter));
  app.post('/mcp', async (req, res) => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    // Tool registration is decided per request (02 — Tool registration, per request): web_search is
    // listed only when a search route is usable, but stays callable so a stale client gets a typed error.
    let offerSearch = false;
    if (search.enabled && search.webSearch && search.availability) {
      if (bodyHasMethod(req.body, 'tools/list')) {
        offerSearch = (await search.availability.check({ forceProbe: false })).available;
      } else {
        offerSearch = true;
      }
    }

    const server = createMcpServer(
      config,
      logger,
      { webFetch, download, resourceRead, ...(offerSearch ? { webSearch: search.webSearch } : {}) },
      { publicBaseUrl: resolvePublicBaseUrl(req, config), clientIp: getClientIp(req) }
    );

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

  app.get('/downloads/:resourceId', (req, res, next) => enforceDownloadAuth(req, res, next, config.apiKey));
  app.get('/downloads/:resourceId', (req, res, next) => enforceRateLimit(req, res, next, downloadRateLimiter));
  app.get('/downloads/:resourceId', async (req, res) => {
    let located: LocatedResource;
    try {
      assertResourceId(req.params.resourceId);
      located = await resourceStore.locate(req.params.resourceId);
    } catch (error) {
      sendStoreError(res, toWebFetchError(error));
      return;
    }

    const { metadata } = located;
    // send handles Range (206/416), HEAD, and conditional requests, streaming
    // from disk so a resumed multi-GB transfer never sits in memory.
    res.sendFile(
      located.path,
      {
        headers: {
          'Content-Type': metadata.contentType || 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${sanitizeFilename(metadata.filename) ?? metadata.resourceId}"`,
          ETag: `"${metadata.sha256}"`,
          'X-Content-Type-Options': 'nosniff'
        },
        dotfiles: 'allow',
        etag: false,
        lastModified: false,
        cacheControl: false
      },
      (error?: SendFileError) => {
        if (!error) {
          return;
        }

        if (error.code === 'ECONNABORTED') {
          logger.debug('Download aborted by client', { resourceId: metadata.resourceId });
          return;
        }

        const status = typeof error.status === 'number' ? error.status : 500;
        if (status >= 500) {
          logger.warn('Download failed', { resourceId: metadata.resourceId, message: error.message });
        }

        if (res.headersSent) {
          return;
        }

        for (const name of res.getHeaderNames()) {
          res.removeHeader(name);
        }

        res
          .set(error.headers ?? {})
          .status(status)
          .json({ error: { message: STATUS_CODES[status] ?? 'Download failed' } });
      }
    );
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

interface SendFileError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly headers?: Record<string, string>;
}

/**
 * The address the calling client reached us at, so the downloadUrl we hand
 * back is one it can actually fetch. config.host is usually 0.0.0.0.
 */
function resolvePublicBaseUrl(req: Request, config: Pick<AppConfig, 'publicBaseUrl' | 'host' | 'port'>): string {
  if (config.publicBaseUrl) {
    return config.publicBaseUrl;
  }

  const host = req.get('host');
  if (host) {
    try {
      return new URL(`${req.protocol}://${host}`).origin;
    } catch {
      // Fall through to the configured address.
    }
  }

  return `http://${config.host}:${config.port}`;
}

function sendStoreError(res: Response, error: WebFetchError): void {
  if (error.type === 'PARSE_ERROR') {
    res.status(400).json({ error: { type: error.type, message: error.message } });
    return;
  }

  if (error.type === 'RESOURCE_NOT_FOUND') {
    res.status(404).json({ error: { type: error.type, message: error.message } });
    return;
  }

  res.status(500).json({ error: { message: 'Internal server error' } });
}

function enforceDownloadAuth(
  req: Request,
  res: Response,
  next: NextFunction,
  apiKey: string | undefined
): void {
  if (apiKey && hasValidDownloadSignature(String(req.params.resourceId), req.query, apiKey)) {
    next();
    return;
  }

  enforceApiKey(req, res, next, apiKey);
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

  if (!apiKeyMatches(req.header('x-api-key'), apiKey)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  next();
}

/** Constant-time comparison; hashing first makes the inputs equal length. */
export function apiKeyMatches(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== 'string') {
    return false;
  }

  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(provided), digest(expected));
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

/**
 * The TCP peer address. X-Forwarded-For is deliberately ignored: clients
 * connect directly (no reverse proxy sits in front of this server), so the
 * header is caller-controlled and would let one client dodge its rate limit.
 */
function getClientIp(req: Request): string {
  return req.socket.remoteAddress || 'unknown';
}

/** True when the JSON-RPC body (a single message or a batch) contains the given method. */
export function bodyHasMethod(body: unknown, method: string): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(
    (message) => typeof message === 'object' && message !== null && (message as { method?: unknown }).method === method
  );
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
