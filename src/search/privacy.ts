import net from 'node:net';

import { isPublicIp } from '../utils/validators.js';

/**
 * Outbound privacy guard (amendment 2026-12-16). Every string sent to a search engine or metered
 * provider passes through `checkOutboundQuery`: in query planning and again inside the metered
 * dispatcher and the SearXNG adapter.
 *
 * This is a narrow, pattern-based safety net for obvious mistakes (pasted credentials, internal URLs).
 * It is NOT data-loss prevention and cannot recognise proprietary prose or code. The search tool is
 * intended for public-information queries only.
 */

export type OutboundRefusal = 'secret_value' | 'credential_pattern' | 'internal_address';

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*-----/, // PEM blocks (private keys, certificates)
  /\btvly-[A-Za-z0-9_-]{10,}/, // Tavily
  /\bbsk_[A-Za-z0-9_]{10,}/, // Brave admin keys
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI / Anthropic style
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/, // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, // AWS access key ids
  /\bAIza[0-9A-Za-z_-]{30,}/, // Google API keys
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ // JWTs
];

const INTERNAL_SUFFIXES = ['.local', '.internal', '.lan', '.home.arpa', '.corp', '.intranet', '.localhost', '.localdomain'];
const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
/** Bare dotted hostnames (`jenkins.internal`, `site:wiki.corp`). */
const HOSTNAME_PATTERN = /(?<![\w-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62})(?![\w-])/gi;

/**
 * @param secrets configured secret values (API keys) that must never leave in a query.
 */
export function checkOutboundQuery(
  text: string,
  secrets: readonly string[] = []
): { ok: true } | { ok: false; reason: OutboundRefusal } {
  for (const secret of secrets) {
    if (secret.length >= 8 && text.includes(secret)) {
      return { ok: false, reason: 'secret_value' };
    }
  }

  if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))) {
    return { ok: false, reason: 'credential_pattern' };
  }

  for (const match of text.matchAll(URL_PATTERN)) {
    if (isInternalUrl(match[0])) {
      return { ok: false, reason: 'internal_address' };
    }
  }

  // Bare hostnames under internal suffixes (M7-T1 review: `jenkins.internal`, `site:wiki.corp`).
  // Bare IP literals stay allowed by design (M2-T1: "what is 192.168.1.1 router default page" is a
  // public question); internal addresses in URL form are refused above.
  for (const match of text.matchAll(HOSTNAME_PATTERN)) {
    if (isInternalHostname(match[1])) {
      return { ok: false, reason: 'internal_address' };
    }
  }

  return { ok: true };
}

/** A hostname under an internal-only suffix (`.internal`, `.lan`, `.corp`, …). Bare `localhost` is not. */
export function isInternalHostname(value: string): boolean {
  const host = value.toLowerCase().replace(/\.$/, '');
  return INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isInternalUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) {
    return false;
  }

  if (net.isIP(host)) {
    return !isPublicIp(host, { interfaces: {} });
  }

  if (host === 'localhost' || !host.includes('.')) {
    return true;
  }

  return INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export const OUTBOUND_REFUSAL_MESSAGE =
  'The query looks like it contains a credential or an internal address, so it was not sent to any search provider. ' +
  'Search is for public information only.';
