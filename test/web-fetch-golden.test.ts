import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { isWebFetchError } from '../src/services/errors.js';
import { createWebFetchService, type WebFetchRequest } from '../src/services/web-fetch.js';
import type { Logger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

// Golden files for web_fetch (M3-T1). The expectations were generated once from the code
// before the document-service refactor and reviewed by eye. If this test fails after a
// change to web_fetch, the change is wrong: fix the code, never regenerate the expectations.

const GOLDEN_DIR = fileURLToPath(new URL('./fixtures/search/golden/', import.meta.url));

// Expectations store the fixture server's origin as this placeholder. It has the same length
// as `http://127.0.0.1:<5-digit port>`, so character counts and chunk boundaries are exact.
const ORIGIN_PLACEHOLDER = 'http://127.0.0.1:{PRT}';

const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json'
};

interface GoldenCase {
  readonly name: string;
  readonly fixture: string;
  readonly request?: Omit<WebFetchRequest, 'url'>;
}

const CASES: readonly GoldenCase[] = [
  { name: '01-article', fixture: '01-article.html' },
  { name: '01-article.chunk1', fixture: '01-article.html', request: { chunk: 1, chunkSize: 400 } },
  { name: '02-docs-table', fixture: '02-docs-table.html' },
  { name: '02-docs-table.selector', fixture: '02-docs-table.html', request: { selector: 'table' } },
  { name: '03-layout-table', fixture: '03-layout-table.html' },
  { name: '04-main-nav', fixture: '04-main-nav.html' },
  { name: '04-main-nav.no-extract', fixture: '04-main-nav.html', request: { extractMain: false } },
  { name: '05-relative-links', fixture: '05-relative-links.html' },
  { name: '05-relative-links.no-links', fixture: '05-relative-links.html', request: { includeLinks: false } },
  { name: '05-relative-links.images', fixture: '05-relative-links.html', request: { includeImages: true } },
  { name: '06-plain', fixture: '06-plain.txt' },
  { name: '07-data', fixture: '07-data.json' },
  { name: '08-jsonld', fixture: '08-jsonld.html' }
];

interface ErrorCase {
  readonly name: string;
  readonly path: string;
  readonly request?: Omit<WebFetchRequest, 'url'>;
  /** Use a service without the test-only private-host seam. */
  readonly guarded?: boolean;
}

const ERROR_CASES: readonly ErrorCase[] = [
  { name: 'http-404', path: '/missing' },
  { name: 'unsupported-content', path: '/image.png' },
  { name: 'selector-not-found', path: '/01-article.html', request: { selector: '.does-not-exist' } },
  { name: 'invalid-selector', path: '/01-article.html', request: { selector: '[[' } },
  { name: 'selector-on-json', path: '/07-data.json', request: { selector: 'main' } },
  { name: 'chunk-out-of-range', path: '/01-article.html', request: { chunk: 5 } },
  { name: 'bad-chunk-size', path: '/01-article.html', request: { chunkSize: 0 } },
  { name: 'bad-timeout', path: '/01-article.html', request: { timeoutMs: 0 } },
  { name: 'unsafe-private-host', path: '/01-article.html', guarded: true }
];

function goldenConfig(): Parameters<typeof createWebFetchService>[0] {
  return {
    requestTimeoutMs: 5_000,
    maxFetchBytes: 10 * 1024 * 1024,
    maxRedirects: 5,
    defaultOutputChars: 15_000,
    maxOutputChars: 50_000,
    userAgent: 'golden-test-agent'
  };
}

interface LogEntry {
  readonly level: string;
  readonly message: string;
  readonly meta: unknown;
}

function createRecordingLogger(entries: LogEntry[]): Logger {
  const record = (level: string) => (message: string, meta?: unknown) => {
    entries.push({ level, message, meta });
  };

  return { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
}

/** JSON with key order kept and `undefined` values made visible, so a dropped or added key shows up. */
function serialize(value: unknown, origin: string): string {
  const text = JSON.stringify(value, (_key, item: unknown) => (item === undefined ? '[undefined]' : item), 2);
  return `${text.replaceAll(origin, ORIGIN_PLACEHOLDER)}\n`;
}

function readGolden(file: string): string {
  return readFileSync(`${GOLDEN_DIR}${file}`, 'utf8');
}

async function startFixtureServer() {
  const started = await startHttpServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    if (path === '/image.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }

    const name = path.slice(1);
    const extension = name.split('.').pop() ?? '';
    const contentType = CONTENT_TYPES[extension];
    if (!/^0\d-[a-z-]+\.(html|txt|json)$/.test(name) || !contentType) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }

    res.writeHead(200, { 'Content-Type': contentType }).end(readFileSync(`${GOLDEN_DIR}${name}`));
  });

  assert.match(started.baseUrl, /^http:\/\/127\.0\.0\.1:\d{5}$/, 'the placeholder assumes a 5-digit port');
  return started;
}

test('web_fetch golden files: markdown, metadata, pagination and log lines are unchanged', async (t) => {
  const { server, baseUrl } = await startFixtureServer();
  t.after(() => stopHttpServer(server));

  for (const goldenCase of CASES) {
    await t.test(goldenCase.name, async () => {
      const logs: LogEntry[] = [];
      const service = createWebFetchService(goldenConfig(), createRecordingLogger(logs), { allowPrivateHosts: true });
      const before = Date.now();
      const result = await service({ url: `${baseUrl}/${goldenCase.fixture}`, ...goldenCase.request });
      const after = Date.now();

      const fetchedAt = Date.parse(result.metadata.fetchedAt);
      assert.equal(new Date(fetchedAt).toISOString(), result.metadata.fetchedAt);
      assert.ok(fetchedAt >= before - 1 && fetchedAt <= after + 1);

      const snapshot = {
        fixture: goldenCase.fixture,
        request: goldenCase.request ?? {},
        metadata: { ...result.metadata, fetchedAt: '<fetchedAt>' },
        pagination: result.pagination,
        resultKeys: Object.keys(result),
        logs
      };

      const expectedMarkdown = readGolden(`${goldenCase.name}.expected.md`).replaceAll(ORIGIN_PLACEHOLDER, baseUrl);
      assert.equal(result.markdown, expectedMarkdown);
      assert.equal(serialize(snapshot, baseUrl), readGolden(`${goldenCase.name}.expected.json`));
    });
  }
});

test('web_fetch golden files: error types, messages and log lines are unchanged', async (t) => {
  const { server, baseUrl } = await startFixtureServer();
  t.after(() => stopHttpServer(server));

  const outcomes: unknown[] = [];
  for (const errorCase of ERROR_CASES) {
    const logs: LogEntry[] = [];
    const service = createWebFetchService(
      goldenConfig(),
      createRecordingLogger(logs),
      errorCase.guarded ? {} : { allowPrivateHosts: true }
    );

    let caught: unknown;
    try {
      await service({ url: `${baseUrl}${errorCase.path}`, ...errorCase.request });
    } catch (error) {
      caught = error;
    }

    assert.ok(isWebFetchError(caught), `${errorCase.name} should throw a WebFetchError`);
    outcomes.push({
      name: errorCase.name,
      path: errorCase.path,
      request: errorCase.request ?? {},
      error: {
        name: caught.name,
        type: caught.type,
        message: caught.message,
        statusCode: caught.statusCode,
        details: caught.details
      },
      logs
    });
  }

  assert.equal(serialize(outcomes, baseUrl), readGolden('errors.expected.json'));
});
