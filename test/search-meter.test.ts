import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildRequest, classifyError, MeteredProviderError, validateSpec, type MeteredSpec } from '../src/search/meter.js';
import { accountLimit, loadPricing, maxCost } from '../src/search/pricing.js';
import { recordingLogger } from './search-helpers.js';
import { ctx, json, meterHarness, pricingWith, SYNTHETIC_KEYS } from './search-meter-helpers.js';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'search');

const BRAVE: MeteredSpec = { provider: 'brave', query: 'node fs readFile', count: 20, offset: 0 };
const EXA: MeteredSpec = { provider: 'exa', query: 'node fs readFile', type: 'lite', numResults: 10, highlightsMaxCharacters: 2000 };
const TAVILY: MeteredSpec = {
  provider: 'tavily',
  query: 'node fs readFile',
  searchDepth: 'basic',
  autoParameters: false,
  maxResults: 10,
  topic: 'general'
};

test('pricing: the tracked file is valid; costs are derived from validated parameters only', () => {
  const loaded = loadPricing();
  assert.ok(loaded.ok);
  const pricing = loaded.pricing;
  assert.equal(pricing.verifiedOn, '2026-12-19');
  assert.equal(maxCost(pricing, { provider: 'brave', count: 20 }), 5_000);
  // Exa highlight billing is verified (owner dashboard, 2026-12-19) only for lite, ≤ 10 results, highlights ≤ 2,000 characters.
  assert.equal(pricing.providers.exa.highlightsBilling, 'verified');
  assert.deepEqual(pricing.providers.exa.highlightsVerifiedFor, { type: 'lite', maxNumResults: 10, maxHighlightCharacters: 2000 });
  assert.equal(maxCost(pricing, { provider: 'exa', numResults: 10, highlights: true, highlightsMaxCharacters: 2000 }), 4_000, 'verified shape');
  assert.equal(maxCost(pricing, { provider: 'exa', numResults: 3, highlights: true, highlightsMaxCharacters: 500 }), 4_000, 'inside the verified shape');
  assert.equal(
    maxCost(pricing, { provider: 'exa', numResults: 10, highlights: true, highlightsMaxCharacters: 2001 }),
    14_000,
    'longer highlights than verified: worst case'
  );
  const narrower = pricingWith((raw) => (raw.providers.exa.highlightsVerifiedFor.maxNumResults = 5));
  assert.ok(narrower.ok);
  assert.equal(maxCost(narrower.pricing, { provider: 'exa', numResults: 10, highlights: true, highlightsMaxCharacters: 2000 }), 14_000, 'more results than verified: worst case');
  assert.equal(maxCost(narrower.pricing, { provider: 'exa', numResults: 5, highlights: true, highlightsMaxCharacters: 2000 }), 4_000);
  assert.equal(maxCost(pricing, { provider: 'tavily', maxResults: 10 }), 1);
  assert.equal(accountLimit(pricing, 'brave'), 4_500_000);
  assert.equal(accountLimit(pricing, 'exa'), 9_000_000);
  assert.equal(accountLimit(pricing, 'tavily'), 900);

  const unverified = pricingWith((raw) => {
    raw.providers.exa.highlightsBilling = 'unverified';
  });
  assert.ok(unverified.ok);
  assert.equal(maxCost(unverified.pricing, { provider: 'exa', numResults: 10, highlights: true, highlightsMaxCharacters: 2000 }), 14_000, 'unverified: worst case');

  assert.equal(pricingWith((raw) => (raw.providers.brave.freeAllowance = 6_000_000)).ok, false, 'ceiling drift is invalid');
  assert.equal(pricingWith((raw) => (raw.providers.tavily.unit = 'usd_micros')).ok, false);
  assert.equal(pricingWith((raw) => delete raw.providers.exa.highlightsBilling).ok, false);
  assert.equal(pricingWith((raw) => delete raw.providers.exa.worstCaseHighlightPagePrice).ok, false, 'the worst case is always needed');
  assert.equal(pricingWith((raw) => delete raw.providers.exa.highlightsVerifiedFor).ok, false, 'verified needs its shape');
  assert.equal(pricingWith((raw) => delete raw.providers.exa.highlightsVerification).ok, false, 'verified needs its basis');
  assert.equal(pricingWith((raw) => (raw.providers.exa.highlightsVerifiedFor.type = 'auto')).ok, false, 'only lite can be verified');
  assert.equal(pricingWith((raw) => (raw.providers.exa.highlightsVerifiedFor.maxNumResults = 11)).ok, false);
});

