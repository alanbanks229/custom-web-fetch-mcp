import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createDownloadService, sanitizeFilename, type DownloadOutcome } from '../src/services/downloader.js';
import { WebFetchError } from '../src/services/errors.js';
import { createResourceStore } from '../src/services/resource-store.js';
import { createLogger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

function tempDir(): string {
  return path.join(os.tmpdir(), `web-fetch-mcp-download-${randomUUID()}`);
}

function downloadConfig(overrides: Record<string, unknown> = {}) {
  return {
    requestTimeoutMs: 5_000,
    maxDownloadBytes: 1_000_000,
    maxRedirects: 3,
    userAgent: 'test-agent',
    hfToken: undefined,
    ...overrides
  } as any;
}

function makeStore(directory: string, maxBytes = 1_000_000) {
  return createResourceStore({ directory, ttlMs: 60_000, maxBytes });
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function completed(outcome: DownloadOutcome) {
  assert.equal(outcome.state, 'complete');
  return (outcome as Extract<DownloadOutcome, { state: 'complete' }>).resource;
}

async function tempFileBytes(directory: string): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(directory);
  } catch {
    return 0;
  }

  const temp = entries.find((entry) => entry.startsWith('.tmp-'));
  if (!temp) {
    return 0;
  }

  try {
    return (await fs.stat(path.join(directory, temp))).size;
  } catch {
    return 0;
  }
}

async function entriesOf(directory: string): Promise<string[]> {
  try {
    return await fs.readdir(directory);
  } catch {
    return [];
  }
}

