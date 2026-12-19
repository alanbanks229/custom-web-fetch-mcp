/**
 * robots.txt fetching, caching and enforcement (RFC 9309 §2.3). Resolvers and fetches are fakes
 * or loopback servers; nothing here touches the network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDocumentService } from '../src/services/document.js';
import { WebFetchError } from '../src/services/errors.js';
import { fetchUrl } from '../src/services/fetcher.js';
import {
  ROBOTS_CACHE_TTL_MS,
  ROBOTS_UNREACHABLE_TTL_MS,
  createRobotsPolicy,
  type RobotsPolicyOptions
} from '../src/services/robots.js';
import { createWebFetchService } from '../src/services/web-fetch.js';
import { ROBOTS_MAX_BYTES, ROBOTS_MAX_WILDCARD_RULES } from '../src/utils/robots.js';
import { createLogger } from '../src/utils/logger.js';
import type { LookupFunction } from '../src/utils/validators.js';
import { activeTimers, controlledLookup, redirectApprovedConnects, waitFor } from './deadline-helpers.js';
import { startHttpServer, stopHttpServer } from './helpers.js';
import { searchTestConfig } from './search-app-helpers.js';

const TEST_LIMIT = { timeout: 5_000 };
const instant = () => controlledLookup(() => ({ delayMs: 0 }));
const abortListeners = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;
const bound = (ms = 2_000, signal?: AbortSignal) => ({ deadline: Date.now() + ms, ...(signal ? { signal } : {}) });

/** A fetch seam answering from `routes` (keyed by full URL); records every URL and User-Agent. */
function routedFetch(routes: (url: URL, signal?: AbortSignal) => Response | Promise<Response>) {
  const seen: { url: string; userAgent: string | null }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    seen.push({ url: url.toString(), userAgent: new Headers(init?.headers).get('user-agent') });
    return routes(url, init?.signal ?? undefined);
  }) as unknown as typeof fetch;
  return { fetchFn, seen, robotsCalls: () => seen.filter((entry) => entry.url.endsWith('/robots.txt')).length };
}

const text = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/plain' } });
const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location } });

/** Never answers until its signal aborts. */
function hanging(signal?: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal?.aborted) fail();
    signal?.addEventListener('abort', fail, { once: true });
  });
}

function policy(fetchFn: typeof fetch, extra: Partial<RobotsPolicyOptions> = {}) {
  return createRobotsPolicy({ userAgent: 'web-fetch-mcp/1.0', fetchFn, lookup: instant(), ...extra });
}

function isAccessDenied(pattern?: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof WebFetchError, String(error));
    assert.equal(error.type, 'ACCESS_DENIED', error.message);
    assert.equal(error.details, 'robots_txt');
    if (pattern) assert.match(error.message, pattern);
    return true;
  };
}

function isFetchError(type: string) {
  return (error: unknown) => {
    assert.ok(error instanceof WebFetchError, String(error));
    assert.equal(error.type, type, error.message);
    return true;
  };
}

// --- verdicts by status -----------------------------------------------------------------

test('robots policy: 2xx rules decide, with the configured User-Agent and its product token', TEST_LIMIT, async () => {
  const site = routedFetch(() => text('User-agent: *\nDisallow: /\n\nUser-agent: web-fetch-mcp\nDisallow: /private\n'));
  const gate = policy(site.fetchFn);

  await gate.assertAllowed(new URL('https://example.com/public'), bound());
  await assert.rejects(
    gate.assertAllowed(new URL('https://example.com/private/page?x=1'), bound()),
    (error: unknown) => {
      isAccessDenied()(error);
      assert.equal(
        (error as Error).message,
        'robots.txt at https://example.com disallows automated fetching of /private/page?x=1 for user-agent web-fetch-mcp; this server does not bypass it.'
      );
      return true;
    }
  );
  assert.deepEqual(site.seen, [{ url: 'https://example.com/robots.txt', userAgent: 'web-fetch-mcp/1.0' }], 'one fetch, then cached');
});

