/**
 * Opt-in live checks against the local SearXNG container (npm run test:live).
 * Never part of `npm test`: it needs Docker and contacts upstream engines with
 * impersonal, fixed queries at one request per second.
 *
 * Three verdicts (docs/web-search/07-testing-and-benchmarks.md#live-tests-opt-in):
 * - deployment: the container answers. Fails the run.
 * - contract:   SearXNG's API still behaves as the adapter and probe expect. Fails the run.
 * - upstream:   individual engines answered or not. Reported only, never fails the run.
 *
 * Every search it sends is gated and charged in the shared engine usage store
 * (src/search/engine-usage.ts), like the server's own: an engine over its quota is not sent, and the
 * run refuses to send any search when that store is not usable.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { MIN_REQUEST_TIME_MS } from '../src/search/engine-limits.js';
import { defaultEngineUsagePath, openEngineUsageStore } from '../src/search/engine-usage.js';

const run = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = new URL(process.env.SEARXNG_BASE_URL?.trim() || 'http://127.0.0.1:3003');
const CANARY_PORT = 3004;
const CANARY_NAME = 'web-fetch-mcp-searxng-contract-canary';
const SEVEN_KEYS = ['answers', 'corrections', 'infoboxes', 'query', 'results', 'suggestions', 'unresponsive_engines'];
const QUERIES: Record<string, string> = {
  general: 'open source software',
  news: 'open source software',
  it: 'http client',
  science: 'information retrieval'
};

const verdicts = { deployment: 'pass', contract: 'pass', upstream: [] as string[] };

// These are real engine requests, so they use the production store on purpose: the explicit path
// bypasses the refusal that keeps unit tests (also run with NODE_TEST_CONTEXT) off that file.
const engineUsage = openEngineUsageStore({ dbPath: defaultEngineUsagePath() });

type Gate = { readonly sent: string[]; readonly skipped: string[] } | { readonly refused: string };

/** Reserves (and charges) one SearXNG search for `engines`, waiting for their spacing. */
async function gate(engines: readonly string[]): Promise<Gate> {
  if (engines.length === 0) return { refused: 'no enabled engine' };
  try {
    const reservation = engineUsage.reserve({ engines, deadline: Date.now() + 30_000, minRequestMs: MIN_REQUEST_TIME_MS });
    if (!reservation.ok) {
      return { refused: `every engine is at its ${reservation.reason} limit; retry in ${Math.ceil(reservation.retryAfterMs / 1_000)} s` };
    }
    const waitMs = reservation.slot - Date.now();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    return { sent: [...reservation.included], skipped: reservation.skipped.map((s) => `${s.engine} (${s.reason})`) };
  } catch (error) {
    return { refused: (error as Error).message };
  }
}

async function enabledEngines(): Promise<Array<{ name: string; enabled: boolean; categories: string[] }>> {
  const response = await fetch(new URL('/config', BASE), { signal: AbortSignal.timeout(5_000) });
  const config = (await response.json()) as { engines: Array<{ name: string; enabled: boolean; categories: string[] }> };
  return config.engines.filter((e) => e.enabled);
}

function assertLoopback(url: URL): void {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const ok = host === 'localhost' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'));
  if (!ok) {
    throw new Error('test:live refuses to run against a non-loopback SEARXNG_BASE_URL');
  }
}

assertLoopback(BASE);

async function post(base: URL, form: Record<string, string>, timeoutMs = 15_000): Promise<Response> {
  return fetch(new URL('/search', base), {
    method: 'POST',
    body: new URLSearchParams(form),
    headers: { Accept: 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs)
  });
}

type Skip = { skip: (message?: string) => void };

function contract(fn: (t: Skip) => Promise<void>): (t: Skip) => Promise<void> {
  return async (t) => {
    if (verdicts.deployment !== 'pass') {
      t.skip('deployment check failed; contract not checked');
      return;
    }
    try {
      await fn(t);
    } catch (error) {
      verdicts.contract = 'FAIL';
      throw error;
    }
  };
}

after(() => {
  engineUsage.close();
  console.log('\n=== test:live verdicts ===');
  console.log(`deployment: ${verdicts.deployment}`);
  console.log(`contract:   ${verdicts.contract}`);
  if (verdicts.deployment !== 'pass') {
    console.log('upstream:   not checked');
    return;
  }
  console.log(
    `upstream:   ${verdicts.upstream.length ? `${verdicts.upstream.length} engine(s) without results: ${verdicts.upstream.join('; ')}` : 'all engines returned results'} (informational)`
  );
});

