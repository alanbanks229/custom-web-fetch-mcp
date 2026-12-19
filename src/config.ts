import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { loadSearchConfig, type SearchConfig } from './search/config.js';
import type { LogLevel } from './utils/logger.js';

export interface AppConfig {
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly requestTimeoutMs: number;
  readonly maxFetchBytes: number;
  readonly maxDownloadBytes: number;
  readonly resourceStoreDir: string;
  readonly resourceTtlMs: number;
  readonly maxRedirects: number;
  readonly defaultOutputChars: number;
  readonly maxOutputChars: number;
  readonly userAgent: string;
  /** Honour robots.txt (RFC 9309) for web_fetch and web_search page reads. Absent means true. */
  readonly respectRobotsTxt?: boolean;
  readonly rateLimitWindowMs: number;
  readonly rateLimitMax: number;
  readonly apiKey: string | undefined;
  readonly hfToken: string | undefined;
  readonly publicBaseUrl: string | undefined;
  readonly corsOrigins: readonly string[];
  readonly allowedHosts: readonly string[];
  readonly serverName: string;
  readonly serverVersion: string;
  /** Optional web search. `undefined` means disabled (tests build AppConfig objects without it). */
  readonly search?: SearchConfig;
}

const DEFAULT_SERVER_NAME = 'web-fetch-mcp';
const DEFAULT_SERVER_VERSION = '1.0.0';
const MIN_API_KEY_LENGTH = 16;
const PLACEHOLDER_API_KEYS = new Set(['your-secure-random-api-key-here', 'changeme', 'change-me']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const config: AppConfig = {
    host: env.HOST?.trim() || '0.0.0.0',
    port: parseNumber(env.PORT, 3000, 'PORT'),
    logLevel: parseLogLevel(env.LOG_LEVEL),
    requestTimeoutMs: parseNumber(env.REQUEST_TIMEOUT_MS, 30_000, 'REQUEST_TIMEOUT_MS'),
    maxFetchBytes: parseNumber(env.MAX_FETCH_BYTES, 10 * 1024 * 1024, 'MAX_FETCH_BYTES'),
    maxDownloadBytes: parseNumber(env.MAX_DOWNLOAD_BYTES, 50 * 1024 ** 3, 'MAX_DOWNLOAD_BYTES'),
    resourceStoreDir: path.resolve(
      env.RESOURCE_STORE_DIR?.trim() || path.join(os.tmpdir(), 'web-fetch-mcp', 'resources')
    ),
    resourceTtlMs: parseNumber(env.RESOURCE_TTL_MS, 24 * 60 * 60 * 1000, 'RESOURCE_TTL_MS'),
    maxRedirects: parseNumber(env.MAX_REDIRECTS, 5, 'MAX_REDIRECTS'),
    defaultOutputChars: parseNumber(env.DEFAULT_OUTPUT_CHARS, 15_000, 'DEFAULT_OUTPUT_CHARS'),
    maxOutputChars: parseNumber(env.MAX_OUTPUT_CHARS, 50_000, 'MAX_OUTPUT_CHARS'),
    userAgent: env.USER_AGENT?.trim() || 'web-fetch-mcp/1.0',
    respectRobotsTxt: parseBoolean(env.RESPECT_ROBOTS_TXT, true, 'RESPECT_ROBOTS_TXT'),
    rateLimitWindowMs: parseNumber(env.RATE_LIMIT_WINDOW_MS, 60_000, 'RATE_LIMIT_WINDOW_MS'),
    rateLimitMax: parseNumber(env.RATE_LIMIT_MAX, 60, 'RATE_LIMIT_MAX'),
    apiKey: emptyToUndefined(env.API_KEY),
    hfToken: emptyToUndefined(env.HF_TOKEN),
    publicBaseUrl: parsePublicBaseUrl(env.PUBLIC_BASE_URL),
    corsOrigins: splitList(env.CORS_ORIGIN),
    allowedHosts: parseAllowedHosts(env.ALLOWED_HOSTS),
    serverName: DEFAULT_SERVER_NAME,
    serverVersion: env.npm_package_version?.trim() || DEFAULT_SERVER_VERSION,
    search: loadSearchConfig(env)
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

  if (config.maxDownloadBytes === 0) {
    throw new Error('Environment variable MAX_DOWNLOAD_BYTES must be greater than 0');
  }

  if (config.resourceTtlMs === 0) {
    throw new Error('Environment variable RESOURCE_TTL_MS must be greater than 0');
  }

  assertAccessControl(config);

  return config;
}

/**
 * Fails closed: a server other machines can reach must require an API key,
 * and the key must not be trivially guessable. There is no override.
 */
function assertAccessControl(config: Pick<AppConfig, 'host' | 'apiKey'>): void {
  if (config.apiKey !== undefined) {
    if (config.apiKey.length < MIN_API_KEY_LENGTH || PLACEHOLDER_API_KEYS.has(config.apiKey.toLowerCase())) {
      throw new Error(
        `Environment variable API_KEY must be a random secret of at least ${MIN_API_KEY_LENGTH} characters ` +
          '(for example from: openssl rand -hex 32)'
      );
    }

    return;
  }

  if (!isLoopbackHost(config.host)) {
    throw new Error(
      `Environment variable API_KEY is required when HOST (${config.host}) is not a loopback address: ` +
        'without it anyone who can reach this machine on the network can use the server. ' +
        'Set API_KEY (for example from: openssl rand -hex 32) or set HOST=127.0.0.1.'
    );
  }
}

export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost') {
    return true;
  }

  if (net.isIPv4(value)) {
    return value.startsWith('127.');
  }

  return value === '::1' || value === '0:0:0:0:0:0:0:1';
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

function parseBoolean(value: string | undefined, fallback: boolean, name: string): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return fallback;
  }

  if (normalized === 'true') {
    return true;
  }

  if (normalized === 'false') {
    return false;
  }

  throw new Error(`Environment variable ${name} must be true or false`);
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

/**
 * The MCP SDK's Host-header check compares only the hostname of the Host header, lower-cased
 * and with IPv6 in brackets (`new URL('http://' + host).hostname`). An entry with a port or a
 * scheme therefore never matches and would reject every request, so it fails at startup instead.
 * Entries are lower-cased, and a bare IPv6 literal such as `::1` is bracketed.
 */
export function parseAllowedHosts(value: string | undefined): readonly string[] {
  return splitList(value).map((raw) => {
    let entry = raw.toLowerCase();
    if (!entry.startsWith('[') && /^[0-9a-f:.]+$/.test(entry) && (entry.match(/:/g)?.length ?? 0) >= 2) {
      entry = `[${entry}]`;
    }

    let hostname: string | undefined;
    try {
      hostname = new URL(`http://${entry}`).hostname;
    } catch {
      hostname = undefined;
    }

    if (hostname !== entry) {
      throw new Error(
        `Environment variable ALLOWED_HOSTS: "${raw}" must be a hostname or IP address without a port or scheme ` +
          '(for example: localhost,127.0.0.1,[::1],my-mac.local,192.168.1.50)'
      );
    }

    return entry;
  });
}

function parsePublicBaseUrl(value: string | undefined): string | undefined {
  const trimmed = emptyToUndefined(value);
  if (!trimmed) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Environment variable PUBLIC_BASE_URL must be an absolute http:// or https:// URL');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Environment variable PUBLIC_BASE_URL must be an absolute http:// or https:// URL');
  }

  return parsed.toString().replace(/\/+$/, '');
}

function emptyToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