test('robots policy: /robots.txt itself is allowed without fetching anything', TEST_LIMIT, async () => {
  const site = routedFetch(() => text('User-agent: *\nDisallow: /\n'));
  await policy(site.fetchFn).assertAllowed(new URL('https://example.com/robots.txt'), bound());
  assert.equal(site.seen.length, 0);
});

test('robots policy: 4xx is "unavailable" and allows everything; 429 does not', TEST_LIMIT, async () => {
  for (const status of [400, 401, 403, 404, 410]) {
    const site = routedFetch(() => text('User-agent: *\nDisallow: /\n', status));
    await policy(site.fetchFn).assertAllowed(new URL('https://example.com/page'), bound());
  }

  const limited = routedFetch(() => text('slow down', 429));
  await assert.rejects(policy(limited.fetchFn).assertAllowed(new URL('https://example.com/page'), bound()), isAccessDenied(/HTTP 429/));
});

test('robots policy: 5xx, network errors and its own timeout are "unreachable" and disallow everything', TEST_LIMIT, async () => {
  for (const status of [500, 502, 503]) {
    const site = routedFetch(() => text('oops', status));
    await assert.rejects(
      policy(site.fetchFn).assertAllowed(new URL('https://example.com/page'), bound()),
      isAccessDenied(new RegExp(`could not be retrieved \\(HTTP ${status}\\).*RFC 9309`))
    );
  }

  const broken = routedFetch(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(policy(broken.fetchFn).assertAllowed(new URL('https://example.com/page'), bound()), isAccessDenied(/network error/));

  const timersBefore = activeTimers();
  const slow = routedFetch((_url, signal) => hanging(signal));
  const started = Date.now();
  await assert.rejects(
    policy(slow.fetchFn, { fetchTimeoutMs: 100 }).assertAllowed(new URL('https://example.com/page'), bound(2_000)),
    isAccessDenied(/timed out/)
  );
  assert.ok(Date.now() - started < 1_000);
  assert.ok(activeTimers() <= timersBefore, 'no timer left behind');
});

test('robots policy: unreachable is cached for 5 minutes only; 2xx and 4xx for 24 hours', TEST_LIMIT, async () => {
  let clock = 1_000_000;
  const now = () => clock;
  let status = 503;
  const site = routedFetch(() => text('User-agent: *\nDisallow: /blocked\n', status));
  const gate = policy(site.fetchFn, { now });
  const url = new URL('https://example.com/page');

  await assert.rejects(gate.assertAllowed(url, bound()), isAccessDenied());
  clock += ROBOTS_UNREACHABLE_TTL_MS - 1;
  status = 200;
  await assert.rejects(gate.assertAllowed(url, bound()), isAccessDenied(), 'still cached');
  assert.equal(site.robotsCalls(), 1);

  clock += 2;
  await gate.assertAllowed(url, bound());
  assert.equal(site.robotsCalls(), 2, 'refetched after 5 minutes');

  status = 503;
  clock += ROBOTS_CACHE_TTL_MS - 1;
  await gate.assertAllowed(url, bound());
  await assert.rejects(gate.assertAllowed(new URL('https://example.com/blocked'), bound()), isAccessDenied());
  assert.equal(site.robotsCalls(), 2, 'a 2xx result is kept for 24 hours');

  clock += 2;
  await assert.rejects(gate.assertAllowed(url, bound()), isAccessDenied());
  assert.equal(site.robotsCalls(), 3);
});

test('robots policy: the cache is per origin (scheme, host and port) and least recently used goes first', TEST_LIMIT, async () => {
  const site = routedFetch(() => text('', 404));
  const gate = policy(site.fetchFn, { maxOrigins: 2 });
  for (const origin of ['https://a.test', 'http://a.test', 'https://a.test:8443']) {
    await gate.assertAllowed(new URL(`${origin}/x`), bound());
  }
  assert.equal(site.robotsCalls(), 3);

  await gate.assertAllowed(new URL('http://a.test/y'), bound());
  await gate.assertAllowed(new URL('https://a.test:8443/y'), bound());
  assert.equal(site.robotsCalls(), 3, 'the two most recent origins are cached');
  await gate.assertAllowed(new URL('https://a.test/y'), bound());
  assert.equal(site.robotsCalls(), 4, 'the oldest origin was evicted');
});

test('robots policy: the cache weight counts each rule, not only pattern characters', TEST_LIMIT, async () => {
  // 1,000 two-character rules: about 100 KB of heap each, though only 2,000 pattern characters.
  const manyRules = `User-agent: *\n${'Disallow: /a\n'.repeat(1_000)}`;
  const site = routedFetch(() => text(manyRules));
  const gate = policy(site.fetchFn, { maxCacheWeight: 250_000 });
  for (const origin of ['https://a.test', 'https://b.test', 'https://c.test']) {
    await gate.assertAllowed(new URL(`${origin}/x`), bound());
  }
  assert.equal(site.robotsCalls(), 3);

  await gate.assertAllowed(new URL('https://c.test/y'), bound());
  await gate.assertAllowed(new URL('https://b.test/y'), bound());
  assert.equal(site.robotsCalls(), 3, 'two origins fit the weight budget');
  await gate.assertAllowed(new URL('https://a.test/y'), bound());
  assert.equal(site.robotsCalls(), 4, 'the third pushed the oldest out');
});

test('robots policy: a robots.txt over the evaluation limits disallows everything, cached for 24 hours', TEST_LIMIT, async () => {
  let clock = 1_000_000;
  const rules = Array.from({ length: ROBOTS_MAX_WILDCARD_RULES + 1 }, (_, index) => `Disallow: /*.x${index}`).join('\n');
  const site = routedFetch(() => text(`User-agent: *\nAllow: /\n${rules}\n`));
  const gate = policy(site.fetchFn, { now: () => clock });

  await assert.rejects(
    gate.assertAllowed(new URL('https://example.com/page'), bound()),
    isAccessDenied(/more rules for user-agent web-fetch-mcp than this server evaluates/)
  );
  clock += ROBOTS_UNREACHABLE_TTL_MS + 1;
  await assert.rejects(gate.assertAllowed(new URL('https://example.com/other'), bound()), isAccessDenied());
  assert.equal(site.robotsCalls(), 1, 'not refetched after 5 minutes');
  await gate.assertAllowed(new URL('https://example.com/robots.txt'), bound());
});

test('robots policy: concurrent checks of one origin share a single fetch', TEST_LIMIT, async () => {
  const site = routedFetch(async () => {
    await delay(50);
    return text('User-agent: *\nDisallow: /no\n');
  });
  const gate = policy(site.fetchFn);
  const results = await Promise.allSettled(
    ['/a', '/b', '/no', '/c', '/no/x'].map((path) => gate.assertAllowed(new URL(`https://example.com${path}`), bound()))
  );
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'rejected']);
  assert.equal(site.robotsCalls(), 1);
});

