import test from 'node:test';
import assert from 'node:assert/strict';

import { convertToMarkdown } from '../src/services/converter.js';
import { WebFetchError } from '../src/services/errors.js';
import { fetchUrl } from '../src/services/fetcher.js';
import { startHttpServer, stopHttpServer } from './helpers.js';

test('fetchUrl follows redirects and converter emits readable markdown', async () => {
  const { server, baseUrl } = await startHttpServer((req, res) => {
    switch (req.url) {
      case '/redirect':
        res.writeHead(302, { Location: '/page' }).end();
        break;
      case '/page':
        res
          .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end(`<!doctype html>
            <html>
              <head>
                <title>Test Page</title>
              </head>
              <body>
                <nav><a href="/home">Home</a></nav>
                <main>
                  <h1>Article Heading</h1>
                  <p>Hello <a href="/docs/getting-started">docs link</a>.</p>
                  <pre><code class="language-ts">console.log('hello');</code></pre>
                </main>
                <script>window.shouldNotAppear = true;</script>
              </body>
            </html>`);
        break;
      default:
        res.writeHead(404).end();
        break;
    }
  });

  try {
    const fetched = await fetchUrl(`${baseUrl}/redirect`, {
      timeoutMs: 5_000,
      maxBytes: 128_000,
      maxRedirects: 3,
      userAgent: 'test-agent',
      allowPrivateHosts: true
    });

    assert.equal(fetched.finalUrl, `${baseUrl}/page`);
    assert.equal(fetched.kind, 'html');

    const converted = convertToMarkdown(fetched);
    assert.match(converted.markdown, /^# Test Page/m);
    assert.match(converted.markdown, /\[docs link\]\(http:\/\/127\.0\.0\.1:\d+\/docs\/getting-started\)/);
    assert.match(converted.markdown, /```ts\nconsole\.log\('hello'\);\n```/);
    assert.doesNotMatch(converted.markdown, /Home/);
    assert.doesNotMatch(converted.markdown, /shouldNotAppear/);
  } finally {
    await stopHttpServer(server);
  }
});

test('fetchUrl rejects unsupported content types', async () => {
  const { server, baseUrl } = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/pdf' }).end('%PDF-1.7');
  });

  try {
    await assert.rejects(
      () =>
        fetchUrl(baseUrl, {
          timeoutMs: 5_000,
          maxBytes: 64_000,
          maxRedirects: 0,
          userAgent: 'test-agent',
          allowPrivateHosts: true
        }),
      (error) => error instanceof WebFetchError && error.type === 'UNSUPPORTED_CONTENT'
    );
  } finally {
    await stopHttpServer(server);
  }
});

test('fetchUrl enforces the maximum response size', async () => {
  const { server, baseUrl } = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('x'.repeat(2_000));
  });

  try {
    await assert.rejects(
      () =>
        fetchUrl(baseUrl, {
          timeoutMs: 5_000,
          maxBytes: 128,
          maxRedirects: 0,
          userAgent: 'test-agent',
          allowPrivateHosts: true
        }),
      (error) => error instanceof WebFetchError && error.type === 'SIZE_LIMIT'
    );
  } finally {
    await stopHttpServer(server);
  }
});

