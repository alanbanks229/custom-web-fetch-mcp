import test from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';

import {
  createDocumentService,
  truncateAtBlockBoundary,
  type DocumentRequest,
  type DocumentService
} from '../src/services/document.js';
import { isWebFetchError, type WebFetchErrorType } from '../src/services/errors.js';
import { createWebFetchService, tokenizeMarkdownBlocks, type WebFetchRequest } from '../src/services/web-fetch.js';
import { createLogger } from '../src/utils/logger.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

const config = {
  requestTimeoutMs: 5_000,
  maxFetchBytes: 128_000,
  maxRedirects: 3,
  userAgent: 'test-agent',
  defaultOutputChars: 80,
  maxOutputChars: 200
};

const logger = createLogger('error');

function paragraphs(count: number): string {
  return Array.from({ length: count }, (_, index) => `<p>Paragraph ${index + 1} has some ordinary words in it.</p>`).join('\n');
}

const LONG_PAGE = `<!doctype html><html><head><title>Long page</title></head><body><main>
<h1>Long page</h1>
${paragraphs(6)}
<h2>Code</h2>
<pre><code class="language-ts">const alpha = 1;

const beta = 2;
const gamma = 3;</code></pre>
${paragraphs(4)}
</main></body></html>`;

interface Fixture {
  readonly server: Server;
  readonly baseUrl: string;
  readonly hits: string[];
}

async function startFixture(): Promise<Fixture> {
  const hits: string[] = [];
  const { server, baseUrl } = await startHttpServer((req, res) => {
    const path = req.url ?? '/';
    hits.push(path);

    if (path === '/long') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(LONG_PAGE);
      return;
    }

    if (path.startsWith('/markdown/')) {
      const length = Number(path.slice('/markdown/'.length));
      res.writeHead(200, { 'Content-Type': 'text/markdown' }).end(`  \n${'a'.repeat(length)}\n\n  `);
      return;
    }

    if (path === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"a":1}');
      return;
    }

    if (path === '/image') {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from([0x89, 0x50]));
      return;
    }

    if (path === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('x'.repeat(2_000));
      return;
    }

    if (path === '/slow') {
      // Headers and part of the body, then nothing: only an abort or the timeout ends this.
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.write('<html><body><p>start');
      return;
    }

    res.writeHead(404).end();
  });

  return { server, baseUrl, hits };
}

async function stopFixture(fixture: Fixture): Promise<void> {
  fixture.server.closeAllConnections();
  await stopHttpServer(fixture.server);
}

async function expectError(promise: Promise<unknown>, type: WebFetchErrorType): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isWebFetchError(error), `expected a WebFetchError, got ${String(error)}`);
    assert.equal(error.type, type, error.message);
    return error;
  }

  assert.fail(`expected ${type}`);
}

test('document service returns the full document, unpaginated, for a page longer than one web_fetch chunk', async (t) => {
  const fixture = await startFixture();
  t.after(() => stopFixture(fixture));

  const documents = createDocumentService(config, logger, { allowPrivateHosts: true });
  const webFetch = createWebFetchService(config, logger, { allowPrivateHosts: true });

  const document = await documents({ url: `${fixture.baseUrl}/long`, timeoutMs: 2_000 });
  const firstChunk = await webFetch({ url: `${fixture.baseUrl}/long` });

  assert.ok((firstChunk.pagination?.totalChunks ?? 0) > 1);
  assert.ok(document.markdown.length > config.defaultOutputChars);
  assert.equal(document.markdown.length, firstChunk.metadata.markdownChars);
  assert.ok(document.markdown.startsWith('# Long page\n\nParagraph 1 '));
  assert.match(document.markdown, /```ts\nconst alpha = 1;\n\nconst beta = 2;\nconst gamma = 3;\n```/);
  assert.ok(document.markdown.endsWith('Paragraph 4 has some ordinary words in it.'));

  assert.equal(document.requestedUrl, `${fixture.baseUrl}/long`);
  assert.equal(document.finalUrl, `${fixture.baseUrl}/long`);
  assert.equal(document.title, 'Long page');
  assert.equal(document.contentType, 'text/html; charset=utf-8');
  assert.equal(document.contentKind, 'html');
  assert.equal(document.statusCode, 200);
  assert.equal(document.contentBytes, Buffer.byteLength(LONG_PAGE));
  assert.equal(document.truncated, false);
  assert.deepEqual(document.quality, { chars: document.markdown.length, thin: false });
  assert.equal(document.metadata, undefined);
  assert.equal('metadata' in document, false);
});

