import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { convertToMarkdown, validateDate, type ConversionOptions } from '../src/services/converter.js';
import type { ContentKind, FetchResult } from '../src/services/fetcher.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/search/', import.meta.url));
const PAGE_URL = 'https://site.example/news/2025/story.html';
const HOUR = 60 * 60 * 1000;

function fixture(path: string): string {
  return readFileSync(`${FIXTURES}${path}`, 'utf8');
}

function fetched(body: string, kind: ContentKind = 'html', finalUrl = PAGE_URL): FetchResult {
  return {
    body,
    contentType: kind === 'html' ? 'text/html' : 'application/json',
    finalUrl,
    status: 200,
    kind,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    contentBytes: Buffer.byteLength(body)
  };
}

function page(head: string, body = '<article><h1>Story</h1><p>Text.</p></article>'): string {
  return `<!doctype html><html><head><title>Story</title>${head}</head><body>${body}</body></html>`;
}

function metadataOf(html: string, options: ConversionOptions = {}) {
  return convertToMarkdown(fetched(html), { extractMetadata: true, ...options }).metadata;
}

function jsonLd(value: unknown): string {
  return `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
}

test('each published-date source works on its own and records its source', () => {
  const cases: Array<[string, string, string]> = [
    [jsonLd({ '@type': 'NewsArticle', datePublished: '2024-03-05T10:00:00Z' }), '2024-03-05T10:00:00.000Z', 'json-ld'],
    ['<meta property="article:published_time" content="2024-03-06T10:00:00+01:00">', '2024-03-06T09:00:00.000Z', 'meta:article:published_time'],
    ['<meta name="citation_publication_date" content="2019-07-01">', '2019-07-01', 'meta:citation_publication_date'],
    ['<meta name="citation_date" content="2018-02-03">', '2018-02-03', 'meta:citation_date'],
    ['<meta name="date" content="2017-04-05">', '2017-04-05', 'meta:date']
  ];

  for (const [head, publishedAt, dateSource] of cases) {
    assert.deepEqual(metadataOf(page(head)), { publishedAt, dateSource }, dateSource);
  }

  assert.deepEqual(
    metadataOf(page('', '<article><h1>Story</h1><meta itemprop="datePublished" content="2016-01-02"><p>Text.</p></article>')),
    { publishedAt: '2016-01-02', dateSource: 'itemprop:datePublished' }
  );
  assert.deepEqual(
    metadataOf(page('', '<article><h1>Story</h1><span itemprop="datePublished" datetime="2015-05-06T07:08:09Z">May</span></article>')),
    { publishedAt: '2015-05-06T07:08:09.000Z', dateSource: 'itemprop:datePublished' }
  );

  for (const type of ['Article', 'BlogPosting', 'TechArticle', 'ScholarlyArticle', 'Report', 'WebPage', ['Thing', 'Article']]) {
    assert.equal(metadataOf(page(jsonLd({ '@type': type, datePublished: '2020-01-01' })))?.publishedAt, '2020-01-01');
  }
});

test('published-date precedence: first valid source wins; an invalid one falls through', () => {
  const all = [
    jsonLd({ '@type': 'Article', datePublished: '2020-01-01' }),
    '<meta property="article:published_time" content="2020-02-02">',
    '<meta name="citation_publication_date" content="2020-03-03">',
    '<meta name="citation_date" content="2020-04-04">',
    '<meta name="date" content="2020-05-05">'
  ];
  const itemprop = '<article><h1>Story</h1><meta itemprop="datePublished" content="2020-06-06"></article>';
  const expected = [
    ['2020-01-01', 'json-ld'],
    ['2020-02-02', 'meta:article:published_time'],
    ['2020-03-03', 'meta:citation_publication_date'],
    ['2020-04-04', 'meta:citation_date'],
    ['2020-05-05', 'meta:date']
  ];

  for (let index = 0; index < all.length; index += 1) {
    const metadata = metadataOf(page(all.slice(index).join(''), itemprop));
    assert.equal(metadata?.publishedAt, expected[index]?.[0]);
    assert.equal(metadata?.dateSource, expected[index]?.[1]);
  }

  assert.equal(metadataOf(page('', itemprop))?.dateSource, 'itemprop:datePublished');

  const invalidFirst = page(
    jsonLd({ '@type': 'Article', datePublished: 'not a date' }) + '<meta property="article:published_time" content="2021-01-01">'
  );
  assert.deepEqual(metadataOf(invalidFirst), { publishedAt: '2021-01-01', dateSource: 'meta:article:published_time' });

  // Untyped or non-article JSON-LD nodes are not used.
  assert.deepEqual(
    metadataOf(page(jsonLd({ '@type': 'Organization', datePublished: '2020-01-01' }) + jsonLd({ datePublished: '2020-01-02' }))),
    {}
  );
});

test('invalid, pre-1990 and future dates are rejected', () => {
  const now = Date.parse('2026-06-01T00:00:00Z');
  for (const value of [
    undefined,
    '',
    '   ',
    'not a date',
    'Tuesday 5',
    '0',
    '12',
    '1989-12-31',
    '1970-01-01T00:00:00Z',
    '2026-06-03T00:00:01Z',
    '2027-01-01',
    '2026-02-31',
    `2020-01-01${' '.repeat(80)}x`
  ]) {
    assert.equal(validateDate(value, now), undefined, String(value));
  }

  assert.equal(validateDate('1990-01-01', now), '1990-01-01');
  assert.equal(validateDate(' 2024-02-29 ', now), '2024-02-29');
  assert.equal(validateDate('2026-06-02T23:59:59Z', now), '2026-06-02T23:59:59.000Z');
  assert.equal(validateDate('Mon, 02 Nov 2025 08:30:00 GMT', now), '2025-11-02T08:30:00.000Z');
  assert.equal(validateDate('2025-11-02T08:30:00-05:00', now), '2025-11-02T13:30:00.000Z');

  // Through the converter, with the real clock.
  const future = new Date(Date.now() + 72 * HOUR).toISOString();
  const nearFuture = new Date(Date.now() + 24 * HOUR).toISOString();
  assert.deepEqual(metadataOf(page(`<meta name="date" content="${future}">`)), {});
  assert.deepEqual(metadataOf(page('<meta name="date" content="1989-06-01">')), {});
  assert.deepEqual(metadataOf(page('<meta name="date" content="yesterday">')), {});
  assert.equal(metadataOf(page(`<meta name="date" content="${nearFuture}">`))?.publishedAt, nearFuture);
});

test('JSON-LD @graph form; malformed and oversized JSON-LD are ignored without throwing', () => {
  assert.deepEqual(metadataOf(fixture('converter/jsonld-graph.html')), {
    publishedAt: '2025-06-15T10:00:00.000Z',
    dateSource: 'json-ld',
    modifiedAt: '2025-06-16',
    canonicalUrl: 'https://site.example/news/canonical/graph-article?ref=1'
  });

  const fallback = '<meta property="article:published_time" content="2022-02-02">';
  for (const script of [
    '<script type="application/ld+json">{ "@type": "Article", "datePublished": </script>',
    '<script type="application/ld+json"></script>',
    '<script type="application/ld+json">null</script>',
    '<script type="application/ld+json">"2020-01-01"</script>',
    '<script type="application/ld+json">[1, [2, [3]], {"@graph": 5}]</script>'
  ]) {
    assert.deepEqual(metadataOf(page(script + fallback)), {
      publishedAt: '2022-02-02',
      dateSource: 'meta:article:published_time'
    });
  }

  // Over 200 kB: skipped even though it is valid.
  const padded = `<script type="application/ld+json">{"@type":"Article","datePublished":"2020-01-01","pad":"${'x'.repeat(200_000)}"}</script>`;
  assert.equal(metadataOf(page(padded + fallback))?.dateSource, 'meta:article:published_time');
  const small = `<script type="application/ld+json">{"@type":"Article","datePublished":"2020-01-01","pad":"${'x'.repeat(1_000)}"}</script>`;
  assert.equal(metadataOf(page(small + fallback))?.dateSource, 'json-ld');

  // Nested graphs and arrays are searched; other nested properties are not.
  assert.equal(
    metadataOf(page(jsonLd([{ '@graph': { '@graph': [{ '@type': 'Report', datePublished: '2010-10-10' }] } }])))?.publishedAt,
    '2010-10-10'
  );
  assert.deepEqual(
    metadataOf(page(jsonLd({ '@type': 'WebSite', mainEntity: { '@type': 'Article', datePublished: '2010-10-10' } }))),
    {}
  );

  // A non-string date value is ignored.
  assert.deepEqual(metadataOf(page(jsonLd({ '@type': 'Article', datePublished: 20200101 }))), {});
});

test('modifiedAt: JSON-LD dateModified first, then article:modified_time', () => {
  const meta = '<meta property="article:modified_time" content="2023-03-03T03:03:03Z">';
  assert.deepEqual(metadataOf(page(jsonLd({ '@type': 'Article', dateModified: '2023-01-01' }) + meta)), {
    modifiedAt: '2023-01-01'
  });
  assert.deepEqual(metadataOf(page(meta)), { modifiedAt: '2023-03-03T03:03:03.000Z' });
  assert.deepEqual(metadataOf(page(jsonLd({ '@type': 'Article', dateModified: 'soon' }) + meta)), {
    modifiedAt: '2023-03-03T03:03:03.000Z'
  });
});

test('canonical URL is resolved against the page URL and kept only for http(s)', () => {
  assert.equal(metadataOf(page('<link rel="canonical" href="/a/b?c=1#d">'))?.canonicalUrl, 'https://site.example/a/b?c=1#d');
  assert.equal(metadataOf(page('<link rel="canonical" href="other.html">'))?.canonicalUrl, 'https://site.example/news/2025/other.html');
  assert.equal(metadataOf(page('<link rel="canonical" href="http://mirror.example/x">'))?.canonicalUrl, 'http://mirror.example/x');

  for (const href of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,hi', 'ftp://files.example/x', 'http://[bad']) {
    assert.deepEqual(metadataOf(page(`<link rel="canonical" href="${href}">`)), {}, href);
  }
});

test('<time> elements and visible text are never used for dates', () => {
  const html = page('', '<article><h1>Story</h1><time datetime="2020-05-05">5 May 2020</time><p>Published 2020-05-05.</p></article>');
  assert.deepEqual(metadataOf(html), {});
});

test('header-less nested layout tables are flattened to lines, innermost first', () => {
  const result = convertToMarkdown(fetched(fixture('golden/03-layout-table.html')), { flattenLayoutTables: true });
  assert.equal(
    result.markdown,
    [
      '# Daily Links',
      'Daily Links | login',
      '1\\. | Rust 9.0 released (example.org)',
      '120 points by alice 3 hours ago | 45 comments',
      '2\\. | Ten SQLite tips (example.net)',
      '87 points by bob 5 hours ago | 12 comments'
    ].join('\n\n')
  );
  assert.doesNotMatch(result.markdown, /<table|<td|<tr/);

  // Empty cells skipped, empty rows dropped, whitespace collapsed, a multi-line cell stays one line.
  const inline = convertToMarkdown(
    fetched(page('', '<main><table><tr><td> a </td><td></td><td>b\n   c</td></tr><tr><td> </td></tr><tr><td>d</td></tr></table></main>')),
    { flattenLayoutTables: true }
  );
  assert.equal(inline.markdown, '# Story\n\na | b c\n\nd');

  const empty = convertToMarkdown(fetched(page('', '<main><p>Before</p><table><tr><td></td></tr></table><p>After</p></main>')), {
    flattenLayoutTables: true
  });
  assert.equal(empty.markdown, '# Story\n\nBefore\n\nAfter');
});

test('tables with a header are untouched; a layout table around one keeps its structure', () => {
  const docs = fixture('golden/02-docs-table.html');
  const plain = convertToMarkdown(fetched(docs));
  const flattened = convertToMarkdown(fetched(docs), { flattenLayoutTables: true });
  assert.equal(flattened.markdown, plain.markdown);
  assert.match(flattened.markdown, /\| Name \| Default \| Description \|\n\| --- \| --- \| --- \|/);

  const nested = convertToMarkdown(fetched(fixture('converter/layout-nested.html')), { flattenLayoutTables: true });
  assert.match(nested.markdown, /<th>Rank<\/th><th>Site<\/th>/);
  assert.match(nested.markdown, /<p>1\. \| First story \(example\.org\)<\/p><p>120 points by alice \| 45 comments<\/p><p>2\. \| Second story<\/p>/);
  assert.match(nested.markdown, /<p>Link board \| login<\/p>/);

  // Flattening is deterministic: no per-call markers in the output.
  const again = convertToMarkdown(fetched(fixture('converter/layout-nested.html')), { flattenLayoutTables: true });
  assert.equal(again.markdown, nested.markdown);
});

test('flags off: no metadata key and tables as before; flags only add, never change, other output', () => {
  for (const name of ['01-article', '02-docs-table', '03-layout-table', '04-main-nav', '05-relative-links', '08-jsonld']) {
    const html = fixture(`golden/${name}.html`);
    const defaults = convertToMarkdown(fetched(html));
    const off = convertToMarkdown(fetched(html), { extractMetadata: false, flattenLayoutTables: false });
    assert.deepEqual(Object.keys(defaults).sort(), ['markdown', 'title']);
    assert.equal('metadata' in off, false);
    assert.deepEqual(off, defaults);

    const metadataOnly = convertToMarkdown(fetched(html), { extractMetadata: true });
    assert.equal(metadataOnly.markdown, defaults.markdown, name);
    assert.equal(metadataOnly.title, defaults.title, name);
  }

  const layout = convertToMarkdown(fetched(fixture('golden/03-layout-table.html')));
  assert.match(layout.markdown, /^# Daily Links\n\n<table id="layout"/);

  assert.deepEqual(convertToMarkdown(fetched(fixture('golden/08-jsonld.html'), 'html', 'https://news.example/x'), { extractMetadata: true }).metadata, {
    publishedAt: '2026-11-02T08:30:00.000Z',
    dateSource: 'json-ld',
    modifiedAt: '2026-11-03T10:00:00.000Z',
    canonicalUrl: 'https://news.example/energy/solar-record'
  });

  // Non-HTML content states no metadata, but the key is present when it was requested.
  const json = convertToMarkdown(fetched('{"datePublished":"2020-01-01"}', 'json', 'https://site.example/data.json'), {
    extractMetadata: true,
    flattenLayoutTables: true
  });
  assert.deepEqual(json.metadata, {});
  assert.equal(json.markdown, convertToMarkdown(fetched('{"datePublished":"2020-01-01"}', 'json', 'https://site.example/data.json')).markdown);
});
