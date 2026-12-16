import test from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig } from '../src/config.js';
import { API_KEY_REQUIRED_REASON, loadSearchConfig, parseUsdToMicros, type EnabledSearchConfig } from '../src/search/config.js';

const LOOPBACK = { HOST: '127.0.0.1', WEB_SEARCH_ENABLED: 'true' };

function enabled(env: NodeJS.ProcessEnv): EnabledSearchConfig {
  const config = loadSearchConfig(env);
  assert.equal(config.enabled, true, `expected enabled, got ${JSON.stringify(config)}`);
  return config as EnabledSearchConfig;
}

function disabledReason(env: NodeJS.ProcessEnv): string | undefined {
  const config = loadSearchConfig(env);
  assert.equal(config.enabled, false);
  return config.enabled ? undefined : config.reason;
}

test('search config: off unless WEB_SEARCH_ENABLED is exactly true', () => {
  assert.deepEqual(loadSearchConfig({}), { enabled: false });
  assert.deepEqual(loadSearchConfig({ WEB_SEARCH_ENABLED: 'TRUE', HOST: '127.0.0.1' }), { enabled: false });
  assert.deepEqual(loadSearchConfig({ WEB_SEARCH_ENABLED: '1', HOST: '127.0.0.1' }), { enabled: false });
});

test('search config: defaults', () => {
  const config = enabled(LOOPBACK);
  assert.equal(config.baseUrl.toString(), 'http://127.0.0.1:3003/');
  assert.equal(config.maxTokenBudget, 12_000);
  assert.equal(config.deadlineMs, 20_000);
  assert.equal(config.reranker, 'lexical');
  assert.equal(config.rateLimitMax, 20);
  assert.equal(config.logQueries, false);
  assert.deepEqual(config.generalProviders, ['brave', 'exa', 'tavily', 'searxng']);
  assert.equal(config.meteredDailyFraction, 0.1);
  for (const name of ['brave', 'exa', 'tavily'] as const) {
    assert.equal(config.metered[name].enabled, false, `${name} must be off by default`);
    assert.equal(config.metered[name].disabledReason, undefined);
    assert.equal(config.metered[name].apiKey, undefined);
  }
  assert.equal(config.metered.brave.allowance, 4_500_000);
  assert.equal(config.metered.exa.allowance, 9_000_000);
  assert.equal(config.metered.tavily.allowance, 900);
});

test('search config: base URL rules', () => {
  for (const ok of ['http://127.0.0.1:3003', 'http://localhost:3003/', 'http://[::1]:3003', 'http://127.0.0.2:4000']) {
    assert.equal(loadSearchConfig({ ...LOOPBACK, SEARXNG_BASE_URL: ok }).enabled, true, ok);
  }

  for (const bad of [
    'http://192.168.1.5:3003',
    'http://user:pw@127.0.0.1:3003',
    'http://127.0.0.1:3003/search',
    'ftp://127.0.0.1',
    'http://example.com',
    'http://127.0.0.1:3003/?q=1',
    'not a url'
  ]) {
    const reason = disabledReason({ ...LOOPBACK, SEARXNG_BASE_URL: bad });
    assert.match(reason ?? '', /^SEARXNG_BASE_URL: /, bad);
  }
});

test('search config: each invalid core variable disables search and names the variable', () => {
  const cases: Array<[string, string]> = [
    ['WEB_SEARCH_MAX_TOKEN_BUDGET', '599'],
    ['WEB_SEARCH_MAX_TOKEN_BUDGET', '50001'],
    ['WEB_SEARCH_MAX_TOKEN_BUDGET', 'abc'],
    ['WEB_SEARCH_DEADLINE_MS', '2999'],
    ['WEB_SEARCH_DEADLINE_MS', '45001'],
    ['WEB_SEARCH_RERANKER', 'bm25'],
    ['WEB_SEARCH_RATE_LIMIT_MAX', '0'],
    ['WEB_SEARCH_RATE_LIMIT_MAX', '1001'],
    ['WEB_SEARCH_LOG_QUERIES', 'yes'],
    ['WEB_SEARCH_GENERAL_PROVIDERS', 'brave,google'],
    ['WEB_SEARCH_GENERAL_PROVIDERS', 'brave,brave'],
    ['WEB_SEARCH_METERED_DAILY_FRACTION', '0'],
    ['WEB_SEARCH_METERED_DAILY_FRACTION', '1.5'],
    ['WEB_SEARCH_METERED_DAILY_FRACTION', 'half']
  ];

  for (const [name, value] of cases) {
    const reason = disabledReason({ ...LOOPBACK, [name]: value });
    assert.ok(reason?.startsWith(`${name}: `), `${name}=${value} → ${reason}`);
  }
});

test('search config: API key rule for non-loopback hosts', () => {
  assert.equal(disabledReason({ WEB_SEARCH_ENABLED: 'true', HOST: '0.0.0.0' }), API_KEY_REQUIRED_REASON);
  assert.equal(disabledReason({ WEB_SEARCH_ENABLED: 'true' }), API_KEY_REQUIRED_REASON, 'HOST defaults to 0.0.0.0');
  assert.equal(loadSearchConfig({ WEB_SEARCH_ENABLED: 'true', HOST: '127.0.0.1' }).enabled, true);
  assert.equal(loadSearchConfig({ WEB_SEARCH_ENABLED: 'true', HOST: '0.0.0.0', API_KEY: 'k'.repeat(32) }).enabled, true);
});

