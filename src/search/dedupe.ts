import type { RetrievedDocument } from '../services/document.js';
import { dedupeKey, normaliseUrl } from './candidates.js';

/**
 * Document-level dedupe (M6-T3; 05 — Document dedupe). Pure functions.
 *
 * - Canonical link: page A naming read page B as canonical is dropped in favour of B. A canonical
 *   target that was not read is ignored and never fetched, so a page cannot suppress another by
 *   claiming its URL unless that page was actually read.
 * - Near-duplicates: 5-word shingles over the first 20,000 characters of normalised text, hashed to
 *   32-bit integers; Jaccard ≥ 0.6 keeps only the better-ranked document.
 * - A dropped duplicate never counts as corroboration (`corroboratedBy` is passage-level only).
 */

export const SHINGLE_WORDS = 5;
export const SHINGLE_TEXT_CHARS = 20_000;
export const NEAR_DUPLICATE_JACCARD = 0.6;

/** Hashed 5-word shingles of the first 20,000 characters (lower-case, whitespace collapsed). */
export function shingles(markdown: string): Set<number> {
  const words = markdown.slice(0, SHINGLE_TEXT_CHARS).toLowerCase().split(/\s+/).filter(Boolean);
  const out = new Set<number>();
  for (let i = 0; i + SHINGLE_WORDS <= words.length; i += 1) {
    out.add(fnv1a(words.slice(i, i + SHINGLE_WORDS).join(' ')));
  }
  return out;
}

export function jaccard(a: ReadonlySet<number>, b: ReadonlySet<number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const value of small) if (large.has(value)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** The dedupe key of the page's canonical link, when it states a valid http(s) one. */
export function canonicalKey(document: RetrievedDocument): string | undefined {
  const value = document.metadata?.canonicalUrl;
  if (!value) return undefined;
  try {
    const url = new URL(value, document.finalUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return dedupeKey(normaliseUrl(url));
  } catch {
    return undefined;
  }
}

/** 32-bit FNV-1a. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
