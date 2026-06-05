import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_URL_LENGTH = 4_096;
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'host.docker.internal'
]);

export interface UrlSafetyOptions {
  readonly allowPrivateHosts?: boolean;
}

export class UrlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UrlValidationError';
  }
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

export class HostResolutionError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'HostResolutionError';
  }
}

export function validateUrlInput(urlValue: string): URL {
  if (typeof urlValue !== 'string' || urlValue.trim().length === 0) {
    throw new UrlValidationError('A non-empty URL is required');
  }

  if (urlValue.length > MAX_URL_LENGTH) {
    throw new UrlValidationError(`URL exceeds the maximum supported length of ${MAX_URL_LENGTH} characters`);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlValue);
  } catch {
    throw new UrlValidationError('URL is not valid');
  }

  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new UrlValidationError('Only HTTP and HTTPS URLs are supported');
  }

  if (parsedUrl.username || parsedUrl.password) {
    throw new UrlValidationError('URLs with embedded credentials are not allowed');
  }

  return parsedUrl;
}

export async function assertUrlIsSafe(parsedUrl: URL, options: UrlSafetyOptions = {}): Promise<void> {
  if (options.allowPrivateHosts) {
    return;
  }

  const hostname = stripIpv6Brackets(parsedUrl.hostname).toLowerCase();
  if (hostname.length === 0) {
    throw new UnsafeUrlError('URL hostname is required');
  }

  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) {
    throw new UnsafeUrlError('Access to localhost is not allowed');
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    assertPublicIp(hostname);
    return;
  }

  let records;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch (error) {
    throw new HostResolutionError(`Could not resolve hostname: ${hostname}`, { cause: error });
  }

  if (records.length === 0) {
    throw new HostResolutionError(`Could not resolve hostname: ${hostname}`);
  }

  for (const record of records) {
    assertPublicIp(record.address);
  }
}

export function assertPublicIp(ipAddress: string): void {
  const normalizedIp = normalizeIp(ipAddress);
  const version = net.isIP(normalizedIp);

  if (version === 4 && isPrivateIpv4(normalizedIp)) {
    throw new UnsafeUrlError('Access to private or reserved IPv4 ranges is not allowed');
  }

  if (version === 6 && isPrivateIpv6(normalizedIp)) {
    throw new UnsafeUrlError('Access to private or reserved IPv6 ranges is not allowed');
  }
}

function normalizeIp(ipAddress: string): string {
  const withoutBrackets = stripIpv6Brackets(ipAddress);
  const lower = withoutBrackets.toLowerCase();

  if (lower.startsWith('::ffff:')) {
    return lower.slice('::ffff:'.length);
  }

  return lower;
}

function stripIpv6Brackets(value: string): string {
  return value.replace(/^\[/, '').replace(/\]$/, '');
}

function isPrivateIpv4(ipAddress: string): boolean {
  const octets = ipAddress.split('.').map((part) => Number.parseInt(part, 10));
  const [a, b] = octets;

  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }

  if (a === 0 || a === 10 || a === 127) {
    return true;
  }

  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }

  if (a === 169 && b === 254) {
    return true;
  }

  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }

  if (a === 192) {
    if (b === 0 || b === 168) {
      return true;
    }

    if (b === 0 && octets[2] === 2) {
      return true;
    }

    if (b === 88 && octets[2] === 99) {
      return true;
    }
  }

  if (a === 198) {
    if (b === 18 || b === 19) {
      return true;
    }

    if (b === 51 && octets[2] === 100) {
      return true;
    }
  }

  if (a === 203 && b === 0 && octets[2] === 113) {
    return true;
  }

  if (a >= 224 || a === 255) {
    return true;
  }

  return false;
}

function isPrivateIpv6(ipAddress: string): boolean {
  if (
    ipAddress === '::' ||
    ipAddress === '::1' ||
    ipAddress.startsWith('fc') ||
    ipAddress.startsWith('fd') ||
    ipAddress.startsWith('fe8') ||
    ipAddress.startsWith('fe9') ||
    ipAddress.startsWith('fea') ||
    ipAddress.startsWith('feb') ||
    ipAddress.startsWith('ff')
  ) {
    return true;
  }

  return ipAddress.startsWith('2001:db8');
}
