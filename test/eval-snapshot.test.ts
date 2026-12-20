import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SNAPSHOT_FORMAT, loadTasks, type EvalTask, type TaskSnapshot } from '../eval/common.js';
import {
  isBraveOnly,
  meteredEnvProblems,
  prepareSnapshot,
  recordingDocuments,
  recordingProvider,
  RefusalError,
  runSnapshot,
  describeEngines,
  type RecordingSink
} from '../eval/snapshot.js';
import type { DocumentService, RetrievedDocument } from '../src/services/document.js';
import { WebFetchError } from '../src/services/errors.js';
import { loadSearchConfig, type EnabledSearchConfig } from '../src/search/config.js';
import { createSearxngProvider } from '../src/search/searxng-provider.js';
import type { SearchProvider } from '../src/search/types.js';
import { startHttpServer, stopHttpServer } from './helpers.js';
import { silentLogger } from './search-helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTACT = 'mailto:private-owner-alias@example.invalid';

function document(url: string, markdown: string, statusCode = 200): RetrievedDocument {
  return {
    requestedUrl: url,
    finalUrl: url,
    title: 'Page',
    markdown,
    contentType: 'text/html',
    contentKind: 'html',
    statusCode,
    fetchedAt: '2026-01-15T10:00:00.000Z',
    contentBytes: markdown.length,
    metadata: { publishedAt: '2026-01-01T00:00:00.000Z' },
    truncated: false,
    quality: { chars: markdown.length, thin: markdown.length < 400 },
    timings: { fetchMs: 1, convertMs: 1 }
  };
}

const LONG = (topic: string) => Array.from({ length: 6 }, (_, i) => `Paragraph ${i} explains ${topic} in some detail for the reader.`).join('\n\n');

/** A fake SearXNG behind the real adapter's fetch seam: /healthz, the probe, /config (with a brand contact) and /search. */
function fakeSearxng(results: (query: string) => { results: unknown[]; unresponsive_engines: unknown[] }) {
  const requests: string[] = [];
  const fetchFn = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.pathname === '/healthz') return new Response('OK', { status: 200 });
    if (url.pathname === '/config') {
      return json(200, {
        version: '2026.1.1-test',
        brand: { CONTACT_URL: CONTACT, GIT_URL: 'https://github.com/searxng/searxng' },
        instance_name: 'private-instance-name',
        engines: [
          { name: 'duckduckgo', categories: ['general', 'web'], enabled: true, time_range_support: true, shortcut: 'ddg' },
          { name: 'brave', categories: ['general'], enabled: true, time_range_support: true },
          { name: 'bing', categories: ['general'], enabled: false }
        ]
      });
    }

    const form = new URLSearchParams(String(init?.body ?? ''));
    if (!form.has('q')) return json(400, { error: 'No query' });
    return json(200, { query: form.get('q'), ...results(form.get('q') ?? '') });
  }) as typeof fetch;
  return { fetchFn, requests };
}

function enabledConfig(): EnabledSearchConfig {
  const config = loadSearchConfig({ WEB_SEARCH_ENABLED: 'true', HOST: '127.0.0.1' });
  assert.ok(config.enabled);
  return config;
}

test('metered-provider variables are refused by name, never echoing values', () => {
  assert.deepEqual(meteredEnvProblems({ PATH: '/bin', SEARXNG_BASE_URL: 'http://127.0.0.1:3003' }), []);
  for (const name of ['BRAVE_SEARCH_API_KEY', 'BRAVE_ADMIN_API_KEY', 'EXA_API_KEY', 'TAVILY_API_KEY', 'WEB_SEARCH_BRAVE_ENABLED', 'WEB_SEARCH_EXA_ENABLED', 'WEB_SEARCH_TAVILY_ENABLED', 'WEB_SEARCH_TAVILY_MONTHLY_CREDITS', 'BRAVE_API_KEY']) {
    assert.deepEqual(meteredEnvProblems({ [name]: 'value' }), [name], name);
  }
  assert.deepEqual(meteredEnvProblems({ EXA_API_KEY: '   ' }), []);

  try {
    prepareSnapshot(['--check'], { BRAVE_SEARCH_API_KEY: 'sk-secret-value-123' });
    assert.fail('expected a refusal');
  } catch (error) {
    assert.ok(error instanceof RefusalError);
    assert.match(error.message, /BRAVE_SEARCH_API_KEY/);
    assert.doesNotMatch(error.message, /sk-secret-value-123/);
  }
});