test('robots policy: one caller leaving does not cancel the fetch another still waits for', TEST_LIMIT, async () => {
  const site = routedFetch(async () => {
    await delay(150);
    return text('', 404);
  });
  const gate = policy(site.fetchFn);
  const leaving = new AbortController();
  setTimeout(() => leaving.abort(), 30);
  const [left, stayed] = await Promise.allSettled([
    gate.assertAllowed(new URL('https://example.com/a'), bound(2_000, leaving.signal)),
    gate.assertAllowed(new URL('https://example.com/b'), bound(2_000))
  ]);
  assert.equal(left.status, 'rejected');
  isFetchError('ABORTED')((left as PromiseRejectedResult).reason);
  assert.equal(stayed.status, 'fulfilled');
  assert.equal(abortListeners(leaving.signal), 0);
  assert.equal(site.robotsCalls(), 1);
});

test('robots policy: the wait is bounded by the caller; when every caller has gone the fetch is aborted and not cached', TEST_LIMIT, async () => {
  let aborted = 0;
  const site = routedFetch((_url, signal) => {
    signal?.addEventListener('abort', () => (aborted += 1), { once: true });
    return hanging(signal);
  });
  const gate = policy(site.fetchFn);
  const timersBefore = activeTimers();

  const started = Date.now();
  await assert.rejects(gate.assertAllowed(new URL('https://example.com/a'), bound(100)), isFetchError('TIMEOUT'));
  assert.ok(Date.now() - started < 1_000);
  await waitFor(() => aborted === 1);
  assert.equal(aborted, 1, 'the abandoned robots.txt fetch was aborted');

  const caller = new AbortController();
  setTimeout(() => caller.abort(), 30);
  await assert.rejects(gate.assertAllowed(new URL('https://example.com/a'), bound(2_000, caller.signal)), isFetchError('ABORTED'));
  assert.equal(site.robotsCalls(), 2, 'nothing was cached from the abandoned fetch');
  await waitFor(() => aborted === 2);
  assert.equal(abortListeners(caller.signal), 0);
  assert.ok(activeTimers() <= timersBefore, `timers leaked: ${activeTimers()} > ${timersBefore}`);
});