test('deployment: /healthz answers 200', async () => {
  try {
    const response = await fetch(new URL('/healthz', BASE), { signal: AbortSignal.timeout(3_000) });
    assert.equal(response.status, 200);
  } catch (error) {
    verdicts.deployment = 'FAIL';
    verdicts.contract = 'not checked';
    throw new Error(`SearXNG is not reachable at ${BASE.origin}. Start it with: npm run search:up`, { cause: error });
  }
});

test('deployment: the engine usage store is usable (otherwise no search is sent)', () => {
  const health = engineUsage.health();
  if (!health.ok) {
    verdicts.deployment = 'FAIL';
    verdicts.contract = 'not checked';
    assert.fail(`Engine quotas cannot be honoured: ${health.detail} (${engineUsage.location}). Check with: npm run search:engine-usage`);
  }
});

test(
  'contract: format=json without a query returns 400 with a JSON error',
  contract(async () => {
    const response = await post(BASE, { format: 'json' }, 3_000);
    assert.equal(response.status, 400);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(typeof body.error, 'string');
  })
);

test(
  'contract: a real query returns the seven top-level keys and results with url, title, engines, positions',
  contract(async (t) => {
    // As the adapter sends it: explicit engines= (the general category's enabled engines within quota).
    const gated = await gate((await enabledEngines()).filter((e) => e.categories.includes('general')).map((e) => e.name));
    if ('refused' in gated) {
      t.skip(`not sent: ${gated.refused}`);
      return;
    }
    const response = await post(BASE, { q: 'node fs readFile', format: 'json', locale: 'en', engines: gated.sent.join(',') });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    const body = (await response.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), SEVEN_KEYS);
    assert.ok(Array.isArray(body.results));
    const results = body.results as Array<Record<string, unknown>>;
    if (results.length === 0) {
      verdicts.upstream.push('general query returned no results');
      return;
    }
    for (const result of results.slice(0, 5)) {
      assert.equal(typeof result.url, 'string');
      assert.equal(typeof result.title, 'string');
      assert.ok(Array.isArray(result.engines));
      assert.ok(Array.isArray(result.positions));
    }
  })
);