test('prepareSnapshot refuses a non-loopback SearXNG, an existing day directory and unknown ids', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'eval-snap-'));
  try {
    const now = new Date(2026, 0, 15, 12);
    assert.throws(() => prepareSnapshot([], { SEARXNG_BASE_URL: 'http://10.0.0.5:3003' }, { snapshotsDir: dir, now }), /loopback|127/);
    assert.throws(() => prepareSnapshot(['--only', 'SD-1,NOPE-9'], {}, { snapshotsDir: dir, now }), /NOPE-9/);
    const plan = prepareSnapshot(['--split', 'dev'], {}, { snapshotsDir: dir, now });
    assert.ok(!plan.help);
    assert.equal(plan.tasks.length, 16);
    assert.ok(plan.tasks.every((task) => task.split === 'dev'));
    assert.equal(plan.baseUrl.href, 'http://127.0.0.1:3003/');
    mkdirSync(path.join(dir, '2026-01-15'));
    assert.throws(() => prepareSnapshot([], {}, { snapshotsDir: dir, now }), /already exists/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Brave-only results are dropped before the pipeline; mixed results are kept', async () => {
  assert.equal(isBraveOnly(['brave']), true);
  assert.equal(isBraveOnly(['brave.news', 'Brave']), true);
  assert.equal(isBraveOnly(['brave', 'duckduckgo']), false);
  assert.equal(isBraveOnly([]), false);

  const sink: RecordingSink = { provider: [], documents: [] };
  const candidate = (url: string, engines: string[]) => ({ url, title: 't', snippet: 's', engines, positions: [1], category: 'general', queryIndex: 0 });
  const inner: SearchProvider = {
    name: 'searxng',
    probe: async () => ({ kind: 'ready' }),
    describe: async () => ({ engines: [] }),
    search: async () => ({
      candidates: [candidate('https://a.example.org/', ['brave']), candidate('https://b.example.org/', ['brave', 'duckduckgo']), candidate('https://c.example.org/', ['startpage'])],
      diagnostics: { provider: 'searxng', enginesResponded: ['brave', 'duckduckgo', 'startpage'], enginesUnresponsive: [{ engine: 'google', reason: 'captcha' }], latencyMs: 1, timeRangeApplied: false }
    })
  };
  const response = await recordingProvider(inner, () => sink).search({ query: 'q', category: 'general', queryIndex: 0 }, { signal: new AbortController().signal, deadline: Date.now() + 1000 });
  assert.deepEqual(response.candidates.map((c) => c.url), ['https://b.example.org/', 'https://c.example.org/']);
  assert.equal(sink.provider[0].received, 3);
  assert.equal(sink.provider[0].droppedBrave, 1);
  assert.deepEqual(sink.provider[0].enginesResponded, ['brave', 'duckduckgo', 'startpage']);
});

test('recording documents: only 2xx pages are stored, failures as codes, no extra fields', async () => {
  const sink: RecordingSink = { provider: [], documents: [] };
  const inner: DocumentService = async (request) => {
    if (request.url.endsWith('/403')) throw new WebFetchError('HTTP_ERROR', 'HTTP 403', { statusCode: 403 });
    if (request.url.endsWith('/odd')) return document(request.url, LONG('odd'), 500);
    return { ...document(request.url, LONG('ok')), headers: { 'set-cookie': 'session=abc' } } as RetrievedDocument;
  };
  const service = recordingDocuments(inner, () => sink);
  const request = (url: string) => ({ url, timeoutMs: 1000 });
  await service(request('https://x.example.org/ok'));
  await assert.rejects(service(request('https://x.example.org/403')));
  await service(request('https://x.example.org/odd'));

  assert.equal(sink.documents.length, 3);
  const [ok, forbidden, odd] = sink.documents;
  assert.ok(ok.ok);
  assert.deepEqual(Object.keys(ok.document).sort(), [
    'contentBytes', 'contentKind', 'contentType', 'fetchedAt', 'finalUrl', 'markdown', 'metadata', 'quality', 'requestedUrl', 'statusCode', 'timings', 'title', 'truncated'
  ]);
  assert.ok(!JSON.stringify(sink).includes('session=abc'));
  assert.deepEqual([forbidden.ok, !forbidden.ok && forbidden.failure], [false, 'http_403']);
  assert.deepEqual([odd.ok, !odd.ok && odd.failure], [false, 'http_500']);
  assert.ok(!('document' in odd));
});