test('document service passes conversion options through and keeps no cache', async (t) => {
  const fixture = await startFixture();
  t.after(() => stopFixture(fixture));

  const documents = createDocumentService(config, logger, { allowPrivateHosts: true });
  const url = `${fixture.baseUrl}/long`;

  const selected = await documents({ url, timeoutMs: 2_000, selector: 'h2' });
  assert.equal(selected.markdown, '# Long page\n\nCode');

  await documents({ url, timeoutMs: 2_000 });
  assert.deepEqual(
    fixture.hits.filter((hit) => hit === '/long'),
    ['/long', '/long']
  );
});

test('maxMarkdownChars truncates at a block boundary and never cuts inside a block', async (t) => {
  const fixture = await startFixture();
  t.after(() => stopFixture(fixture));

  const documents = createDocumentService(config, logger, { allowPrivateHosts: true });
  const url = `${fixture.baseUrl}/long`;
  const full = await documents({ url, timeoutMs: 2_000 });
  const blocks = tokenizeMarkdownBlocks(full.markdown);
  const codeIndex = blocks.findIndex((block) => block.startsWith('```ts'));
  assert.ok(codeIndex > 0);

  // A limit that ends in the middle of the fenced code block keeps everything before it.
  const beforeCode = blocks.slice(0, codeIndex).join('\n\n');
  const insideCode = beforeCode.length + 2 + Math.floor((blocks[codeIndex]?.length ?? 0) / 2);
  const truncated = await documents({ url, timeoutMs: 2_000, maxMarkdownChars: insideCode });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.markdown, beforeCode);
  assert.ok(full.markdown.startsWith(truncated.markdown));
  assert.ok(truncated.markdown.length <= insideCode);
  assert.deepEqual(truncated.quality, { chars: beforeCode.length, thin: beforeCode.trim().length < 400 });

  // A limit exactly at a block end keeps that block.
  const withCode = blocks.slice(0, codeIndex + 1).join('\n\n');
  const exact = await documents({ url, timeoutMs: 2_000, maxMarkdownChars: withCode.length });
  assert.equal(exact.markdown, withCode);
  assert.equal(exact.truncated, true);

  // At or above the full length nothing changes.
  const same = await documents({ url, timeoutMs: 2_000, maxMarkdownChars: full.markdown.length });
  assert.equal(same.markdown, full.markdown);
  assert.equal(same.truncated, false);

  // Smaller than the first block: nothing is kept (thin), rather than a cut block.
  const tiny = await documents({ url, timeoutMs: 2_000, maxMarkdownChars: 5 });
  assert.equal(tiny.markdown, '');
  assert.equal(tiny.truncated, true);
  assert.deepEqual(tiny.quality, { chars: 0, thin: true });
});

test('truncateAtBlockBoundary keeps whole blocks only', () => {
  const markdown = 'one\n\n## two\nline\n\n```\na\n\nb\n```\n\nfour';
  assert.deepEqual(truncateAtBlockBoundary(markdown, undefined), { markdown, truncated: false });
  assert.deepEqual(truncateAtBlockBoundary(markdown, markdown.length), { markdown, truncated: false });
  assert.deepEqual(truncateAtBlockBoundary(markdown, 3), { markdown: 'one', truncated: true });
  assert.deepEqual(truncateAtBlockBoundary(markdown, 16), { markdown: 'one\n\n## two\nline', truncated: true });
  assert.deepEqual(truncateAtBlockBoundary(markdown, 26), { markdown: 'one\n\n## two\nline', truncated: true });
  assert.deepEqual(truncateAtBlockBoundary(markdown, 29), { markdown: 'one\n\n## two\nline', truncated: true });
  assert.deepEqual(truncateAtBlockBoundary(markdown, 30), {
    markdown: 'one\n\n## two\nline\n\n```\na\n\nb\n```',
    truncated: true
  });
});