test(
  'contract: /config lists engines with categories and time_range_support',
  contract(async () => {
    const response = await fetch(new URL('/config', BASE), { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    const config = (await response.json()) as { engines?: Array<Record<string, unknown>> };
    assert.ok(Array.isArray(config.engines) && config.engines.length > 0);
    for (const engine of config.engines) {
      assert.equal(typeof engine.name, 'string');
      assert.ok(Array.isArray(engine.categories));
      assert.equal(typeof engine.time_range_support, 'boolean');
    }
  })
);

test(
  'contract: with JSON removed from search.formats the API answers 403 (throwaway canary on 3004)',
  contract(async () => {
    const imageEnv = await readFile(path.join(REPO_ROOT, 'deploy/searxng/image.env'), 'utf8');
    const image = /^SEARXNG_IMAGE=(.+)$/m.exec(imageEnv)?.[1]?.trim();
    assert.ok(image, 'deploy/searxng/image.env has no SEARXNG_IMAGE');

    const settings = await readFile(path.join(REPO_ROOT, 'deploy/searxng/settings.yml'), 'utf8');
    const htmlOnly = settings.replace(/formats:\n(\s+- html\n)\s+- json\n/, 'formats:\n$1');
    assert.notEqual(htmlOnly, settings, 'could not remove json from the formats list');

    const dir = await mkdtemp(path.join(os.tmpdir(), 'wfm-contract-'));
    const settingsPath = path.join(dir, 'settings.yml');
    await writeFile(settingsPath, htmlOnly);
    await chmod(settingsPath, 0o644);
    await chmod(dir, 0o755);

    await run('docker', ['rm', '-f', CANARY_NAME]).catch(() => undefined);
    try {
      await run('docker', [
        'run', '-d', '--name', CANARY_NAME,
        '--user', '977:977', '--read-only',
        '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
        '--tmpfs', '/var/cache/searxng:rw,noexec,nosuid,size=64m,uid=977,gid=977',
        '-v', `${settingsPath}:/etc/searxng/settings.yml:ro`,
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--memory', '512m', '--pids-limit', '256',
        '-e', 'FORCE_OWNERSHIP=false', '-e', `SEARXNG_SECRET=${randomBytes(32).toString('hex')}`,
        '-p', `127.0.0.1:${CANARY_PORT}:8080`,
        image
      ]);

      const canary = new URL(`http://127.0.0.1:${CANARY_PORT}`);
      let healthy = false;
      for (let i = 0; i < 45 && !healthy; i += 1) {
        healthy = await fetch(new URL('/healthz', canary), { signal: AbortSignal.timeout(1_000) })
          .then((r) => r.status === 200)
          .catch(() => false);
        if (!healthy) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }
      assert.ok(healthy, 'canary did not become healthy');

      const response = await post(canary, { format: 'json' }, 3_000);
      assert.equal(response.status, 403);
      await response.body?.cancel();
    } finally {
      await run('docker', ['rm', '-f', CANARY_NAME]).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  })
);

test('upstream: each enabled engine answers a fixed query (informational, never fails)', async (t) => {
  if (verdicts.deployment !== 'pass') {
    t.skip('deployment check failed');
    return;
  }
  for (const engine of await enabledEngines()) {
    const category = engine.categories.find((c) => QUERIES[c]) ?? 'general';
    const gated = await gate([engine.name]);
    if ('refused' in gated || gated.sent.length === 0) {
      const reason = 'refused' in gated ? gated.refused : gated.skipped.join(', ');
      t.diagnostic(`${engine.name}: not sent (${reason})`);
      verdicts.upstream.push(`${engine.name} (not sent: ${reason})`);
      continue;
    }
    let line: string;
    try {
      const res = await post(BASE, { q: QUERIES[category], format: 'json', engines: engine.name, locale: 'en' }, 20_000);
      const body = (await res.json()) as { results?: unknown[]; unresponsive_engines?: Array<[string, string]> };
      const count = body.results?.length ?? 0;
      const reason = body.unresponsive_engines?.find((u) => u[0] === engine.name)?.[1];
      line = `${engine.name} (${category}): ${count} results${reason ? `, ${reason}` : ''}`;
      if (count === 0) {
        verdicts.upstream.push(`${engine.name}${reason ? ` (${reason})` : ''}`);
      }
    } catch (error) {
      line = `${engine.name}: request failed (${(error as Error).name})`;
      verdicts.upstream.push(`${engine.name} (request failed)`);
    }
    t.diagnostic(line);
  }
});

test('end-to-end: web_search discovery through the MCP endpoint against this SearXNG', async (t) => {
  if (verdicts.deployment !== 'pass' || verdicts.contract !== 'pass') {
    t.skip('deployment or contract check failed');
    return;
  }

  const { createApp } = await import('../src/app.js');
  const { loadConfig } = await import('../src/config.js');
  const { createLogger } = await import('../src/utils/logger.js');
  const { createSearchServices } = await import('../src/search/web-search.js');
  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    LOG_LEVEL: 'error',
    RESOURCE_STORE_DIR: path.join(os.tmpdir(), 'wfm-live-resources'),
    WEB_SEARCH_ENABLED: 'true',
    SEARXNG_BASE_URL: BASE.origin
  });
  const logger = createLogger('error');
  // The shared store gates and charges this search's engines too.
  const app = createApp(config, { logger, search: createSearchServices(config, logger, { searxngEngineUsage: engineUsage }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const call = async (method: string, params?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) })
      });
      return (await res.json()) as { result: any };
    };
    const tools = (await call('tools/list')).result.tools.map((tool: { name: string }) => tool.name);
    assert.ok(tools.includes('web_search'), 'web_search is listed while SearXNG is ready');
    const result = (await call('tools/call', { name: 'web_search', arguments: { query: 'node fs readFile', mode: 'discovery' } })).result;
    if (result.isError === true && /"SEARCH_RATE_LIMITED"/.test(result.content?.[0]?.text ?? '')) {
      t.skip(`not sent: engine quotas or spacing (${result.content[0].text})`);
      return;
    }
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    const out = result.structuredContent;
    assert.equal(out.ok, true);
    if (out.status === 'no_results') {
      verdicts.upstream.push('end-to-end query returned no results');
      return;
    }
    assert.ok(out.sources.length > 0);
    assert.ok(out.budget.estimated <= out.budget.limit);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