test('meter: specs outside the approved one-unit shapes are rejected', () => {
  const bad: MeteredSpec[] = [
    { ...EXA, type: 'auto' },
    { ...EXA, type: undefined as unknown as string },
    { ...EXA, type: 'deep' },
    { ...EXA, numResults: 11 },
    { ...TAVILY, searchDepth: 'advanced' },
    { ...TAVILY, searchDepth: undefined as unknown as string },
    { ...TAVILY, autoParameters: true },
    { ...TAVILY, maxResults: 11 },
    { ...BRAVE, offset: 1 },
    { ...BRAVE, count: 21 },
    { ...BRAVE, query: '' }
  ];
  for (const spec of bad) {
    assert.throws(() => validateSpec(spec), (error) => error instanceof MeteredProviderError && error.kind === 'invalid_spec', JSON.stringify(spec));
  }
  for (const spec of [BRAVE, EXA, TAVILY]) validateSpec(spec);
});

test('meter: exact request shapes; nothing billable is ever added', () => {
  const brave = buildRequest({ ...BRAVE, freshness: 'pw', searchLang: 'en' }, 'https://api.search.brave.com', 'k');
  assert.equal(brave.url.pathname, '/res/v1/web/search');
  assert.deepEqual(Object.fromEntries(brave.url.searchParams), {
    q: 'node fs readFile',
    count: '20',
    offset: '0',
    text_decorations: 'false',
    freshness: 'pw',
    search_lang: 'en'
  });
  assert.equal((brave.init.headers as Record<string, string>)['X-Subscription-Token'], 'k');

  const exa = buildRequest({ ...EXA, includeDomains: ['go.dev'], startPublishedDate: '2026-12-01T00:00:00.000Z', category: 'news' }, 'https://api.exa.ai', 'k');
  assert.deepEqual(JSON.parse(exa.init.body as string), {
    query: 'node fs readFile',
    type: 'lite',
    numResults: 10,
    contents: { highlights: { maxCharacters: 2000 } },
    includeDomains: ['go.dev'],
    startPublishedDate: '2026-12-01T00:00:00.000Z',
    category: 'news'
  });
  assert.equal((exa.init.headers as Record<string, string>)['x-api-key'], 'k');

  const tavily = buildRequest({ ...TAVILY, timeRange: 'week', excludeDomains: ['example.com'] }, 'https://api.tavily.com', 'k');
  assert.deepEqual(JSON.parse(tavily.init.body as string), {
    query: 'node fs readFile',
    search_depth: 'basic',
    auto_parameters: false,
    max_results: 10,
    topic: 'general',
    include_answer: false,
    include_raw_content: false,
    include_images: false,
    include_usage: true,
    time_range: 'week',
    exclude_domains: ['example.com']
  });
  assert.equal((tavily.init.headers as Record<string, string>).Authorization, 'Bearer k');
});