test('download streams binary to disk while upstream is still sending', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  // 0xf8+ is never valid UTF-8, so any text decoding along the way would corrupt it.
  const chunks = Array.from({ length: 6 }, (_, index) => Buffer.alloc(64 * 1024, 0xf8 + index));
  const payload = Buffer.concat(chunks);
  let bytesOnDiskBeforeLastChunk = 0;
  let next = 0;

  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (next === chunks.length - 1) {
            // A buffer-then-write implementation can't touch disk until the
            // body ends, and the body can't end until this pull returns.
            const deadline = Date.now() + 2_000;
            while (bytesOnDiskBeforeLastChunk === 0 && Date.now() < deadline) {
              bytesOnDiskBeforeLastChunk = await tempFileBytes(directory);
              await delay(5);
            }
          }

          if (next === chunks.length) {
            controller.close();
            return;
          }

          controller.enqueue(new Uint8Array(chunks[next]!));
          next += 1;
        }
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="weights.safetensors"'
        }
      }
    )) as typeof fetch;

  const download = createDownloadService(downloadConfig(), createLogger('error'), store, {
    allowPrivateHosts: true,
    fetchFn
  });

  try {
    const resource = completed(await download({ url: 'https://example.com/blob/abc', waitMs: 5_000 }));

    assert.ok(bytesOnDiskBeforeLastChunk > 0, 'bytes must reach disk before the upstream finishes');
    assert.equal(resource.sha256, sha256(payload));
    assert.equal(resource.size, payload.byteLength);
    assert.equal(resource.contentType, 'application/octet-stream');
    assert.equal(resource.filename, 'weights.safetensors');
    assert.deepEqual(await fs.readFile(path.join(directory, `${resource.resourceId}.bin`)), payload);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('download enforces the size limit mid-stream and leaves no partial file behind', async () => {
  const directory = tempDir();
  const store = makeStore(directory, 16);
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let index = 0; index < 4; index += 1) {
            controller.enqueue(new Uint8Array(16).fill(index));
          }

          controller.close();
        }
      }),
      { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }
    )) as typeof fetch;

  const download = createDownloadService(downloadConfig({ maxDownloadBytes: 16 }), createLogger('error'), store, {
    allowPrivateHosts: true,
    fetchFn
  });

  try {
    await assert.rejects(
      () => download({ url: 'https://example.com/model.bin', waitMs: 5_000 }),
      (error) => error instanceof WebFetchError && error.type === 'SIZE_LIMIT'
    );

    assert.deepEqual(await entriesOf(directory), [], 'a rejected download must not leave a partial file');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('download rejects an oversized Content-Length before reading the body', async () => {
  const directory = tempDir();
  const store = makeStore(directory, 16);
  let bodyRead = false;
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyRead = true;
            controller.close();
          }
        },
        { highWaterMark: 0 }
      ),
      { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '64' } }
    )) as typeof fetch;

  const download = createDownloadService(downloadConfig({ maxDownloadBytes: 16 }), createLogger('error'), store, {
    allowPrivateHosts: true,
    fetchFn
  });

  try {
    await assert.rejects(
      () => download({ url: 'https://example.com/model.bin', waitMs: 5_000 }),
      (error) => error instanceof WebFetchError && error.type === 'SIZE_LIMIT' && /MAX_DOWNLOAD_BYTES/.test(error.message)
    );

    assert.equal(bodyRead, false);
    assert.deepEqual(await entriesOf(directory), []);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a long download keeps running across calls and is collected without refetching', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const half = Buffer.alloc(32 * 1024, 7);
  let hits = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });

  const { server, baseUrl } = await startHttpServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(half.byteLength * 2) });
    res.write(half);
    void released.then(() => res.end(half));
  });

  const download = createDownloadService(downloadConfig(), createLogger('error'), store, { allowPrivateHosts: true });
  const url = `${baseUrl}/org/repo/resolve/main/model.gguf`;

  try {
    let progress: DownloadOutcome = await download({ url, waitMs: 20 });
    for (let attempt = 0; attempt < 100 && progress.state === 'downloading' && progress.progress.bytesReceived === 0; attempt += 1) {
      progress = await download({ url, waitMs: 20 });
    }

    assert.equal(progress.state, 'downloading');
    if (progress.state === 'downloading') {
      assert.ok(progress.progress.bytesReceived > 0);
      assert.equal(progress.progress.totalBytes, half.byteLength * 2);
      assert.match(progress.progress.startedAt, /^\d{4}-\d{2}-\d{2}T/);
    }

    release();
    const resource = completed(await download({ url, waitMs: 5_000 }));
    assert.equal(resource.size, half.byteLength * 2);
    assert.equal(resource.filename, 'model.gguf');

    const again = completed(await download({ url, waitMs: 0 }));
    assert.equal(again.resourceId, resource.resourceId);
    assert.equal(hits, 1, 'a finished job is reused, not fetched again');
  } finally {
    release();
    await stopHttpServer(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a failed download is reported once and the next call retries upstream', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  let hits = 0;
  const { server, baseUrl } = await startHttpServer((_req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(500, { 'Content-Type': 'text/plain' }).end('boom');
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('weights');
  });

  const download = createDownloadService(downloadConfig(), createLogger('error'), store, { allowPrivateHosts: true });
  const url = `${baseUrl}/model.bin`;

  try {
    // Started without waiting, so the failure lands while nobody is listening.
    await download({ url, waitMs: 0 });
    await assert.rejects(
      () => download({ url, waitMs: 5_000 }),
      (error) => error instanceof WebFetchError && error.type === 'HTTP_ERROR' && error.statusCode === 500
    );
    assert.equal(hits, 1);

    const resource = completed(await download({ url, waitMs: 5_000 }));
    assert.equal(resource.size, Buffer.byteLength('weights'));
    assert.equal(hits, 2);
  } finally {
    await stopHttpServer(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('download aborts a stalled transfer and cleans up its temp file', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const { server, baseUrl } = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '1024' });
    res.write(Buffer.alloc(512));
  });

  const download = createDownloadService(downloadConfig({ requestTimeoutMs: 200 }), createLogger('error'), store, {
    allowPrivateHosts: true
  });

  try {
    await assert.rejects(
      () => download({ url: `${baseUrl}/model.bin`, waitMs: 5_000 }),
      (error) => error instanceof WebFetchError && error.type === 'TIMEOUT' && /stalled/.test(error.message)
    );

    assert.deepEqual(await entriesOf(directory), []);
  } finally {
    server.closeAllConnections();
    await stopHttpServer(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('download revalidates every redirect hop against SSRF rules', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data' } });
  }) as typeof fetch;

  const download = createDownloadService(downloadConfig(), createLogger('error'), store, { fetchFn });

  try {
    await assert.rejects(
      () => download({ url: 'http://93.184.216.34/model.bin', waitMs: 5_000 }),
      (error) => error instanceof WebFetchError && error.type === 'UNSAFE_URL'
    );
    assert.deepEqual(calls, ['http://93.184.216.34/model.bin'], 'the private redirect target must never be fetched');

    await assert.rejects(
      () => download({ url: 'http://127.0.0.1:9/model.bin', waitMs: 5_000 }),
      (error) => error instanceof WebFetchError && error.type === 'UNSAFE_URL'
    );
    assert.equal(calls.length, 1);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('caller headers reach the requested origin but are dropped on a cross-origin redirect', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const seen: Record<string, string | undefined> = {};

  const { server: cdn, baseUrl: cdnUrl } = await startHttpServer((req, res) => {
    seen.cdn = req.headers.authorization;
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('weights');
  });

  const { server: origin, baseUrl: originUrl } = await startHttpServer((req, res) => {
    if (req.url === '/org/repo/resolve/main/model.bin') {
      seen.origin = req.headers.authorization;
      res.writeHead(302, { Location: '/api/resolve-cache/model.bin' }).end();
      return;
    }

    seen.sameOriginHop = req.headers.authorization;
    res.writeHead(302, { Location: `${cdnUrl}/xet/0123abcd` }).end();
  });

  const download = createDownloadService(downloadConfig(), createLogger('error'), store, { allowPrivateHosts: true });

  try {
    const resource = completed(
      await download({
        url: `${originUrl}/org/repo/resolve/main/model.bin`,
        headers: { Authorization: 'Bearer caller-secret' },
        waitMs: 5_000
      })
    );

    assert.equal(seen.origin, 'Bearer caller-secret');
    assert.equal(seen.sameOriginHop, 'Bearer caller-secret');
    assert.equal(seen.cdn, undefined, 'credentials must not follow a redirect to another origin');
    assert.equal(resource.filename, 'model.bin');
    assert.equal(resource.finalUrl, `${cdnUrl}/xet/0123abcd`);
  } finally {
    await Promise.all([stopHttpServer(origin), stopHttpServer(cdn)]);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('HF_TOKEN is only ever sent to Hugging Face hosts, and a caller token wins', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const seen: Array<string | null> = [];
  const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get('authorization'));
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const download = createDownloadService(downloadConfig({ hfToken: 'hf_server' }), createLogger('error'), store, {
    allowPrivateHosts: true,
    fetchFn
  });

  try {
    await download({ url: 'https://huggingface.co/org/repo/resolve/main/config.json', waitMs: 5_000 });
    await download({ url: 'https://example.com/config.json', waitMs: 5_000 });
    await download({ url: 'https://huggingface.co.evil.example/config.json', waitMs: 5_000 });
    await download({
      url: 'https://hf.co/org/repo/resolve/main/config.json',
      headers: { authorization: 'Bearer hf_caller' },
      waitMs: 5_000
    });

    assert.deepEqual(seen, ['Bearer hf_server', null, null, 'Bearer hf_caller']);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a 401 from Hugging Face points at gated-repo access', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const fetchFn = (async () => new Response('Access to model is restricted', { status: 401 })) as typeof fetch;
  const download = createDownloadService(downloadConfig(), createLogger('error'), store, {
    allowPrivateHosts: true,
    fetchFn
  });

  try {
    await assert.rejects(
      () => download({ url: 'https://huggingface.co/org/gated/resolve/main/model.safetensors', waitMs: 5_000 }),
      (error) =>
        error instanceof WebFetchError &&
        error.type === 'HTTP_ERROR' &&
        error.statusCode === 401 &&
        /gated/.test(error.details ?? '') &&
        /HF_TOKEN/.test(error.details ?? '')
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('download rejects unsafe or malformed request headers', async () => {
  const download = createDownloadService(downloadConfig(), createLogger('error'), makeStore(tempDir()), {
    allowPrivateHosts: true,
    fetchFn: (async () => {
      throw new Error('must not fetch');
    }) as typeof fetch
  });

  for (const headers of [{ Host: 'internal.example' }, { 'bad name': 'x' }, { 'X-Test': 'a\r\nInjected: 1' }]) {
    await assert.rejects(
      () => download({ url: 'https://example.com/model.bin', headers, waitMs: 5_000 }),
      (error) => error instanceof WebFetchError && error.type === 'PARSE_ERROR',
      JSON.stringify(headers)
    );
  }
});

test('download leaves the filename unset when nothing usable is offered', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  // A byte body, unlike a string one, gets no implicit Content-Type.
  const fetchFn = (async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'Content-Disposition': 'attachment; filename="../.."' }
    })) as typeof fetch;
  const download = createDownloadService(downloadConfig(), createLogger('error'), store, {
    allowPrivateHosts: true,
    fetchFn
  });

  try {
    const resource = completed(await download({ url: 'https://example.com/', waitMs: 5_000 }));
    assert.equal(resource.filename, undefined);
    assert.equal(resource.contentType, 'application/octet-stream');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('download takes the filename from an RFC 5987 Content-Disposition with a trailing semicolon', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const fetchFn = (async () =>
    new Response('bytes', {
      status: 200,
      headers: {
        'Content-Disposition':
          "inline; filename*=UTF-8''model-00001-of-00002.safetensors; filename=\"model-00001-of-00002.safetensors\";"
      }
    })) as typeof fetch;
  const download = createDownloadService(downloadConfig(), createLogger('error'), store, {
    allowPrivateHosts: true,
    fetchFn
  });

  try {
    const resource = completed(await download({ url: 'https://cdn.example/blob/3f2a', waitMs: 5_000 }));
    assert.equal(resource.filename, 'model-00001-of-00002.safetensors');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('sanitizeFilename defeats traversal, flag injection, and shell metacharacters', () => {
  const cases: Array<[string, string | undefined]> = [
    ['model.safetensors', 'model.safetensors'],
    ['../../etc/passwd', 'passwd'],
    ['..\\..\\Windows\\x.bin', 'x.bin'],
    ['%2e%2e%2fsecret', 'secret'],
    ['..', undefined],
    ['...', undefined],
    ['', undefined],
    ['/', undefined],
    ['-rf.gguf', 'rf.gguf'],
    ['.bashrc', 'bashrc'],
    ['$(rm -rf ~).bin', '_rm_-rf_.bin'],
    ['a"b`c;d|e&f.bin', 'a_b_c_d_e_f.bin'],
    ['%E2%9C%93 weights.bin', '_weights.bin']
  ];

  for (const [raw, expected] of cases) {
    assert.equal(sanitizeFilename(raw), expected, JSON.stringify(raw));
  }

  assert.equal(sanitizeFilename('x'.repeat(500))?.length, 200);
});
