import type { LogLevel } from './utils/logger.js';

export interface AppConfig {
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly requestTimeoutMs: number;
  readonly maxFetchBytes: number;
  readonly maxRedirects: number;
  readonly defaultOutputChars: number;
  readonly maxOutputChars: number;
  readonly userAgent: string;
  readonly rateLimitWindowMs: number;
  readonly rateLimitMax: number;
  readonly apiKey: string | undefined;
  readonly corsOrigins: readonly string[];
  readonly allowedHosts: readonly string[];
  readonly serverName: string;
  readonly serverVersion: string;
}

const DEFAULT_SERVER_NAME = 'web-fetch-mcp';
const DEFAULT_SERVER_VERSION = '1.0.0';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const config: AppConfig = {
    host: env.HOST?.trim() || '0.0.0.0',
    port: parseNumber(env.PORT, 3000, 'PORT'),
    logLevel: parseLogLevel(env.LOG_LEVEL),
    requestTimeoutMs: parseNumber(env.REQUEST_TIMEOUT_MS, 30_000, 'REQUEST_TIMEOUT_MS'),
    maxFetchBytes: parseNumber(env.MAX_FETCH_BYTES, 10 * 1024 * 1024, 'MAX_FETCH_BYTES'),
    maxRedirects: parseNumber(env.MAX_REDIRECTS, 5, 'MAX_REDIRECTS'),
    defaultOutputChars: parseNumber(env.DEFAULT_OUTPUT_CHARS, 15_000, 'DEFAULT_OUTPUT_CHARS'),
    maxOutputChars: parseNumber(env.MAX_OUTPUT_CHARS, 50_000, 'MAX_OUTPUT_CHARS'),
    userAgent: env.USER_AGENT?.trim() || 'web-fetch-mcp/1.0',
    rateLimitWindowMs: parseNumber(env.RATE_LIMIT_WINDOW_MS, 60_000, 'RATE_LIMIT_WINDOW_MS'),
    rateLimitMax: parseNumber(env.RATE_LIMIT_MAX, 60, 'RATE_LIMIT_MAX'),
    apiKey: emptyToUndefined(env.API_KEY),
    corsOrigins: splitList(env.CORS_ORIGIN),
    allowedHosts: splitList(env.ALLOWED_HOSTS),
    serverName: DEFAULT_SERVER_NAME,
    serverVersion: env.npm_package_version?.trim() || DEFAULT_SERVER_VERSION
  };

  if (config.defaultOutputChars === 0) {
    throw new Error('Environment variable DEFAULT_OUTPUT_CHARS must be greater than 0');
  }

  if (config.maxOutputChars === 0) {
    throw new Error('Environment variable MAX_OUTPUT_CHARS must be greater than 0');
  }

  if (config.defaultOutputChars > config.maxOutputChars) {
    throw new Error('Environment variable DEFAULT_OUTPUT_CHARS must be less than or equal to MAX_OUTPUT_CHARS');
  }

  return config;
}

function parseNumber(value: string | undefined, fallback: number, name: string): number {
  if (!value?.trim()) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative integer`);
  }

  return parsed;
}

function parseLogLevel(value: string | undefined): LogLevel {
  switch (value?.trim().toLowerCase()) {
    case undefined:
    case '':
    case 'info':
      return 'info';
    case 'debug':
    case 'warn':
    case 'error':
      return value.trim().toLowerCase() as LogLevel;
    default:
      throw new Error(`Environment variable LOG_LEVEL must be one of: debug, info, warn, error`);
  }
}

function splitList(value: string | undefined): readonly string[] {
  if (!value?.trim()) {
    return [];
  }

  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function emptyToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