test('loadConfig: an invalid search variable does not throw and disables search with a reason', () => {
  const config = loadConfig({ HOST: '127.0.0.1', WEB_SEARCH_ENABLED: 'true', SEARXNG_BASE_URL: 'http://example.com' });
  assert.equal(config.search?.enabled, false);
  assert.match((config.search as { reason?: string }).reason ?? '', /SEARXNG_BASE_URL/);
  assert.deepEqual(loadConfig({ HOST: '127.0.0.1' }).search, { enabled: false });
});

test('search config: metered providers need flag and key, and only that provider is affected by mistakes', () => {
  const config = enabled({
    ...LOOPBACK,
    WEB_SEARCH_BRAVE_ENABLED: 'true',
    BRAVE_SEARCH_API_KEY: 'synthetic-brave-key',
    WEB_SEARCH_EXA_ENABLED: 'true',
    EXA_API_KEY: 'has a space',
    WEB_SEARCH_TAVILY_ENABLED: 'true'
  });

  assert.equal(config.metered.brave.enabled, true);
  assert.equal(config.metered.brave.apiKey, 'synthetic-brave-key');
  assert.equal(config.metered.exa.enabled, false);
  assert.equal(config.metered.exa.disabledReason, 'EXA_API_KEY: must be printable ASCII without spaces');
  assert.equal(config.metered.exa.apiKey, undefined);
  assert.equal(config.metered.tavily.enabled, false);
  assert.equal(config.metered.tavily.disabledReason, 'TAVILY_API_KEY: is not set');
});

test('search config: a key without its flag enables nothing', () => {
  const config = enabled({ ...LOOPBACK, BRAVE_SEARCH_API_KEY: 'k1', EXA_API_KEY: 'k2', TAVILY_API_KEY: 'tvly-k3' });
  assert.equal(config.metered.brave.enabled, false);
  assert.equal(config.metered.exa.enabled, false);
  assert.equal(config.metered.tavily.enabled, false);
  assert.equal(config.metered.brave.apiKey, undefined);
});

test('search config: allowances may be lowered, never raised, and are parsed exactly', () => {
  const lowered = enabled({
    ...LOOPBACK,
    WEB_SEARCH_BRAVE_ENABLED: 'true',
    BRAVE_SEARCH_API_KEY: 'k',
    WEB_SEARCH_BRAVE_MONTHLY_USD: '1.10',
    WEB_SEARCH_EXA_ENABLED: 'true',
    EXA_API_KEY: 'k',
    WEB_SEARCH_EXA_MONTHLY_USD: '9.00',
    WEB_SEARCH_TAVILY_ENABLED: 'true',
    TAVILY_API_KEY: 'k',
    WEB_SEARCH_TAVILY_MONTHLY_CREDITS: '250'
  });
  assert.equal(lowered.metered.brave.allowance, 1_100_000);
  assert.equal(lowered.metered.exa.allowance, 9_000_000);
  assert.equal(lowered.metered.tavily.allowance, 250);

  const raised = enabled({
    ...LOOPBACK,
    WEB_SEARCH_BRAVE_ENABLED: 'true',
    BRAVE_SEARCH_API_KEY: 'k',
    WEB_SEARCH_BRAVE_MONTHLY_USD: '4.51',
    WEB_SEARCH_EXA_ENABLED: 'true',
    EXA_API_KEY: 'k',
    WEB_SEARCH_EXA_MONTHLY_USD: '10',
    WEB_SEARCH_TAVILY_ENABLED: 'true',
    TAVILY_API_KEY: 'k',
    WEB_SEARCH_TAVILY_MONTHLY_CREDITS: '901'
  });
  assert.equal(raised.metered.brave.enabled, false);
  assert.match(raised.metered.brave.disabledReason ?? '', /may not exceed \$4\.50/);
  assert.equal(raised.metered.exa.enabled, false);
  assert.match(raised.metered.exa.disabledReason ?? '', /may not exceed \$9\.00/);
  assert.equal(raised.metered.tavily.enabled, false);
  assert.match(raised.metered.tavily.disabledReason ?? '', /may not exceed 900 credits/);

  const zero = enabled({ ...LOOPBACK, WEB_SEARCH_TAVILY_ENABLED: 'true', TAVILY_API_KEY: 'k', WEB_SEARCH_TAVILY_MONTHLY_CREDITS: '0' });
  assert.equal(zero.metered.tavily.enabled, false);

  assert.equal(parseUsdToMicros('0.000001'), 1);
  assert.equal(parseUsdToMicros('4.5'), 4_500_000);
  assert.equal(parseUsdToMicros('-1'), undefined);
  assert.equal(parseUsdToMicros('1e3'), undefined);
});

test('search config: reasons never contain a key value', () => {
  const secret = 'synthetic-secret-value-0123456789';
  const config = enabled({
    ...LOOPBACK,
    WEB_SEARCH_BRAVE_ENABLED: 'yes',
    BRAVE_SEARCH_API_KEY: secret,
    WEB_SEARCH_EXA_ENABLED: 'true',
    EXA_API_KEY: `${secret} x`
  });
  assert.doesNotMatch(JSON.stringify([config.metered.brave, config.metered.exa]), new RegExp(secret));
});

test('search config: every provider key present is a privacy-guard secret, enabled or not', () => {
  const config = enabled({ ...LOOPBACK, EXA_API_KEY: 'synthetic-exa-0001', TAVILY_API_KEY: 'tvly-synthetic-0002', BRAVE_ADMIN_API_KEY: 'bsk_synthetic_0003' });
  assert.deepEqual([...config.outboundSecrets].sort(), ['bsk_synthetic_0003', 'synthetic-exa-0001', 'tvly-synthetic-0002']);
});
