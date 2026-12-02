import { createHmac, timingSafeEqual } from 'node:crypto';

import type { ResourceMetadata } from './resource-store.js';

const SIGNATURE_CONTEXT = 'web-fetch-mcp:download:v1';

/**
 * Builds the URL a remote client pulls a stored resource from.
 *
 * With an API key configured, the URL is presigned (HMAC keyed by that key,
 * expiring with the resource) so the calling agent can fetch it with a plain
 * curl: the key itself lives in the MCP client's config, where the agent
 * cannot reach it.
 */
export function createDownloadUrl(
  baseUrl: string,
  resource: Pick<ResourceMetadata, 'resourceId' | 'expiresAt'>,
  apiKey: string | undefined
): string {
  const url = new URL(`downloads/${resource.resourceId}`, `${baseUrl.replace(/\/+$/, '')}/`);
  if (apiKey) {
    const expires = Math.floor(Date.parse(resource.expiresAt) / 1000);
    url.searchParams.set('expires', String(expires));
    url.searchParams.set('signature', sign(resource.resourceId, expires, apiKey));
  }

  return url.toString();
}

export function hasValidDownloadSignature(
  resourceId: string,
  query: Readonly<Record<string, unknown>>,
  apiKey: string,
  now = Date.now()
): boolean {
  const { expires, signature } = query;
  if (typeof expires !== 'string' || typeof signature !== 'string' || !/^\d{1,12}$/.test(expires)) {
    return false;
  }

  const expiresAt = Number.parseInt(expires, 10);
  if (expiresAt * 1000 <= now) {
    return false;
  }

  const expected = Buffer.from(sign(resourceId, expiresAt, apiKey));
  const actual = Buffer.from(signature);
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

/** `filename` must already be sanitized; the URL is quoted here. */
export function buildSaveCommand(downloadUrl: string, filename: string): string {
  return `curl -fL -C - --retry 5 -o "$HOME/Downloads/${filename}" ${shellQuote(downloadUrl)}`;
}

function sign(resourceId: string, expires: number, apiKey: string): string {
  return createHmac('sha256', apiKey).update(`${SIGNATURE_CONTEXT}:${resourceId}:${expires}`).digest('base64url');
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
