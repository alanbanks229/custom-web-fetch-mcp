import test from 'node:test';
import assert from 'node:assert/strict';

import { convertToMarkdown } from '../src/services/converter.js';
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
      /Unsupported content type/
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
      /maximum size/
    );
  } finally {
    await stopHttpServer(server);
  }
});
