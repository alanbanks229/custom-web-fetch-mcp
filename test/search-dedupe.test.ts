import test from 'node:test';
import assert from 'node:assert/strict';

import type { DocumentRequest, DocumentService, RetrievedDocument } from '../src/services/document.js';
import { createSelector, queryTerms, rankCandidates, type RankedCandidate } from '../src/search/candidates.js';
import { canonicalKey, jaccard, shingles } from '../src/search/dedupe.js';
import { createDeadline, KeyedSemaphore } from '../src/search/limits.js';
import { retrievePages } from '../src/search/retrieval.js';
import type { SearchCandidate } from '../src/search/types.js';

/** Document-level dedupe (M6-T3): canonical links and 5-word shingles, through retrievePages. */

const words = (seed: string, n: number) => Array.from({ length: n }, (_, i) => `${seed}${i}`).join(' ');

interface FakePage {
  readonly markdown: string;
  readonly canonical?: string;
  readonly delayMs?: number;
}

function service(pages: Record<string, FakePage>) {
  const requested: string[] = [];
  const fn: DocumentService = async (request: DocumentRequest) => {
    requested.push(request.url);
    const page = pages[request.url];
    if (!page) throw new Error(`unexpected fetch ${request.url}`);
    if (page.delayMs) await new Promise((resolve) => setTimeout(resolve, page.delayMs));
    return {
      requestedUrl: request.url,
      finalUrl: request.url,
      title: request.url,
      markdown: page.markdown,
      contentType: 'text/html',
      contentKind: 'html',
      statusCode: 200,
      fetchedAt: '2026-12-16T12:00:00.000Z',
      contentBytes: page.markdown.length,
      truncated: false,
      quality: { chars: page.markdown.length, thin: false },
      timings: { fetchMs: 1, convertMs: 1 },
      ...(page.canonical ? { metadata: { canonicalUrl: page.canonical } } : {})
    } as RetrievedDocument;
  };
  return { fn, requested };
}

function ranked(urls: readonly string[]): RankedCandidate[] {
  const candidates: SearchCandidate[] = urls.map((url, i) => ({
    url,
    title: `Probe page ${i}`,
    snippet: 'readiness probe',
    engines: ['duckduckgo'],
    positions: [i + 1],
    category: 'general',
    queryIndex: 0
  }));
  return rankCandidates([candidates], { includeDomains: [], excludeDomains: [] }).ranked;
}

function retrieve(urls: readonly string[], document: DocumentService, extra: { pages?: number; dedupeDocuments?: boolean } = {}) {
  const list = ranked(urls);
  const deadline = createDeadline(10_000);
  return retrievePages({
    selector: createSelector(list, { diversity: false, queryTerms: queryTerms('readiness probe') }),
    pages: extra.pages ?? urls.length,
    replacements: 3,
    pageTimeoutMs: 5_000,
    pageCap: 3 * 1024 * 1024,
    deadline,
    signal: deadline.signal,
    fetchPerHost: new KeyedSemaphore(2),
    document,
    reserveMs: 0,
    ...(extra.dedupeDocuments === false ? { dedupeDocuments: false } : {})
  }).finally(() => deadline.dispose());
}

const A = 'https://a.example.com/copy';
const B = 'https://b.example.com/original';
const C = 'https://c.example.com/other';
const D = 'https://d.example.com/more';

test('dedupe: shingles and Jaccard', () => {
  const text = words('w', 200);
  assert.equal(jaccard(shingles(text), shingles(text)), 1);
  assert.equal(jaccard(shingles(text), shingles(words('x', 200))), 0);
  assert.equal(jaccard(shingles('too few words'), shingles('too few words')), 0, 'no shingles → never a duplicate');
  assert.ok(jaccard(shingles(text), shingles(text.replace('w100', 'changed'))) >= 0.6, 'one changed word is still a near-duplicate');
  assert.ok(shingles(`${text} ${words('tail', 10_000)}`).size <= 20_000, 'only the first 20,000 characters are read');
});

test('dedupe: canonicalKey reads http(s) canonical links relative to the final URL', () => {
  const base = { finalUrl: 'https://a.example.com/x/y' } as RetrievedDocument;
  assert.equal(canonicalKey({ ...base, metadata: { canonicalUrl: '/z?utm_source=feed' } } as RetrievedDocument), canonicalKey({ ...base, metadata: { canonicalUrl: 'https://a.example.com/z' } } as RetrievedDocument));
  assert.equal(canonicalKey({ ...base, metadata: { canonicalUrl: 'javascript:alert(1)' } } as RetrievedDocument), undefined);
  assert.equal(canonicalKey(base), undefined);
});

for (const order of ['copy read first', 'original read first'] as const) {
  test(`dedupe: a page naming another read page as canonical is dropped (${order})`, async () => {
    const pages = service({
      [A]: { markdown: words('a', 100), canonical: B, delayMs: order === 'copy read first' ? 0 : 40 },
      [B]: { markdown: words('b', 100), delayMs: order === 'copy read first' ? 40 : 0 },
      [C]: { markdown: words('c', 100) }
    });
    const result = await retrieve([A, B, C], pages.fn);
    assert.deepEqual(result.pages.map((p) => p.candidate.url).sort(), [B, C]);
    assert.equal(result.duplicates.length, 1);
    assert.equal(result.duplicates[0].candidate.url, A);
    assert.equal(result.duplicates[0].of.url, B);
  });
}

test('dedupe: a canonical target that was not read is ignored and never fetched', async () => {
  const elsewhere = 'https://victim.example.org/claimed';
  const pages = service({ [A]: { markdown: words('a', 100), canonical: elsewhere }, [C]: { markdown: words('c', 100) } });
  const result = await retrieve([A, C], pages.fn);
  assert.equal(result.pages.length, 2);
  assert.equal(result.duplicates.length, 0);
  assert.ok(!pages.requested.includes(elsewhere));
});

for (const order of ['better-ranked first', 'worse-ranked first'] as const) {
  test(`dedupe: near-duplicates keep the better-ranked page (${order})`, async () => {
    const text = words('shared', 300);
    const pages = service({
      [A]: { markdown: text, delayMs: order === 'better-ranked first' ? 0 : 40 },
      [B]: { markdown: text.replace('shared7', 'edited'), delayMs: order === 'better-ranked first' ? 40 : 0 },
      [C]: { markdown: words('c', 300) }
    });
    const result = await retrieve([A, B, C], pages.fn);
    assert.deepEqual(result.pages.map((p) => p.candidate.url).sort(), [A, C]);
    assert.equal(result.duplicates[0].candidate.url, B);
    assert.equal(result.duplicates[0].of.url, A);
  });
}

test('dedupe: a dropped duplicate frees its slot for a replacement read; dedupe can be switched off', async () => {
  const text = words('shared', 300);
  const pages = service({ [A]: { markdown: text }, [B]: { markdown: text, delayMs: 10 }, [C]: { markdown: words('c', 300), delayMs: 30 }, [D]: { markdown: words('d', 300), delayMs: 30 } });
  const result = await retrieve([A, B, C, D], pages.fn, { pages: 2 });
  assert.equal(result.pages.length, 2);
  assert.equal(result.duplicates.length, 1);
  assert.ok(result.attempted >= 3, 'a replacement was read');

  const off = service({ [A]: { markdown: text }, [B]: { markdown: text } });
  const kept = await retrieve([A, B], off.fn, { dedupeDocuments: false });
  assert.equal(kept.pages.length, 2);
  assert.equal(kept.duplicates.length, 0);
});