// --- redirects and address safety -------------------------------------------------------

test('robots policy: robots.txt redirects are followed (rules apply to the original origin); more than 5 means unavailable', TEST_LIMIT, async () => {
  const site = routedFetch((url) =>
    url.hostname === 'example.com' ? redirect('https://cdn.example.net/robots.txt') : text('User-agent: *\nDisallow: /x\n')
  );
  const gate = policy(site.fetchFn);
  await assert.rejects(gate.assertAllowed(new URL('https://example.com/x'), bound()), isAccessDenied(/robots\.txt at https:\/\/example\.com /));
  assert.deepEqual(site.seen.map((s) => s.url), ['https://example.com/robots.txt', 'https://cdn.example.net/robots.txt']);

  const loop = routedFetch((url) => redirect(`https://hop${Number(url.hostname.replace(/\D/g, '') || 0) + 1}.test/robots.txt`));
  await policy(loop.fetchFn).assertAllowed(new URL('https://hop0.test/x'), bound());
  assert.equal(loop.seen.length, 6, 'the first request and 5 redirects');
});

test('robots policy: a robots.txt on (or redirecting to) a private address is refused like any fetch', TEST_LIMIT, async () => {
  const lookup = ((hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const address = hostname === 'private.test' ? '10.0.0.5' : '93.184.216.34';
    const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    queueMicrotask(() => (all ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4)));
  }) as unknown as LookupFunction;

  const toPrivate = routedFetch((url) => (url.hostname === 'public.test' ? redirect('http://private.test/robots.txt') : text('')));
  await assert.rejects(
    policy(toPrivate.fetchFn, { lookup }).assertAllowed(new URL('http://public.test/page'), bound()),
    isAccessDenied(/address is not allowed/)
  );
  assert.deepEqual(toPrivate.seen.map((s) => s.url), ['http://public.test/robots.txt'], 'the private address is never requested');

  const loopback = routedFetch(() => text(''));
  await assert.rejects(
    policy(loopback.fetchFn, { lookup: undefined }).assertAllowed(new URL('http://127.0.0.1:9/page'), bound()),
    isAccessDenied(/address is not allowed/)
  );
  assert.equal(loopback.seen.length, 0);
});

test('robots policy: only the first 500 KiB are parsed', TEST_LIMIT, async () => {
  const filler = `# ${'x'.repeat(1_000)}\n`.repeat(Math.ceil(ROBOTS_MAX_BYTES / 1_000) + 10);
  const site = routedFetch(() => text(`User-agent: *\nDisallow: /early\n${filler}Disallow: /late\n`));
  const gate = policy(site.fetchFn);
  await assert.rejects(gate.assertAllowed(new URL('https://example.com/early'), bound()), isAccessDenied());
  await gate.assertAllowed(new URL('https://example.com/late'), bound());
});

