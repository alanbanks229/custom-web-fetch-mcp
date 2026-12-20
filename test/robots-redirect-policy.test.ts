import test from 'node:test';
import assert from 'node:assert/strict';

import { WebFetchError } from '../src/services/errors.js';
import { acceptableRobotsHop, createRobotsPolicy } from '../src/services/robots.js';
import type { LookupFunction } from '../src/utils/validators.js';

/**
 * M7-T6 review finding (fixed): robots.txt redirect hops were checked only by the address guard, so
 * a site's /robots.txt could send this server to a non-default port, an IP literal or an internal
 * name that resolves publicly. Hops must now stay on the same host and port or look public.
 */

const publicLookup = ((_hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
  const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
  queueMicrotask(() => (all ? callback(null, [{ address: '93.184.216.34', family: 4 }]) : callback(null, '93.184.216.34', 4)));
}) as unknown as LookupFunction;

test('robots hop policy: same host and port, or a public-looking URL', () => {
  const from = new URL('http://example.com:8080/robots.txt');
  assert.equal(acceptableRobotsHop(new URL('http://example.com:8080/other/robots.txt'), from), true, 'same host and port');
  assert.equal(acceptableRobotsHop(new URL('https://www.example.com/robots.txt'), new URL('http://example.com/robots.txt')), true);
  assert.equal(acceptableRobotsHop(new URL('https://example.com/robots.txt'), new URL('http://example.com/robots.txt')), true, 'scheme upgrade, default ports');
  for (const target of ['http://router-wan.example:8080/cgi-bin/reboot', 'http://93.184.216.34/robots.txt', 'http://[2001:db8::1]/robots.txt', 'http://printer.lan/robots.txt', 'http://jenkins.internal/robots.txt', 'http://user:pw@example.org/robots.txt', 'http://intranet/robots.txt', 'ftp://example.org/robots.txt']) {
    assert.equal(acceptableRobotsHop(new URL(target), new URL('https://example.com/robots.txt')), false, target);
  }
});

test('robots policy: a refused redirect hop is never requested and counts as unreachable (disallow)', async () => {
  const seen: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    seen.push(url.toString());
    return url.hostname === 'site.example'
      ? new Response(null, { status: 302, headers: { Location: 'http://router-wan.example:8080/cgi-bin/reboot?x=1' } })
      : new Response('User-agent: *\nAllow: /\n', { status: 200 });
  }) as unknown as typeof fetch;
  const gate = createRobotsPolicy({ userAgent: 'web-fetch-mcp/1.0', fetchFn, lookup: publicLookup });
  await assert.rejects(gate.assertAllowed(new URL('https://site.example/page'), { deadline: Date.now() + 2_000 }), (error: unknown) => {
    assert.ok(error instanceof WebFetchError);
    assert.equal(error.type, 'ACCESS_DENIED');
    return true;
  });
  assert.deepEqual(seen, ['https://site.example/robots.txt'], 'the hop was not requested');
});