test('convertToMarkdown supports selector extraction, image retention, and link stripping', () => {
  const converted = convertToMarkdown(
    {
      body: `<!doctype html>
        <html>
          <head><title>Converter Test</title></head>
          <body>
            <nav><a href="/skip">Skip</a></nav>
            <main>
              <section id="target">
                <h2>Focus</h2>
                <p>Read the <a href="/docs">docs</a>.</p>
                <img src="/images/diagram.png" alt="Diagram" />
              </section>
            </main>
          </body>
        </html>`,
      contentType: 'text/html; charset=utf-8',
      finalUrl: 'https://example.com/page',
      status: 200,
      kind: 'html',
      fetchedAt: '2026-03-17T00:00:00.000Z',
      contentBytes: 256
    },
    {
      selector: '#target',
      includeLinks: false,
      includeImages: true
    }
  );

  assert.match(converted.markdown, /## Focus/);
  assert.match(converted.markdown, /Read the docs\./);
  assert.match(converted.markdown, /!\[Diagram\]\(https:\/\/example\.com\/images\/diagram\.png\)/);
  assert.doesNotMatch(converted.markdown, /\[docs\]/);
  assert.doesNotMatch(converted.markdown, /Skip/);
});

test('convertToMarkdown pretty-prints JSON when parseable', () => {
  const converted = convertToMarkdown({
    body: '{"ok":true,"items":[1,2]}',
    contentType: 'application/json',
    finalUrl: 'https://example.com/data.json',
    status: 200,
    kind: 'json',
    fetchedAt: '2026-03-17T00:00:00.000Z',
    contentBytes: 24
  });

  assert.match(converted.markdown, /"ok": true/);
  assert.match(converted.markdown, /\n  "items": \[/);
});

test('fetchUrl: an external abort during a slow body throws ABORTED promptly and closes the socket', async () => {
  let socketClosed = false;
  const { server, baseUrl } = await startHttpServer((req, res) => {
    req.socket.on('close', () => {
      socketClosed = true;
    });
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('first chunk ');
    // Never finishes on its own.
  });

  try {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(
      () =>
        fetchUrl(baseUrl, {
          timeoutMs: 10_000,
          maxBytes: 64_000,
          maxRedirects: 0,
          userAgent: 'test-agent',
          allowPrivateHosts: true,
          signal: controller.signal
        }),
      (error) => error instanceof WebFetchError && error.type === 'ABORTED'
    );
    assert.ok(Date.now() - started < 300, 'abort should be observed within 200 ms of the signal');
    for (let i = 0; i < 50 && !socketClosed; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(socketClosed, true, 'fixture server should see the socket close');
  } finally {
    server.closeAllConnections();
    await stopHttpServer(server);
  }
});

test('fetchUrl: a signal aborted before the first hop throws ABORTED without a request', async () => {
  let requests = 0;
  const { server, baseUrl } = await startHttpServer((_req, res) => {
    requests += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('hello');
  });

  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        fetchUrl(baseUrl, {
          timeoutMs: 5_000,
          maxBytes: 64_000,
          maxRedirects: 0,
          userAgent: 'test-agent',
          allowPrivateHosts: true,
          signal: controller.signal
        }),
      (error) => error instanceof WebFetchError && error.type === 'ABORTED'
    );
    assert.equal(requests, 0);
  } finally {
    await stopHttpServer(server);
  }
});

test('fetchUrl: a timeout with a caller signal still throws TIMEOUT', async () => {
  const { server, baseUrl } = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('slow');
  });

  try {
    await assert.rejects(
      () =>
        fetchUrl(baseUrl, {
          timeoutMs: 150,
          maxBytes: 64_000,
          maxRedirects: 0,
          userAgent: 'test-agent',
          allowPrivateHosts: true,
          signal: new AbortController().signal
        }),
      (error) => error instanceof WebFetchError && error.type === 'TIMEOUT'
    );
  } finally {
    server.closeAllConnections();
    await stopHttpServer(server);
  }
});

test('fetchUrl: unread bodies of redirects and a 404 are released, not left hanging', async () => {
  // Each response carries a body far larger than socket buffers. If the client left it unread,
  // the server's write could never complete. Keep-alive pooling means idle sockets may stay open,
  // so the check is that every response finishes or is closed, not that the connection count is zero.
  const bigBody = 'x'.repeat(4 * 1024 * 1024);
  let settledResponses = 0;
  const { server, baseUrl } = await startHttpServer((req, res) => {
    res.on('close', () => {
      settledResponses += 1;
    });
    if (req.url === '/a') {
      res.writeHead(302, { Location: '/b', 'Content-Type': 'text/plain' }).end(bigBody);
    } else if (req.url === '/b') {
      res.writeHead(302, { Location: '/missing', 'Content-Type': 'text/plain' }).end(bigBody);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end(bigBody);
    }
  });

  try {
    await assert.rejects(
      () =>
        fetchUrl(`${baseUrl}/a`, {
          timeoutMs: 5_000,
          maxBytes: 64_000,
          maxRedirects: 3,
          userAgent: 'test-agent',
          allowPrivateHosts: true,
          signal: new AbortController().signal
        }),
      (error) => error instanceof WebFetchError && error.type === 'HTTP_ERROR' && error.statusCode === 404
    );

    for (let i = 0; i < 100 && settledResponses < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(settledResponses, 3, 'every unread response body should be released');
  } finally {
    server.closeAllConnections();
    await stopHttpServer(server);
  }
});