// --- the real guarded fetch: no late connection ------------------------------------------

test('robots policy with the guarded fetch: timed out or cancelled during the connect-time lookup, no connection follows', TEST_LIMIT, async () => {
  const spy = await redirectApprovedConnects();
  try {
    // fetchUrl: call 0 is the page pre-check, call 1 the robots.txt pre-check, call 2 its connect-time lookup.
    const timedOut = controlledLookup((_host, call) => ({ delayMs: call < 2 ? 0 : 300 }));
    const gate = createRobotsPolicy({ userAgent: 'web-fetch-mcp/1.0', lookup: timedOut });
    const started = Date.now();
    await assert.rejects(
      fetchUrl(`http://late.test:${spy.port}/page`, {
        timeoutMs: 100,
        maxBytes: 10_000,
        maxRedirects: 3,
        userAgent: 'web-fetch-mcp/1.0',
        lookup: timedOut,
        robots: gate
      }),
      isFetchError('TIMEOUT')
    );
    assert.ok(Date.now() - started < 1_000);

    const cancelled = controlledLookup((_host, call) => ({ delayMs: call === 0 ? 0 : 300 }));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      createRobotsPolicy({ userAgent: 'web-fetch-mcp/1.0', lookup: cancelled }).assertAllowed(
        new URL(`http://late.test:${spy.port}/page`),
        bound(2_000, controller.signal)
      ),
      isFetchError('ABORTED')
    );

    await waitFor(() => timedOut.answered === 3 && cancelled.answered === 2, 2_000);
    assert.equal(timedOut.answered + cancelled.answered, 5, 'the late answers arrived');
    await delay(100);
    assert.equal(spy.connections(), 0, 'no robots.txt connection after the caller has gone');
    assert.equal(abortListeners(controller.signal), 0);
  } finally {
    await spy.restore();
  }
});

// --- enforcement in fetchUrl --------------------------------------------------------------

test('fetchUrl: a disallowed URL is never requested, and every redirect hop (cross-origin too) is checked', TEST_LIMIT, async () => {
  const site = routedFetch((url) => {
    if (url.pathname === '/robots.txt') return url.hostname === 'b.test' ? text('User-agent: *\nDisallow: /secret\n') : text('', 404);
    if (url.hostname === 'a.test') return redirect('https://b.test/secret/page');
    return text('page');
  });
  const options = { timeoutMs: 2_000, maxBytes: 10_000, maxRedirects: 3, userAgent: 'web-fetch-mcp/1.0', fetchFn: site.fetchFn, lookup: instant() };
  const robots = policy(site.fetchFn);

  await assert.rejects(fetchUrl('https://b.test/secret/x', { ...options, robots }), isAccessDenied(/of \/secret\/x /));
  await assert.rejects(fetchUrl('https://a.test/start', { ...options, robots }), isAccessDenied(/robots\.txt at https:\/\/b\.test disallows/));
  assert.deepEqual(site.seen.map((s) => s.url), [
    'https://b.test/robots.txt',
    'https://a.test/robots.txt',
    'https://a.test/start'
  ]);

  const fetched = await fetchUrl('https://b.test/open', { ...options, robots });
  assert.equal(fetched.body, 'page');
  const unchecked = await fetchUrl('https://b.test/secret/x', options);
  assert.equal(unchecked.body, 'page', 'without a gate fetchUrl does not check robots.txt');
});

// --- document service and configuration ---------------------------------------------------

