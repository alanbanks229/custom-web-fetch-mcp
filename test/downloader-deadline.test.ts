/**
 * web_download's watchdog (requestTimeoutMs) also bounds the DNS lookups of its safety checks:
 * a hung or late lookup ends as TIMEOUT, and a late answer never leads to a request or a
 * connection. All resolvers are fakes; nothing here touches the network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createDownloadService, type DownloadServiceOptions } from '../src/services/downloader.js';
import { WebFetchError } from '../src/services/errors.js';
import { createResourceStore } from '../src/services/resource-store.js';
import { createLogger } from '../src/utils/logger.js';
import {
  activeTimers,
  controlledLookup,
  countingFetch,
  redirectApprovedConnects,
  redirectTo,
  waitFor
} from './deadline-helpers.js';

const TEST_LIMIT = { timeout: 5_000 };

async function withDownload(
  requestTimeoutMs: number,
  options: DownloadServiceOptions,
  run: (download: ReturnType<typeof createDownloadService>) => Promise<void>
): Promise<void> {
  const directory = path.join(os.tmpdir(), `web-fetch-mcp-download-deadline-${randomUUID()}`);
  const store = createResourceStore({ directory, ttlMs: 60_000, maxBytes: 1_000_000 });
  const config = { requestTimeoutMs, maxDownloadBytes: 1_000_000, maxRedirects: 3, userAgent: 'test-agent', hfToken: undefined };
  try {
    await run(createDownloadService(config, createLogger('error'), store, options));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

function isTimeout(requestTimeoutMs: number) {
  return (error: unknown) => {
    assert.ok(error instanceof WebFetchError, `expected WebFetchError, got ${String(error)}`);
    assert.equal(error.type, 'TIMEOUT', error.message);
    assert.equal(error.message, `Timed out after ${requestTimeoutMs}ms waiting for the upstream response`);
    return true;
  };
}

test('web_download: a lookup that never answers is cut off by the watchdog with TIMEOUT, and no request is sent', TEST_LIMIT, async () => {
  const lookup = controlledLookup(() => 'hang');
  const fetchFn = countingFetch();
  const timersBefore = activeTimers();

  await withDownload(200, { lookup, fetchFn }, async (download) => {
    const started = Date.now();
    await assert.rejects(download({ url: 'http://hang.test/file.bin', waitMs: 5_000 }), isTimeout(200));
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1_500, `should stop near requestTimeoutMs, took ${elapsed} ms`);
  });

  assert.equal(lookup.calls, 1);
  assert.equal(fetchFn.calls, 0);
  assert.ok(activeTimers() <= timersBefore, `timers leaked: ${activeTimers()} > ${timersBefore}`);
});

test('web_download: a lookup that answers after the watchdog fires still fails TIMEOUT and starts no request', TEST_LIMIT, async () => {
  const lookup = controlledLookup(() => ({ delayMs: 400 }));
  const fetchFn = countingFetch();

  await withDownload(150, { lookup, fetchFn }, async (download) => {
    await assert.rejects(download({ url: 'http://late.test/file.bin', waitMs: 5_000 }), isTimeout(150));
    assert.equal(lookup.answered, 0, 'the watchdog must win before the lookup answers');
    await waitFor(() => lookup.answered === 1, 2_000);
    assert.equal(lookup.answered, 1, 'the late answer arrived');
    await delay(50);
  });

  assert.equal(fetchFn.calls, 0, 'a late lookup must not start a request');
});

test('web_download: a redirect hop whose lookup hangs or answers late fails TIMEOUT with no second request', TEST_LIMIT, async () => {
  for (const plan of ['hang', { delayMs: 400 }] as const) {
    const lookup = controlledLookup((host) => (host === 'next.test' ? plan : { delayMs: 0 }));
    const fetchFn = countingFetch(() => redirectTo('http://next.test/file.bin'));

    await withDownload(200, { lookup, fetchFn }, async (download) => {
      await assert.rejects(download({ url: 'http://public.test/file.bin', waitMs: 5_000 }), isTimeout(200));
      if (plan !== 'hang') {
        await waitFor(() => lookup.answered === 2, 2_000);
        assert.equal(lookup.answered, 2, 'the late answer arrived');
        await delay(50);
      }
    });

    assert.equal(fetchFn.calls, 1, `plan ${JSON.stringify(plan)}`);
  }
});

test('web_download with the guarded fetch: the watchdog firing during the connect-time lookup leaves no connection', TEST_LIMIT, async () => {
  const spy = await redirectApprovedConnects();
  try {
    // Call 0 is the pre-request check (answers at once); call 1 is the connect-time lookup.
    const lookup = controlledLookup((_host, call) => ({ delayMs: call === 0 ? 0 : 300 }));
    await withDownload(100, { lookup }, async (download) => {
      await assert.rejects(download({ url: `http://late.test:${spy.port}/file.bin`, waitMs: 5_000 }), isTimeout(100));
      await waitFor(() => lookup.answered === 2, 2_000);
      assert.equal(lookup.answered, 2, 'the late answer arrived');
      await delay(100);
    });

    assert.equal(spy.connections(), 0);
  } finally {
    await spy.restore();
  }
});