test('thin flag: fewer than 400 characters of trimmed Markdown', async (t) => {
  const fixture = await startFixture();
  t.after(() => stopFixture(fixture));

  const documents = createDocumentService(config, logger, { allowPrivateHosts: true });

  const thin = await documents({ url: `${fixture.baseUrl}/markdown/399`, timeoutMs: 2_000 });
  assert.equal(thin.contentKind, 'markdown');
  assert.equal(thin.markdown.length, 399);
  assert.deepEqual(thin.quality, { chars: 399, thin: true });

  const enough = await documents({ url: `${fixture.baseUrl}/markdown/400`, timeoutMs: 2_000 });
  assert.deepEqual(enough.quality, { chars: 400, thin: false });
});

test('abort signal stops the fetch with ABORTED; the timeout still applies when a signal is given', async (t) => {
  const fixture = await startFixture();
  t.after(() => stopFixture(fixture));

  const documents = createDocumentService(config, logger, { allowPrivateHosts: true });
  const url = `${fixture.baseUrl}/slow`;

  // Abort mid-body.
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 100);
  await expectError(documents({ url, timeoutMs: 4_000, signal: controller.signal }), 'ABORTED');
  assert.ok(Date.now() - started < 2_000);

  // Already aborted: no request is made.
  const hitsBefore = fixture.hits.length;
  await expectError(documents({ url, timeoutMs: 4_000, signal: AbortSignal.abort() }), 'ABORTED');
  assert.equal(fixture.hits.length, hitsBefore);

  // A signal that never fires cannot extend the timeout.
  const idle = new AbortController();
  const timedStart = Date.now();
  await expectError(documents({ url, timeoutMs: 200, signal: idle.signal }), 'TIMEOUT');
  assert.ok(Date.now() - timedStart < 2_000);

  // A signal with a later deadline of its own does not extend it either.
  const timedStart2 = Date.now();
  await expectError(documents({ url, timeoutMs: 200, signal: AbortSignal.timeout(10_000) }), 'TIMEOUT');
  assert.ok(Date.now() - timedStart2 < 2_000);
});

test('error types from the fetcher and converter pass through unchanged', async (t) => {
  const fixture = await startFixture();
  t.after(() => stopFixture(fixture));

  const documents = createDocumentService(config, logger, { allowPrivateHosts: true });
  const base = fixture.baseUrl;

  const notFound = await expectError(documents({ url: `${base}/missing`, timeoutMs: 2_000 }), 'HTTP_ERROR');
  assert.equal((notFound as { statusCode?: number }).statusCode, 404);
  assert.equal(notFound.message, 'Upstream responded with HTTP 404 Not Found');

  await expectError(documents({ url: `${base}/image`, timeoutMs: 2_000 }), 'UNSUPPORTED_CONTENT');
  await expectError(documents({ url: 'ftp://example.com/', timeoutMs: 2_000 }), 'INVALID_URL');
  await expectError(documents({ url: `${base}/big`, timeoutMs: 2_000, maxBytes: 1_000 }), 'SIZE_LIMIT');
  await expectError(documents({ url: `${base}/long`, timeoutMs: 2_000, selector: '.nothing' }), 'SELECTOR_NOT_FOUND');

  const parse = await expectError(documents({ url: `${base}/json`, timeoutMs: 2_000, selector: 'main' }), 'PARSE_ERROR');
  assert.equal(parse.message, 'Selectors are only supported for HTML content');
});

test('no request field can permit private hosts or exceed the configured limits', async (t) => {
  const fixture = await startFixture();
  t.after(() => stopFixture(fixture));

  const guarded = createDocumentService(config, logger);
  const url = `${fixture.baseUrl}/long`;

  await expectError(guarded({ url, timeoutMs: 2_000 }), 'UNSAFE_URL');

  const smuggled = {
    url,
    timeoutMs: 2_000,
    allowPrivateHosts: true,
    fetchFn: fetch,
    lookup: () => undefined
  } as unknown as DocumentRequest;
  await expectError(guarded(smuggled), 'UNSAFE_URL');
  assert.deepEqual(fixture.hits, []);

  const open = createDocumentService(config, logger, { allowPrivateHosts: true });
  for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, config.requestTimeoutMs + 1]) {
    const error = await expectError(open({ url, timeoutMs }), 'PARSE_ERROR');
    assert.equal(error.message, `timeoutMs must be an integer between 1 and ${config.requestTimeoutMs}`);
  }

  for (const maxBytes of [0, config.maxFetchBytes + 1, 2.5]) {
    await expectError(open({ url, timeoutMs: 2_000, maxBytes }), 'PARSE_ERROR');
  }

  for (const maxMarkdownChars of [0, -5, 1.5]) {
    await expectError(open({ url, timeoutMs: 2_000, maxMarkdownChars }), 'PARSE_ERROR');
  }

  assert.deepEqual(fixture.hits, []);
});