test('the manifest keeps only version and engines from /config (never brand.CONTACT_URL)', async () => {
  const { fetchFn } = fakeSearxng(() => ({ results: [], unresponsive_engines: [] }));
  const provider = createSearxngProvider({ baseUrl: new URL('http://127.0.0.1:3003'), userAgent: 'test', fetchFn });
  const info = await describeEngines(provider);
  assert.deepEqual(info, {
    version: '2026.1.1-test',
    engines: [
      { name: 'duckduckgo', categories: ['general', 'web'], enabled: true },
      { name: 'brave', categories: ['general'], enabled: true }
    ]
  });

  const dir = mkdtempSync(path.join(os.tmpdir(), 'eval-snap-'));
  try {
    const tasks: EvalTask[] = [{ id: 'X-1', category: 'c', query: 'harmless query', args: {}, expectSources: [], answerPatterns: [], timeSensitive: false, split: 'dev', labelStatus: 'draft' }];
    await runSnapshot(
      { provider, documentService: async () => assert.fail('no page expected'), config: enabledConfig(), documents: { requestTimeoutMs: 30_000, maxFetchBytes: 1 << 20 }, logger: silentLogger, sleep: async () => undefined, log: () => undefined },
      { tasks, outDir: dir, pauseMs: 0, retryDelayMs: 0, manifest: manifestBase(info) }
    );
    for (const name of readdirSync(dir)) {
      const text = readFileSync(path.join(dir, name), 'utf8');
      assert.ok(!text.includes(CONTACT), `${name} contains the contact URL`);
      assert.ok(!text.includes('CONTACT_URL') && !text.includes('"brand"') && !text.includes('private-instance-name'), name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function manifestBase(searxng: Awaited<ReturnType<typeof describeEngines>>) {
  return {
    format: SNAPSHOT_FORMAT,
    date: '2026-01-15',
    startedAt: '2026-01-15T10:00:00.000Z',
    code: { commit: null, dirty: null },
    tasksFileSha256: null,
    options: { split: 'all' as const, only: [], maxPages: 8, pauseMs: 0, retryDelayMs: 0 },
    provider: 'searxng' as const,
    meteredProviders: 'excluded' as const,
    braveResults: 'excluded' as const,
    searxng
  };
}

test('runSnapshot through the real SearXNG adapter: pacing, Brave exclusion, retry then engine_failure', async () => {
  const result = (url: string, engines: string[], position: number) => ({ url, title: `Title ${position}`, content: 'snippet', engines, positions: [position], category: 'general' });
  const { fetchFn, requests } = fakeSearxng((query) =>
    query.startsWith('widget')
      ? {
          results: [
            result('https://docs.example.org/widget', ['duckduckgo'], 1),
            result('https://brave-only.example.org/widget', ['brave'], 2),
            result('https://blog.example.net/widget', ['duckduckgo', 'brave'], 3)
          ],
          unresponsive_engines: [['google', 'CAPTCHA']]
        }
      : { results: [], unresponsive_engines: [['duckduckgo', 'timeout'], ['startpage', 'Suspended: access denied']] }
  );
  const provider = createSearxngProvider({ baseUrl: new URL('http://127.0.0.1:3003'), userAgent: 'test', fetchFn });
  const fetched: string[] = [];
  const documentService: DocumentService = async (request) => {
    fetched.push(request.url);
    // Distinct pages per URL, so document dedupe (M6-T3) keeps both.
    const host = new URL(request.url).hostname;
    const distinct = Array.from({ length: 80 }, (_, i) => `${host}-w${i}`).join(' ');
    return document(request.url, `# Widget\n\n${LONG('the widget')}\n\nThe widget default timeout is 30 seconds.\n\n${distinct}`);
  };
  const sleeps: number[] = [];
  const dir = mkdtempSync(path.join(os.tmpdir(), 'eval-snap-'));
  try {
    const task = (id: string, query: string): EvalTask => ({ id, category: 'c', query, args: {}, expectSources: [], answerPatterns: [], timeSensitive: false, split: 'heldout', labelStatus: 'draft' });
    const manifest = await runSnapshot(
      { provider, documentService, config: enabledConfig(), documents: { requestTimeoutMs: 30_000, maxFetchBytes: 1 << 20 }, logger: silentLogger, sleep: async (ms) => void sleeps.push(ms), log: () => undefined },
      { tasks: [task('W-1', 'widget default timeout'), task('W-2', 'sprocket failure')], outDir: dir, pauseMs: 10_000, retryDelayMs: 600_000, manifest: manifestBase(await describeEngines(provider)) }
    );

    // One 10 s pause between the two tasks, then the retry waits about 10 minutes.
    assert.equal(sleeps[0], 10_000);
    assert.equal(sleeps.length, 2);
    assert.ok(sleeps[1] > 590_000 && sleeps[1] <= 600_000, String(sleeps[1]));
    assert.deepEqual(manifest.tasks, [{ id: 'W-1', split: 'heldout', status: 'ok' }, { id: 'W-2', split: 'heldout', status: 'engine_failure' }]);
    assert.ok(manifest.endedAt);

    const w1 = JSON.parse(readFileSync(path.join(dir, 'W-1.json'), 'utf8')) as TaskSnapshot;
    assert.equal(w1.status, 'ok');
    assert.equal(w1.droppedBrave, 1);
    assert.deepEqual(w1.input, { query: 'widget default timeout', mode: 'balanced', maxPages: 8, category: 'general' });
    assert.ok(!fetched.includes('https://brave-only.example.org/widget'), 'a Brave-only result was fetched');
    assert.deepEqual(fetched.sort(), ['https://blog.example.net/widget', 'https://docs.example.org/widget']);
    assert.equal(w1.documents.filter((d) => d.ok).length, 2);
    assert.deepEqual(w1.enginesUnresponsive, [{ engine: 'google', reason: 'captcha' }]);
    assert.deepEqual(w1.enginesAnswered, ['brave', 'duckduckgo']);
    assert.equal(w1.live?.status, 'ok');

    const w2 = JSON.parse(readFileSync(path.join(dir, 'W-2.json'), 'utf8')) as TaskSnapshot;
    assert.equal(w2.status, 'engine_failure');
    assert.equal(w2.attempts.length, 2);
    assert.equal(requests.filter((p) => p === '/config').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs eval/snapshot.ts in a child process against a loopback listener that counts connections. */
async function runCli(args: string[], env: Record<string, string>): Promise<{ code: number | null; output: string; connections: number }> {
  let connections = 0;
  const { server, baseUrl } = await startHttpServer((_req, res) => res.writeHead(500).end());
  server.on('connection', () => (connections += 1));
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'eval', 'snapshot.ts'), ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? '', SEARXNG_BASE_URL: baseUrl, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    return { code, output, connections };
  } finally {
    await stopHttpServer(server);
  }
}

test('the CLI refuses a metered key before contacting anything', async () => {
  const refused = await runCli([], { BRAVE_API_KEY: 'sk-test-secret-value' });
  assert.equal(refused.code, 2, refused.output);
  assert.match(refused.output, /Refusing to start: metered search provider settings .*BRAVE_API_KEY/);
  assert.doesNotMatch(refused.output, /sk-test-secret-value/);
  assert.equal(refused.connections, 0);

  const flag = await runCli([], { WEB_SEARCH_TAVILY_ENABLED: 'true' });
  assert.equal(flag.code, 2, flag.output);
  assert.equal(flag.connections, 0);

  // Control: without metered settings, --check passes the same checks and still contacts nothing.
  const check = await runCli(['--check'], {});
  assert.doesNotMatch(check.output, /metered/);
  assert.equal(check.connections, 0);
});

test('the snapshot command cannot build a metered provider, router, meter or ledger', () => {
  const source = readFileSync(path.join(ROOT, 'eval', 'snapshot.ts'), 'utf8');
  for (const forbidden of ['createSearchServices', 'openLedger', 'createMeter', 'createRoutedExecutor', 'brave-provider', 'exa-provider', 'tavily-provider', 'dotenv']) {
    assert.ok(!source.includes(forbidden), forbidden);
  }
});

test('the task file: 48 tasks, 16 categories × 3, one dev task per category, SD-1 dev', () => {
  const tasks = loadTasks();
  assert.equal(tasks.length, 48);
  const byCategory = new Map<string, EvalTask[]>();
  for (const task of tasks) byCategory.set(task.category, [...(byCategory.get(task.category) ?? []), task]);
  assert.equal(byCategory.size, 16);
  for (const [category, group] of byCategory) {
    assert.equal(group.length, 3, category);
    assert.equal(group.filter((task) => task.split === 'dev').length, 1, category);
  }
  assert.equal(tasks.find((task) => task.id === 'SD-1')?.split, 'dev');
  assert.ok(tasks.every((task) => task.labelStatus === 'frozen'));
  // A time-sensitive answer is either still open or recorded together with the date it was valid on.
  assert.ok(
    tasks
      .filter((task) => task.answerAtSnapshot)
      .every((task) => task.answerPatterns.length === 0 || /^\d{4}-\d{2}-\d{2}$/.test(task.validOn ?? ''))
  );
});
