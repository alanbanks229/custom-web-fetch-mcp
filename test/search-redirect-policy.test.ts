import test from 'node:test';
import assert from 'node:assert/strict';

import { createSelector, defaultCandidatePolicy, queryTerms, rankCandidates } from '../src/search/candidates.js';
import { createDeadline, KeyedSemaphore } from '../src/search/limits.js';
import { retrievePages } from '../src/search/retrieval.js';
import { startFixtureSite } from './search-helpers.js';

/**
 * M7-T1 finding (fixed): search retrieval checked the candidate URL policy (dotted host, default port,
 * no internal suffix, no credentials) only for the result URL; a redirect could lead to `printer.lan`
 * or `example.com:8080` as long as DNS answered with a public address. Every hop is now checked.
 */
test('retrieval: every redirect hop must pass the candidate URL policy, not just the result URL', async () => {
  const site = await startFixtureSite();
  try {
    const targets = ['http://printer.lan/', 'http://example.com:8080/admin', 'http://user:pw@public.fixture.example/', 'http://intranet.internal/'];
    const urls = targets.map((target, i) => site.set(`hop${i}.fixture.example`, '/r', { kind: 'redirect', location: target }));
    const fine = site.set('fine.fixture.example', '/ok', { kind: 'ok' });
    const fineRedirect = site.set('hop9.fixture.example', '/r', { kind: 'redirect', location: fine });
    const ranked = rankCandidates(
      [[...urls, fineRedirect].map((url, i) => ({ url, title: `t${i}`, snippet: 's', engines: ['bing'], positions: [i + 1], category: 'general' as const, queryIndex: 0 }))],
      { includeDomains: [], excludeDomains: [] }
    ).ranked;
    const deadline = createDeadline(10_000);
    const result = await retrievePages({
      selector: createSelector(ranked, { diversity: false, queryTerms: queryTerms('x') }),
      pages: 5,
      replacements: 0,
      pageTimeoutMs: 5_000,
      pageCap: 1024 * 1024,
      deadline,
      signal: deadline.signal,
      fetchPerHost: new KeyedSemaphore(2),
      document: site.documentService(),
      reserveMs: 0,
      urlPolicy: defaultCandidatePolicy
    }).finally(() => deadline.dispose());

    const failure = (i: number) => result.failures.find((f) => f.candidate.url === urls[i])?.failure;
    assert.equal(failure(0), 'unsafe_url', '.lan');
    assert.equal(failure(1), 'unsafe_url', 'non-default port');
    // Credentials in a redirect were already refused as INVALID_URL before any request (labelled `network`).
    assert.ok(['unsafe_url', 'network'].includes(failure(2) as string), 'credentials');
    assert.equal(failure(3), 'unsafe_url', '.internal');
    assert.deepEqual(result.pages.map((p) => p.document.finalUrl), [fine], 'a redirect to an acceptable host still works');
    assert.ok(site.hits.every((hit) => hit.host.endsWith('.fixture.example') && hit.host !== 'public.fixture.example'), 'no refused hop was requested');
  } finally {
    await site.close();
  }
});
