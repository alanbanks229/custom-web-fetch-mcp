import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { WebFetchError } from '../src/services/errors.js';
import { createResourceReadService } from '../src/services/resource-read.js';
import { createResourceStore } from '../src/services/resource-store.js';
import { createLogger } from '../src/utils/logger.js';

function tempDir(): string {
  return path.join(os.tmpdir(), `web-fetch-mcp-store-${randomUUID()}`);
}

function makeStore(directory: string, overrides: { ttlMs?: number; maxBytes?: number } = {}) {
  return createResourceStore({
    directory,
    ttlMs: overrides.ttlMs ?? 60_000,
    maxBytes: overrides.maxBytes ?? 1_000_000
  });
}

function storeInput(overrides: Record<string, unknown> = {}) {
  return {
    contentType: 'application/json',
    finalUrl: 'https://example.com/api.json',
    status: 200,
    ...overrides
  } as any;
}

test('store addresses resources by sha256 and dedupes identical bytes', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const payload = '{"a":1}';
  const expected = createHash('sha256').update(payload).digest('hex');

  try {
    const first = await store.store(Readable.from([Buffer.from(payload)]), storeInput());
    const second = await store.store(
      Readable.from([Buffer.from(payload)]),
      storeInput({ finalUrl: 'https://elsewhere.example/copy.json' })
    );

    assert.equal(first.resourceId, expected);
    assert.equal(first.sha256, expected);
    assert.equal(second.resourceId, first.resourceId);
    assert.equal(second.finalUrl, 'https://elsewhere.example/copy.json');
    assert.equal(first.size, Buffer.byteLength(payload));

    const entries = await fs.readdir(directory);
    assert.deepEqual(entries.sort(), [`${expected}.bin`, `${expected}.meta.json`]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('store rejects a resourceId that is not a sha256 digest before touching disk', async () => {
  const directory = tempDir();
  const store = makeStore(directory);

  for (const candidate of ['../../etc/passwd', 'not-a-hash', '../' + 'a'.repeat(62)]) {
    await assert.rejects(
      () => store.getMetadata(candidate),
      (error) => error instanceof WebFetchError && error.type === 'PARSE_ERROR',
      `${candidate} must be rejected`
    );
  }
});

test('store enforces the download size limit and leaves no temp file behind', async () => {
  const directory = tempDir();
  const store = makeStore(directory, { maxBytes: 16 });

  try {
    await assert.rejects(
      () => store.store(Readable.from([Buffer.alloc(64)]), storeInput()),
      (error) => error instanceof WebFetchError && error.type === 'SIZE_LIMIT'
    );

    const entries = await fs.readdir(directory);
    assert.deepEqual(entries, [], 'a rejected download must not leave a partial file');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('sweep removes expired resources and keeps live ones', async () => {
  const directory = tempDir();
  const store = makeStore(directory);

  try {
    const live = await store.store(Readable.from([Buffer.from('fresh')]), storeInput());

    // Written by hand rather than via a short TTL: store() sweeps
    // opportunistically, so a racing entry would be collected before the
    // explicit sweep under test ever runs.
    const staleId = 'a'.repeat(64);
    await fs.writeFile(path.join(directory, `${staleId}.bin`), 'stale');
    await fs.writeFile(
      path.join(directory, `${staleId}.meta.json`),
      JSON.stringify({ resourceId: staleId, expiresAt: new Date(Date.now() - 1_000).toISOString() })
    );

    assert.equal(await store.sweep(), 1);

    const entries = await fs.readdir(directory);
    assert.deepEqual(entries.sort(), [`${live.resourceId}.bin`, `${live.resourceId}.meta.json`]);
    assert.equal((await store.getMetadata(live.resourceId)).resourceId, live.resourceId);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('an expired resource is reported as gone even before it is swept', async () => {
  const directory = tempDir();
  const store = makeStore(directory);

  try {
    const stored = await store.store(Readable.from([Buffer.from('stale')]), storeInput());
    const metaPath = path.join(directory, `${stored.resourceId}.meta.json`);
    const metadata = JSON.parse(await fs.readFile(metaPath, 'utf-8'));
    await fs.writeFile(metaPath, JSON.stringify({ ...metadata, expiresAt: new Date(Date.now() - 1).toISOString() }));

    await assert.rejects(
      () => store.getMetadata(stored.resourceId),
      (error) => error instanceof WebFetchError && error.type === 'RESOURCE_NOT_FOUND'
    );

    assert.deepEqual(await fs.readdir(directory), [], 'a read of an expired resource also evicts it');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('resource read supports pointers, chunking, and binary byte ranges', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const read = createResourceReadService({ defaultOutputChars: 40, maxOutputChars: 200 }, createLogger('error'), store);

  try {
    const payload = JSON.stringify({ models: { anthropic: { id: 'opus' } }, filler: 'x'.repeat(200) });
    const stored = await store.store(Readable.from([Buffer.from(payload)]), storeInput());

    const pointer = await read({ resourceId: stored.resourceId, jsonPointer: '/models/anthropic' });
    assert.deepEqual(JSON.parse(pointer.content), { id: 'opus' });

    const totalChunks = (await read({ resourceId: stored.resourceId })).pagination?.totalChunks ?? 1;
    assert.ok(totalChunks > 1);

    const parts: string[] = [];
    for (let index = 0; index < totalChunks; index += 1) {
      parts.push((await read({ resourceId: stored.resourceId, chunk: index })).content);
    }

    assert.equal(parts.join(''), payload);

    const range = await read({ resourceId: stored.resourceId, offset: 0, length: 4, encoding: 'base64' });
    assert.equal(Buffer.from(range.content, 'base64').toString('utf-8'), payload.slice(0, 4));
    assert.equal(range.range?.hasMore, true);
    assert.equal(range.range?.totalSize, Buffer.byteLength(payload));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('resource read refuses incoherent and binary-unsafe requests', async () => {
  const directory = tempDir();
  const store = makeStore(directory);
  const read = createResourceReadService({ defaultOutputChars: 40, maxOutputChars: 200 }, createLogger('error'), store);

  try {
    const json = await store.store(Readable.from([Buffer.from('{"a":1}')]), storeInput());
    const binary = await store.store(
      Readable.from([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe])]),
      storeInput({ contentType: 'image/png' })
    );

    await assert.rejects(
      () => read({ resourceId: json.resourceId, jsonPointer: '/a', offset: 0 }),
      (error) => error instanceof WebFetchError && error.type === 'PARSE_ERROR'
    );

    await assert.rejects(
      () => read({ resourceId: json.resourceId, chunk: 0, offset: 0 }),
      (error) => error instanceof WebFetchError && error.type === 'PARSE_ERROR'
    );

    // Binary must not come back as U+FFFD soup.
    await assert.rejects(
      () => read({ resourceId: binary.resourceId }),
      (error) => error instanceof WebFetchError && error.type === 'PARSE_ERROR'
    );

    const range = await read({ resourceId: binary.resourceId, offset: 0, length: 6, encoding: 'base64' });
    assert.deepEqual([...Buffer.from(range.content, 'base64')], [0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]);

    await assert.rejects(
      () => read({ resourceId: 'f'.repeat(64) }),
      (error) => error instanceof WebFetchError && error.type === 'RESOURCE_NOT_FOUND'
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('sweep removes orphaned temp files older than the TTL and keeps live ones', async () => {
  const directory = tempDir();
  const store = makeStore(directory, { ttlMs: 60_000 });

  try {
    await fs.mkdir(directory, { recursive: true });
    const orphan = path.join(directory, '.tmp-orphan');
    const live = path.join(directory, '.tmp-live');
    await fs.writeFile(orphan, 'partial');
    await fs.writeFile(live, 'partial');
    const longAgo = new Date(Date.now() - 120_000);
    await fs.utimes(orphan, longAgo, longAgo);

    assert.equal(await store.sweep(), 1);
    assert.deepEqual(await fs.readdir(directory), ['.tmp-live']);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