test('meter: usable() is network-free and reports the first blocking reason', async () => {
  const h = await meterHarness({ attest: false, tavilyPaygoConfirmed: false });
  try {
    assert.deepEqual(h.meter.usable('brave'), { usable: false, reason: 'unverified' });
    h.ledger.attest('brave', { safeguards: true, terms: true, usageFloor: 0 });
    h.ledger.attest('tavily', { safeguards: true, terms: true, usageFloor: 0 });
    assert.deepEqual(h.meter.usable('brave'), { usable: true });
    assert.deepEqual(h.meter.usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' });
    h.ledger.recordReport('tavily', { periodStart: 0, periodEnd: 1, used: 0, effectiveAt: h.clock.now(), paygoConfirmedOff: true, planLimit: 1000, source: 't' });
    assert.deepEqual(h.meter.usable('tavily'), { usable: true });
    h.clock.advance(24 * 60 * 60 * 1000 + 1);
    assert.deepEqual(h.meter.usable('tavily'), { usable: false, reason: 'paygo_unconfirmed' }, 'stale confirmation does not count');
    h.meter.summary('brave');
    h.meter.summary('tavily');
    assert.equal(h.fetchCalls(), 0, 'usable() and summary() never touch the network');
  } finally {
    await h.cleanup();
  }

  const disabled = await meterHarness({ keys: { brave: SYNTHETIC_KEYS.brave } });
  try {
    assert.deepEqual(disabled.meter.usable('exa'), { usable: false, reason: 'disabled' });
    assert.deepEqual(disabled.meter.enabledProviders(), ['brave']);
  } finally {
    await disabled.cleanup();
  }

  const badPricing = await meterHarness({ overrides: { pricing: { ok: false, reason: 'pricing_invalid', detail: 'x' } } });
  try {
    assert.deepEqual(badPricing.meter.usable('brave'), { usable: false, reason: 'pricing_invalid' });
  } finally {
    await badPricing.cleanup();
  }
});

test('meter: Brave success settles one request; a parsed error body is released', async () => {
  const h = await meterHarness();
  try {
    h.api.respond((_req, res) => json(res, 200, { web: { results: [] } }));
    const ok = await h.meter.dispatch(BRAVE, ctx());
    assert.equal(ok.charged, 0.005);
    assert.equal(ok.unit, 'usd');
    assert.equal(h.ledger.usage('brave').windowUsed, 5_000);
    assert.equal(h.api.requests[0].headers['x-subscription-token'], SYNTHETIC_KEYS.brave);

    h.api.respond((_req, res) => json(res, 422, { type: 'ErrorResponse', error: { code: 'VALIDATION', status: 422 } }));
    await assert.rejects(h.meter.dispatch(BRAVE, ctx()), (e) => e instanceof MeteredProviderError && e.kind === 'bad_request' && e.dispatched);
    assert.equal(h.ledger.usage('brave').windowUsed, 5_000, 'released');
    assert.equal(h.api.requests.length, 2, 'no retry');
  } finally {
    await h.cleanup();
  }
});

test('meter: Exa is charged the full reservation while highlight billing is unverified; costDollars kept separately', async () => {
  const h = await meterHarness({ overrides: { pricing: pricingWith((raw) => (raw.providers.exa.highlightsBilling = 'unverified')) } });
  try {
    h.api.respond((_req, res) => json(res, 200, { requestId: 'req_abc123', results: [], costDollars: { total: 0.004 } }));
    const ok = await h.meter.dispatch(EXA, ctx());
    assert.equal(ok.charged, 0.014);
    assert.equal(ok.requestId, 'req_abc123');
    assert.equal(h.ledger.usage('exa').windowUsed, 14_000);

    h.api.respond((_req, res) => json(res, 200, { requestId: 'req_missing', results: [] }));
    await h.meter.dispatch(EXA, ctx());
    assert.equal(h.ledger.usage('exa').windowUsed, 28_000, 'missing costDollars keeps the reservation');

    h.api.respond((_req, res) => json(res, 200, { requestId: 'req_dear', results: [], costDollars: { total: 0.02 } }));
    const dear = await h.meter.dispatch(EXA, ctx());
    assert.equal(dear.charged, 0.02);
    assert.deepEqual(h.meter.usable('exa'), { usable: false, reason: 'unexpected_cost' });
    await assert.rejects(h.meter.dispatch(EXA, ctx()), (e) => e instanceof MeteredProviderError && e.kind === 'not_usable');
    assert.equal(h.api.requests.length, 3, 'a blocked provider is never dispatched');
  } finally {
    await h.cleanup();
  }

});

test('meter: with verified highlight billing (tracked pricing), Exa reserves $0.004 for the verified shape and never charges less', async () => {
  const h = await meterHarness();
  try {
    h.api.respond((_req, res) => json(res, 200, { results: [], costDollars: { total: 0.004 } }));
    const ok = await h.meter.dispatch(EXA, ctx());
    assert.equal(ok.charged, 0.004);
    assert.equal(h.ledger.usage('exa').windowUsed, 4_000);

    h.api.respond((_req, res) => json(res, 200, { results: [], costDollars: { total: 0.001 } }));
    await h.meter.dispatch(EXA, ctx());
    assert.equal(h.ledger.usage('exa').windowUsed, 8_000, 'a lower costDollars never lowers the charge');

    h.api.respond((_req, res) => json(res, 200, { results: [] }));
    await h.meter.dispatch(EXA, ctx());
    assert.equal(h.ledger.usage('exa').windowUsed, 12_000, 'missing costDollars keeps the reservation');

    h.api.respond((_req, res) => json(res, 200, { results: [], costDollars: { total: 0.004 } }));
    await h.meter.dispatch({ ...EXA, highlightsMaxCharacters: 3000 } as MeteredSpec, ctx());
    assert.equal(h.ledger.usage('exa').windowUsed, 26_000, 'outside the verified shape: worst case reserved and charged');

    h.api.respond((_req, res) => json(res, 200, { results: [], costDollars: { total: 0.005 } }));
    const dear = await h.meter.dispatch(EXA, ctx());
    assert.equal(dear.charged, 0.005, 'the higher reported cost is recorded');
    assert.deepEqual(h.meter.usable('exa'), { usable: false, reason: 'unexpected_cost' }, 'anything above $0.004 blocks Exa');
    const requests = h.api.requests.length;
    await assert.rejects(h.meter.dispatch(EXA, ctx()), (e) => e instanceof MeteredProviderError && e.kind === 'not_usable');
    assert.equal(h.api.requests.length, requests, 'a blocked provider is never dispatched');
  } finally {
    await h.cleanup();
  }
});

test('meter: Tavily settles reported credits; 2 credits blocks; missing credits keeps 1', async () => {
  const h = await meterHarness();
  try {
    h.api.respond((_req, res) => json(res, 200, { results: [], usage: { credits: 1 }, request_id: 'tv-1' }));
    await h.meter.dispatch(TAVILY, ctx());
    h.api.respond((_req, res) => json(res, 200, { results: [] }));
    await h.meter.dispatch(TAVILY, ctx());
    assert.equal(h.ledger.usage('tavily').windowUsed, 2);
    assert.equal(h.api.requests[0].headers.authorization, `Bearer ${SYNTHETIC_KEYS.tavily}`);
    h.api.respond((_req, res) => json(res, 200, { results: [], usage: { credits: 2 } }));
    await h.meter.dispatch(TAVILY, ctx());
    assert.deepEqual(h.meter.usable('tavily'), { usable: false, reason: 'unexpected_cost' });
  } finally {
    await h.cleanup();
  }
});

test('meter: privacy guard refuses before any reservation or request', async () => {
  const h = await meterHarness();
  try {
    for (const query of [`about ${SYNTHETIC_KEYS.exa}`, 'http://192.168.0.10/admin', 'tvly-abcdefghijklmnop']) {
      await assert.rejects(h.meter.dispatch({ ...EXA, query }, ctx()), (e) => e instanceof MeteredProviderError && e.kind === 'privacy_refused');
    }
    assert.equal(h.fetchCalls(), 0);
    assert.equal(h.ledger.usage('exa').windowUsed, 0);
  } finally {
    await h.cleanup();
  }
});

test('meter: timeouts and cancellations stay uncertain at full cost; no retry', async () => {
  const h = await meterHarness();
  try {
    h.api.respond(() => undefined); // never answers
    await assert.rejects(
      h.meter.dispatch(TAVILY, ctx({ deadline: Date.now() + 200 })),
      (e) => e instanceof MeteredProviderError && e.kind === 'timeout' && e.dispatched
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('client went away')), 50);
    await assert.rejects(h.meter.dispatch(TAVILY, ctx({ signal: controller.signal })), /client went away/);
    const usage = h.ledger.usage('tavily');
    assert.equal(usage.uncertainCount, 2);
    assert.equal(usage.windowUsed, 2);
    assert.equal(h.api.requests.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('meter: a failed reservation write means no request; a failed settlement keeps the row reserved and disables metering', async () => {
  const h = await meterHarness();
  try {
    const realReserve = h.ledger.reserve.bind(h.ledger);
    (h.ledger as { reserve: unknown }).reserve = () => {
      throw new Error('disk full');
    };
    await assert.rejects(h.meter.dispatch(BRAVE, ctx()), (e) => e instanceof MeteredProviderError && e.kind === 'ledger');
    assert.equal(h.fetchCalls(), 0);
    (h.ledger as { reserve: unknown }).reserve = realReserve;

    const realSettle = h.ledger.settle.bind(h.ledger);
    let reservedId = '';
    (h.ledger as { settle: unknown }).settle = (id: string, s: Parameters<typeof realSettle>[1]) => {
      reservedId = id;
      return realSettle('no-such-row', s); // a real failed write inside the ledger
    };
    h.api.respond((_req, res) => json(res, 200, { web: { results: [] } }));
    await h.meter.dispatch(BRAVE, ctx());
    assert.equal(h.ledger.row(reservedId)?.state, 'reserved', 'the row stays reserved at the full amount');
    assert.equal(h.ledger.health().state, 'ledger_unhealthy');
    assert.deepEqual(h.meter.usable('brave'), { usable: false, reason: 'ledger_unhealthy' });
  } finally {
    await h.cleanup();
  }
});

test('meter: error classification per provider', () => {
  const brave = (status: number, code?: string) => classifyError('brave', status, code ? { error: { code } } : undefined);
  assert.deepEqual(brave(402, 'CREDIT_EXHAUSTED'), { action: 'release', outcome: 'http_402', error: 'quota_exhausted', block: 'quota_exhausted' });
  assert.equal(brave(402, 'USAGE_LIMIT_EXCEEDED').block, 'quota_exhausted');
  assert.equal(brave(429, 'QUOTA_LIMITED').block, 'quota_exhausted');
  assert.deepEqual(brave(429, 'RATE_LIMITED'), { action: 'release', outcome: 'http_429', error: 'rate_limited', cooldownMs: 2000 });
  assert.equal(brave(422, 'SUBSCRIPTION_TOKEN_INVALID').block, 'auth');
  assert.equal(brave(403, 'SUBSCRIPTION_TOKEN_INACTIVE').block, 'auth');
  assert.equal(brave(500).action, 'uncertain', 'an unparsed body is not proof of no charge');

  const exa = (status: number, tag?: string, retry?: number) => classifyError('exa', status, tag ? { tag } : undefined, retry);
  assert.equal(exa(402, 'NO_MORE_CREDITS').block, 'quota_exhausted');
  assert.equal(exa(402, 'API_KEY_BUDGET_EXCEEDED').block, 'quota_exhausted');
  assert.deepEqual(exa(402, 'X402_PAYMENT_REQUIRED'), { action: 'uncertain', outcome: 'x402', error: 'auth', block: 'auth' });
  assert.equal(exa(401, 'INVALID_API_KEY').block, 'auth');
  assert.equal(exa(403, 'TEAM_BLOCKED').block, 'auth');
  assert.equal(exa(429, 'RATE_LIMIT_EXCEEDED', 3000).cooldownMs, 3000);
  assert.equal(exa(503, 'SERVICE_OVERLOADED').action, 'release');
  assert.equal(exa(500).action, 'uncertain');

  const tavily = (status: number) => classifyError('tavily', status, { detail: { error: 'x' } });
  assert.equal(tavily(432).block, 'quota_exhausted');
  assert.deepEqual(tavily(433), { action: 'uncertain', outcome: 'http_433', error: 'paygo_enabled', block: 'paygo_enabled' });
  assert.equal(tavily(401).block, 'auth');
  assert.equal(tavily(429).cooldownMs, 10_000);
  for (const status of [400, 422, 500]) assert.equal(tavily(status).action, 'uncertain');
});

test('meter: keys never appear in errors, ledger rows or logs', async () => {
  const { lines, logger } = recordingLogger();
  const h = await meterHarness({ overrides: { logger } });
  try {
    h.api.respond((_req, res) => json(res, 401, { tag: 'INVALID_API_KEY', error: 'bad key' }));
    const error = await h.meter.dispatch(EXA, ctx()).catch((e: unknown) => e);
    h.api.respond((_req, res) => json(res, 200, { results: [], costDollars: { total: 1 } }));
    await h.meter.dispatch(TAVILY, ctx()).catch(() => undefined);
    const everything = JSON.stringify([String(error), (error as Error).stack, lines, h.meter.summary('exa'), h.meter.summary('tavily')]);
    for (const key of Object.values(SYNTHETIC_KEYS)) assert.ok(!everything.includes(key), 'key leaked');
    const rows = readFileSync(h.dbPath).toString('latin1');
    for (const key of Object.values(SYNTHETIC_KEYS)) assert.ok(!rows.includes(key), 'key in ledger file');
  } finally {
    await h.cleanup();
  }
});

test('static check: metered adapters never call fetch themselves', () => {
  const adapters = readdirSync(SRC).filter((f) => /^(brave|exa|tavily)-provider\.ts$/.test(f));
  for (const file of adapters) {
    const source = readFileSync(path.join(SRC, file), 'utf8');
    assert.doesNotMatch(source, /\bfetch\s*\(/, `${file} must go through meter.dispatch`);
  }
  for (const file of readdirSync(SRC).filter((f) => f.endsWith('.ts') && f !== 'meter.ts')) {
    const source = readFileSync(path.join(SRC, file), 'utf8');
    assert.doesNotMatch(source, /api\.search\.brave\.com\/res|api\.exa\.ai|api\.tavily\.com\/search/, `${file} must not address metered search hosts`);
  }
  assert.ok(existsSync(path.join(SRC, 'meter.ts')));
});
