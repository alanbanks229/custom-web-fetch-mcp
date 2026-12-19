import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';

import { createApp } from '../src/app.js';
import { loadConfig, parseAllowedHosts, type AppConfig } from '../src/config.js';
import { createLogger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

const KEY = 'allowed-hosts-test-key-0123456789';

function config(allowedHosts: readonly string[]): AppConfig {
  return {
    ...loadConfig({ HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'error' }),
    host: '0.0.0.0',
    apiKey: KEY,
    allowedHosts
  };
}

function rawRequest(baseUrl: string, hostHeader: string, withKey: boolean): Promise<number> {
  const url = new URL('/mcp', baseUrl);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          Host: hostHeader,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          ...(withKey ? { 'X-API-Key': KEY } : {})
        }
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
  });
}

test('ALLOWED_HOSTS entries are hostnames only: lower-cased, IPv6 bracketed', () => {
  assert.deepEqual(parseAllowedHosts(undefined), []);
  assert.deepEqual(parseAllowedHosts(' localhost , 127.0.0.1 ,::1, [::1], My-Mac.LOCAL, 192.168.1.50 '), [
    'localhost',
    '127.0.0.1',
    '[::1]',
    '[::1]',
    'my-mac.local',
    '192.168.1.50'
  ]);
});

test('ALLOWED_HOSTS entries with a port or scheme fail at startup instead of rejecting every request', () => {
  for (const bad of ['192.168.1.50:3000', 'localhost:3001', '[::1]:3001', 'http://localhost', 'host/path']) {
    assert.throws(() => parseAllowedHosts(bad), /ALLOWED_HOSTS: ".*" must be a hostname or IP address without a port/, bad);
    assert.throws(() => loadConfig({ HOST: '127.0.0.1', ALLOWED_HOSTS: `localhost,${bad}` }), /ALLOWED_HOSTS/, bad);
  }
});

test('with ALLOWED_HOSTS set, a foreign Host is refused before auth and allowed hosts on any port reach auth', async () => {
  const app = createApp(config(parseAllowedHosts('localhost,127.0.0.1,[::1],my-mac.local,192.168.1.50')), {
    logger: createLogger('error')
  });
  const { server, baseUrl } = await startHttpServer(app);
  try {
    // DNS-rebinding shape: attacker hostname in Host, with or without the key → 403 from the SDK.
    assert.equal(await rawRequest(baseUrl, 'evil.example', false), 403);
    assert.equal(await rawRequest(baseUrl, 'evil.example:3001', true), 403);
    // Allowed hostnames on any port reach the API-key check (401 without a key) ...
    for (const host of ['localhost:3001', '127.0.0.1:3001', '[::1]:3001', 'MY-MAC.local:3001', '192.168.1.50:3001', 'localhost']) {
      assert.equal(await rawRequest(baseUrl, host, false), 401, host);
    }
    // ... and succeed with it.
    assert.equal(await rawRequest(baseUrl, 'localhost:3001', true), 200);
    assert.equal(await rawRequest(baseUrl, '192.168.1.50:3001', true), 200);
  } finally {
    await stopHttpServer(server);
  }
});