test('web_fetch calls the document service with the caller conversion options and no search-only flags', async () => {
  const calls: DocumentRequest[] = [];
  const documentService: DocumentService = async (request) => {
    calls.push(request);
    return {
      requestedUrl: request.url,
      finalUrl: 'https://example.com/final',
      title: 'Title',
      markdown: 'Body text',
      contentType: 'text/html',
      contentKind: 'html',
      statusCode: 200,
      fetchedAt: '2026-01-01T00:00:00.000Z',
      contentBytes: 42,
      truncated: false,
      quality: { chars: 9, thin: true }
    };
  };

  const webFetch = createWebFetchService(config, logger, { documentService });
  const request = {
    url: 'https://example.com/page',
    selector: 'main',
    extractMain: false,
    includeLinks: false,
    includeImages: true,
    maxMarkdownChars: 3,
    extractMetadata: true,
    flattenLayoutTables: true,
    maxBytes: 1,
    allowPrivateHosts: true
  } as WebFetchRequest;

  const result = await webFetch(request);
  assert.deepEqual(calls, [
    {
      url: 'https://example.com/page',
      timeoutMs: config.requestTimeoutMs,
      selector: 'main',
      extractMain: false,
      includeLinks: false,
      includeImages: true
    }
  ]);
  assert.equal(result.markdown, 'Body text');
  assert.deepEqual(result.metadata, {
    url: 'https://example.com/page',
    finalUrl: 'https://example.com/final',
    statusCode: 200,
    contentType: 'text/html',
    contentKind: 'html',
    title: 'Title',
    fetchedAt: '2026-01-01T00:00:00.000Z',
    contentBytes: 42,
    markdownChars: 9,
    estimatedTokens: 3
  });
});

test('document service passes extractMetadata and flattenLayoutTables to the converter', async (t) => {
  const html = `<!doctype html><html><head><title>Board</title>
    <script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2024-04-04","dateModified":"2024-04-05T06:07:08Z"}</script>
    <link rel="canonical" href="/canonical"></head>
    <body><main><h1>Board</h1><table><tr><td>1.</td><td>First</td></tr><tr><td></td><td>Second</td></tr></table></main></body></html>`;
  const { server, baseUrl } = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  });
  t.after(() => stopHttpServer(server));

  const documents = createDocumentService(config, logger, { allowPrivateHosts: true });
  const url = `${baseUrl}/page`;

  const plain = await documents({ url, timeoutMs: 2_000 });
  assert.equal('metadata' in plain, false);
  assert.match(plain.markdown, /<table>/);

  const search = await documents({ url, timeoutMs: 2_000, extractMetadata: true, flattenLayoutTables: true });
  assert.deepEqual(search.metadata, {
    publishedAt: '2024-04-04',
    dateSource: 'json-ld',
    modifiedAt: '2024-04-05T06:07:08.000Z',
    canonicalUrl: `${baseUrl}/canonical`
  });
  assert.equal(search.markdown, '# Board\n\n1\\. | First\n\nSecond');
  assert.deepEqual(search.quality, { chars: search.markdown.length, thin: true });

  const metadataOnly = await documents({ url, timeoutMs: 2_000, extractMetadata: true });
  assert.equal(metadataOnly.markdown, plain.markdown);
  assert.equal(metadataOnly.metadata?.dateSource, 'json-ld');

  const flattenOnly = await documents({ url, timeoutMs: 2_000, flattenLayoutTables: true });
  assert.equal(flattenOnly.markdown, search.markdown);
  assert.equal('metadata' in flattenOnly, false);
});
