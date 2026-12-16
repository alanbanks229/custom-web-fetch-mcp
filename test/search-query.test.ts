import test from 'node:test';
import assert from 'node:assert/strict';

import { checkOutboundQuery } from '../src/search/privacy.js';
import { normaliseDomains, normaliseQuery, planQueries, providerCacheKey, withSiteFilter } from '../src/search/query.js';

test('normaliseQuery: whitespace and control characters', () => {
  assert.equal(normaliseQuery('  node\tfs\n\nreadFile\u0000now  '), 'node fs readFile now');
  assert.equal(normaliseQuery('ｆｕｌｌ width'), 'full width');
  assert.equal(normaliseQuery('   '), '');
});

test('normaliseQuery: neutralises SearXNG command syntax wherever it appears', () => {
  assert.equal(normaliseQuery('!!g cats'), 'g cats');
  assert.equal(normaliseQuery('!important css'), 'important css');
  assert.equal(normaliseQuery(':de wetter'), 'de wetter');
  assert.equal(normaliseQuery('price <850 gpu'), 'price 850 gpu');
  assert.equal(normaliseQuery('cats !!ddg dogs'), 'cats ddg dogs');
  assert.equal(normaliseQuery('site:example.com "exact phrase" -term'), 'site:example.com "exact phrase" -term');
  assert.equal(normaliseQuery('!!'), '');
  assert.equal(normaliseQuery('!! ! !!!'), '');
  assert.equal(normaliseQuery('a:b c'), 'a:b c', 'colon inside a token is untouched');
});

test('normaliseDomains: lower-case, strip www., dedupe', () => {
  assert.deepEqual(normaliseDomains(['WWW.Example.com', 'example.com', 'docs.example.com']), ['example.com', 'docs.example.com']);
  assert.deepEqual(normaliseDomains(undefined), []);
});

test('planQueries: alternates are normalised, deduped and limited', () => {
  assert.deepEqual(planQueries({ query: 'node readFile' }, 2), { queries: ['node readFile'], ignoredAlternates: 0 });
  assert.deepEqual(
    planQueries({ query: 'node readFile', alternateQueries: ['NODE readfile', 'fs.readFile', 'fs.readFile ', 'read file node', 'x'] }, 2),
    { queries: ['node readFile', 'fs.readFile', 'read file node'], ignoredAlternates: 1 }
  );
  assert.deepEqual(planQueries({ query: 'a', alternateQueries: ['!!', 'b'] }, 2), { queries: ['a', 'b'], ignoredAlternates: 0 });
});

test('withSiteFilter: only for general, one or several domains', () => {
  assert.equal(withSiteFilter('q', ['a.com'], 'general'), 'q site:a.com');
  assert.equal(withSiteFilter('q', ['a.com', 'b.org'], 'general'), 'q (site:a.com OR site:b.org)');
  assert.equal(withSiteFilter('q', ['a.com'], 'it'), 'q');
  assert.equal(withSiteFilter('q', [], 'general'), 'q');
});

test('providerCacheKey: equal for case and spacing variants, different for another category', () => {
  const a = providerCacheKey({ query: 'Node  ReadFile', category: 'general' });
  const b = providerCacheKey({ query: 'node readfile', category: 'general' });
  const c = providerCacheKey({ query: 'node readfile', category: 'it' });
  const d = providerCacheKey({ query: 'node readfile', category: 'general', freshness: 'day' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('privacy guard: refuses configured secrets, credential shapes and internal URLs', () => {
  const secret = 'synthetic-secret-123456';
  assert.deepEqual(checkOutboundQuery(`why does ${secret} fail`, [secret]), { ok: false, reason: 'secret_value' });

  for (const text of [
    'error with tvly-abcdefghijklmnop',
    'key bsk_admin_live_abcdefghij',
    'sk-ant-api03-abcdefghijklmnopqrstuv',
    'ghp_abcdefghijklmnopqrstuvwxyz0123',
    'AKIAIOSFODNN7EXAMPLE leaked',
    'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N',
    '-----BEGIN OPENSSH PRIVATE KEY----- b3BlbnNzaC1rZXk'
  ]) {
    assert.deepEqual(checkOutboundQuery(text), { ok: false, reason: 'credential_pattern' }, text);
  }

  for (const text of [
    'http://10.0.0.5:8080/admin error',
    'https://192.168.1.20/login',
    'http://localhost:3000/api',
    'http://[::1]:8080/',
    'https://jira.corp/browse/ABC-1',
    'https://grafana.internal/d/x',
    'http://intranet/wiki'
  ]) {
    assert.deepEqual(checkOutboundQuery(text), { ok: false, reason: 'internal_address' }, text);
  }

  for (const text of [
    'localhost refused to connect',
    'node fs readFile',
    'what is 192.168.1.1 router default page',
    'https://nodejs.org/api/fs.html readFile',
    'sk learn tutorial',
    'uuid 123e4567-e89b-12d3-a456-426614174000'
  ]) {
    assert.deepEqual(checkOutboundQuery(text), { ok: true }, text);
  }
});