test('document service: robots.txt is respected by default; respectRobotsTxt: false skips the check', TEST_LIMIT, async () => {
  const site = routedFetch((url) =>
    url.pathname === '/robots.txt' ? text('User-agent: *\nDisallow: /\n') : new Response('<p>hi</p>', { headers: { 'Content-Type': 'text/html' } })
  );
  const config = { requestTimeoutMs: 2_000, maxFetchBytes: 10_000, maxRedirects: 3, userAgent: 'web-fetch-mcp/1.0' };
  const logger = createLogger('error');

  const respectful = createDocumentService(config, logger, { fetchFn: site.fetchFn, lookup: instant() });
  await assert.rejects(respectful({ url: 'https://example.com/page', timeoutMs: 2_000 }), isAccessDenied());
  const explicit = createDocumentService({ ...config, respectRobotsTxt: true }, logger, { fetchFn: site.fetchFn, lookup: instant() });
  await assert.rejects(explicit({ url: 'https://example.com/page', timeoutMs: 2_000 }), isAccessDenied());
  assert.equal(site.robotsCalls(), 2);

  const off = createDocumentService({ ...config, respectRobotsTxt: false }, logger, { fetchFn: site.fetchFn, lookup: instant() });
  const document = await off({ url: 'https://example.com/page', timeoutMs: 2_000 });
  assert.equal(document.statusCode, 200);
  assert.equal(site.robotsCalls(), 2, 'no robots.txt request when disabled');
});

test('config: RESPECT_ROBOTS_TXT defaults to true and accepts true/false only', () => {
  assert.equal(loadConfig({ HOST: '127.0.0.1' }).respectRobotsTxt, true);
  assert.equal(loadConfig({ HOST: '127.0.0.1', RESPECT_ROBOTS_TXT: 'false' }).respectRobotsTxt, false);
  assert.equal(loadConfig({ HOST: '127.0.0.1', RESPECT_ROBOTS_TXT: ' TRUE ' }).respectRobotsTxt, true);
  assert.throws(() => loadConfig({ HOST: '127.0.0.1', RESPECT_ROBOTS_TXT: 'no' }), /RESPECT_ROBOTS_TXT must be true or false/);
});

// --- end to end through MCP ---------------------------------------------------------------

async function withRobotsSite(
  robots: string,
  fn: (baseUrl: string, paths: string[]) => Promise<void>
): Promise<void> {
  const paths: string[] = [];
  const { server, baseUrl } = await startHttpServer((req: IncomingMessage, res: ServerResponse) => {
    paths.push(req.url ?? '');
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end(robots);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><body><main><p>Page body.</p></main></body></html>');
  });
  try {
    await fn(baseUrl, paths);
  } finally {
    server.closeAllConnections();
    await stopHttpServer(server);
  }
}

async function callWebFetch(config: ReturnType<typeof searchTestConfig>, url: string) {
  const logger = createLogger('error');
  const webFetch = createWebFetchService(config, logger, { allowPrivateHosts: true });
  const { server, baseUrl } = await startHttpServer(createApp(config, { logger, webFetch }));
  try {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_fetch', arguments: { url } } })
    });
    return ((await response.json()) as { result: any }).result;
  } finally {
    server.closeAllConnections();
    await stopHttpServer(server);
  }
}

test('MCP tools/call web_fetch: a robots.txt disallow returns ACCESS_DENIED and the page is never requested', TEST_LIMIT, async () => {
  await withRobotsSite('User-agent: test-agent\nDisallow: /private\n', async (siteUrl, paths) => {
    const config = searchTestConfig({}, { search: undefined });
    const result = await callWebFetch(config, `${siteUrl}/private/page`);
    const origin = new URL(siteUrl).origin;
    const message = `robots.txt at ${origin} disallows automated fetching of /private/page for user-agent test-agent; this server does not bypass it.`;
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: message }]);
    assert.deepEqual(result.structuredContent, { ok: false, error: { type: 'ACCESS_DENIED', message, details: 'robots_txt' } });
    assert.deepEqual(paths, ['/robots.txt']);

    const allowed = await callWebFetch(config, `${siteUrl}/public`);
    assert.equal(allowed.isError, undefined);
    assert.equal(allowed.structuredContent.ok, true);

    const off = await callWebFetch({ ...config, respectRobotsTxt: false }, `${siteUrl}/private/page`);
    assert.equal(off.structuredContent.ok, true, 'RESPECT_ROBOTS_TXT=false skips the check');
    assert.ok(paths.includes('/private/page'));
  });
});
