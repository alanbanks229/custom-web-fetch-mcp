import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { Chunk, ScoredChunk } from '../src/search/chunker.js';
import { webSearchOutputSchema } from '../src/search/contract.js';
import {
  createConfiguredReranker,
  createNeuralReranker,
  DEFAULT_MANIFEST_PATH,
  encodePair,
  PAIR_MAX_TOKENS,
  passageText,
  QUERY_MAX_TOKENS,
  sessionOptions,
  type NeuralRerankerInternals,
  type OrtModuleLike,
  type PairTokenizer,
  type TokenizersModuleLike
} from '../src/search/neural-reranker.js';
import {
  createLexicalReranker,
  evidenceEligibility,
  RerankerFallbackError,
  withFallback,
  type Reranker,
  type RerankerFallbackReason,
  type RerankOutcome
} from '../src/search/reranker.js';
import { createSearchServices } from '../src/search/web-search.js';
import { callTool, searchTestConfig, startSearchApp } from './search-app-helpers.js';
import { fakeClock, recordingLogger, sendJson, silentLogger, startFixtureSite, startMockSearxng } from './search-helpers.js';

/** M5-T2: the neural reranker, its fallback, and how the service uses its outcome. */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REAL_MODEL_DIR = path.join(ROOT, 'models', 'reranker');
const LONG = { signal: new AbortController().signal, deadlineMs: 10_000 };

// ── Fakes behind the internal factory seam ────────────────────────────────────────────────────

const VOCAB = new Map<string, number>([
  ['[PAD]', 0],
  ['[CLS]', 101],
  ['[SEP]', 102]
]);
const WORDS = new Map<number, string>([...VOCAB].map(([word, id]) => [id, word]));
function idOf(word: string): number {
  let id = VOCAB.get(word);
  if (id === undefined) {
    id = 1_000 + VOCAB.size;
    VOCAB.set(word, id);
    WORDS.set(id, word);
  }
  return id;
}
const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

class FakeTokenizer {
  constructor(
    readonly json: Record<string, unknown>,
    readonly config: Record<string, unknown>
  ) {
    if (json.broken) throw new Error('tokenizer.json is not usable');
  }

  encode(text: string, options: { add_special_tokens: boolean }) {
    assert.equal(options.add_special_tokens, false, 'special tokens are added by our code, not the library');
    return { ids: words(text).map(idOf) };
  }

  token_to_id(token: string) {
    return VOCAB.get(token);
  }
}

class FakeTensor {
  constructor(
    readonly type: string,
    readonly data: BigInt64Array,
    readonly dims: readonly number[]
  ) {}
}

interface Feeds {
  readonly input_ids: FakeTensor;
  readonly attention_mask: FakeTensor;
  readonly token_type_ids: FakeTensor;
}

interface FakeOptions {
  /** Logit for a pair, from the passage words (after the first [SEP]). */
  readonly score?: (passageWords: string[], run: number) => number;
  readonly delayMs?: number;
  readonly gate?: Promise<void>;
  readonly createError?: Error;
  readonly runError?: Error;
  readonly runtimeImportError?: Error;
  readonly tokenizersImportError?: Error;
}

function fakeModules(options: FakeOptions = {}) {
  const calls = { importRuntime: 0, importTokenizers: 0, create: 0, runs: [] as Feeds[], createOptions: [] as Record<string, unknown>[] };
  let runStarted!: () => void;
  const firstRun = new Promise<void>((resolve) => (runStarted = resolve));
  const session = {
    outputNames: ['logits'],
    async run(feeds: Record<string, unknown>) {
      const typed = feeds as unknown as Feeds;
      calls.runs.push(typed);
      runStarted();
      if (options.gate) await options.gate;
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      if (options.runError) throw options.runError;
      const ids = [...typed.input_ids.data].map(Number);
      const firstSep = ids.indexOf(102);
      const passage = ids.slice(firstSep + 1, -1).map((id) => WORDS.get(id) ?? '?');
      return { logits: { data: new Float32Array([options.score?.(passage, calls.runs.length) ?? 0]) } };
    }
  };
  const ort: OrtModuleLike = {
    InferenceSession: {
      async create(model: Uint8Array, sessionOpts: Record<string, unknown>) {
        calls.create += 1;
        calls.createOptions.push(sessionOpts);
        assert.ok(model instanceof Uint8Array, 'the verified bytes are loaded, not a path');
        if (options.createError) throw options.createError;
        return session;
      }
    },
    Tensor: FakeTensor as unknown as OrtModuleLike['Tensor']
  };
  const internals: NeuralRerankerInternals = {
    importRuntime: async () => {
      calls.importRuntime += 1;
      if (options.runtimeImportError) throw options.runtimeImportError;
      return ort;
    },
    importTokenizers: async () => {
      calls.importTokenizers += 1;
      if (options.tokenizersImportError) throw options.tokenizersImportError;
      return { Tokenizer: FakeTokenizer } as unknown as TokenizersModuleLike;
    }
  };
  return { internals, calls, firstRun };
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

interface FakeModel {
  readonly root: string;
  readonly dir: string;
  readonly manifestPath: string;
  writeManifest(manifest: unknown): Promise<void>;
  cleanup(): Promise<void>;
}

/** A model directory with fake files and a manifest of their real sizes and hashes. */
async function fakeModelDir(tokenizerConfig: Record<string, unknown> = { cls_token: '[CLS]', sep_token: '[SEP]' }, tokenizerJson: Record<string, unknown> = { version: 'fake' }): Promise<FakeModel> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wfm-reranker-'));
  const dir = path.join(root, 'model');
  const files: Record<string, string> = {
    'onnx/model.onnx': 'fake onnx graph bytes',
    'tokenizer.json': JSON.stringify(tokenizerJson),
    'tokenizer_config.json': JSON.stringify(tokenizerConfig),
    'config.json': '{}'
  };
  await fs.mkdir(path.join(dir, 'onnx'), { recursive: true });
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(dir, name), content);
  const manifestPath = path.join(root, 'manifest.json');
  const writeManifest = (manifest: unknown) => fs.writeFile(manifestPath, JSON.stringify(manifest));
  await writeManifest({
    repo: 'fake/model',
    revision: 'f'.repeat(40),
    model: 'onnx/model.onnx',
    files: Object.entries(files).map(([name, content]) => ({ path: name, bytes: Buffer.byteLength(content), sha256: sha256(content) }))
  });
  return { root, dir, manifestPath, writeManifest, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

function scoredChunk(index: number, text: string, options: { score?: number; headingPath?: string[]; sourceIndex?: number } = {}): ScoredChunk {
  const chunk: Chunk = { sourceIndex: options.sourceIndex ?? 0, index, headingPath: options.headingPath ?? ['Guide'], text, kind: 'prose' };
  return { chunk, score: options.score ?? 10 - index };
}

const texts = (outcome: RerankOutcome) => outcome.ranked.map((scored) => scored.chunk.text);

async function rejectsWith(promise: Promise<unknown>, reason: RerankerFallbackReason): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof RerankerFallbackError && error.reason === reason);
}

// ── Pair encoding ─────────────────────────────────────────────────────────────────────────────

const pairTokenizer: PairTokenizer = { clsId: 101, sepId: 102, encode: (text) => words(text).map(idOf) };

test('pair layout: [CLS] q [SEP] p [SEP], type ids 0 then 1, mask all ones', () => {
  const pair = encodePair(pairTokenizer, 'readiness probe', 'Readiness tells the load balancer');
  const q = ['readiness', 'probe'].map(idOf);
  const p = ['readiness', 'tells', 'the', 'load', 'balancer'].map(idOf);
  assert.deepEqual(pair.inputIds, [101, ...q, 102, ...p, 102]);
  assert.deepEqual(pair.tokenTypeIds, [0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual(pair.attentionMask, Array(10).fill(1));
});

test('pair layout after truncation: query ≤ 64, pair = 512, both separators kept, types correct', () => {
  const query = Array.from({ length: 100 }, (_, i) => `q${i}`).join(' ');
  const passage = Array.from({ length: 1_000 }, (_, i) => `p${i}`).join(' ');
  const pair = encodePair(pairTokenizer, query, passage);
  assert.equal(pair.inputIds.length, PAIR_MAX_TOKENS);
  assert.equal(pair.inputIds[0], 101);
  assert.equal(pair.inputIds[QUERY_MAX_TOKENS + 1], 102, 'separator after the 64 query tokens');
  assert.equal(pair.inputIds.at(-1), 102, 'trailing separator survives');
  assert.equal(pair.inputIds.filter((id) => id === 102).length, 2);
  assert.deepEqual(pair.inputIds.slice(1, QUERY_MAX_TOKENS + 1), words(query).slice(0, QUERY_MAX_TOKENS).map(idOf));
  assert.equal(pair.inputIds[QUERY_MAX_TOKENS + 2], idOf('p0'), 'the passage is cut from the end, not the start');
  assert.equal(pair.tokenTypeIds.filter((t) => t === 0).length, QUERY_MAX_TOKENS + 2);
  assert.equal(pair.tokenTypeIds.filter((t) => t === 1).length, PAIR_MAX_TOKENS - QUERY_MAX_TOKENS - 2);
  assert.deepEqual(pair.tokenTypeIds, [...pair.tokenTypeIds].sort((a, b) => a - b), 'zeros, then ones');

  // A short query leaves the passage the rest of the 512.
  const short = encodePair(pairTokenizer, 'one two', passage);
  assert.equal(short.inputIds.length, PAIR_MAX_TOKENS);
  assert.equal(short.inputIds.filter((id) => id === 102).length, 2);
  assert.equal(short.inputIds[3], 102);
});

test('passage text: heading path joined by " > ", a newline, then the passage', () => {
  assert.equal(passageText(scoredChunk(0, 'Body text.', { headingPath: ['fs', 'fs.readFile'] }).chunk), 'fs > fs.readFile\nBody text.');
  assert.equal(passageText(scoredChunk(0, 'Body text.', { headingPath: [] }).chunk), '\nBody text.');
});

// ── The reranker with fakes ───────────────────────────────────────────────────────────────────

test('construction imports and reads nothing; the first rerank loads once with the session options', async () => {
  const model = await fakeModelDir();
  try {
    const fake = fakeModules({ score: (passage) => (passage.includes('answer') ? 5 : 0) });
    const reranker = createNeuralReranker({ modelDir: model.dir, manifestPath: model.manifestPath, logger: silentLogger }, fake.internals);
    const missing = createNeuralReranker({ modelDir: path.join(model.root, 'nowhere'), manifestPath: path.join(model.root, 'none.json'), logger: silentLogger }, fakeModules().internals);
    assert.deepEqual(reranker.status(), { configured: 'neural', loaded: false, lastFallback: null });
    assert.equal(missing.status().loaded, false);
    assert.equal(fake.calls.importRuntime + fake.calls.importTokenizers + fake.calls.create, 0);

    const shortlist = [scoredChunk(0, 'first'), scoredChunk(1, 'the answer'), scoredChunk(2, 'third')];
    const [a, b] = await Promise.all([reranker.rerank('q', shortlist, LONG), reranker.rerank('q', shortlist, LONG)]);
    await reranker.rerank('q', shortlist, LONG);
    assert.deepEqual(texts(a), ['the answer', 'first', 'third']);
    assert.deepEqual(texts(b), texts(a));
    assert.equal(fake.calls.importRuntime, 1, 'single flight');
    assert.equal(fake.calls.create, 1, 'one session for the life of the reranker');
    assert.deepEqual(fake.calls.createOptions[0], sessionOptions(2));
    assert.deepEqual(fake.calls.createOptions[0], {
      intraOpNumThreads: 2,
      interOpNumThreads: 1,
      executionMode: 'sequential',
      graphOptimizationLevel: 'all',
      enableCpuMemArena: true
    });
    assert.equal(reranker.status().loaded, true);
  } finally {
    await model.cleanup();
  }
});

test('feeds: int64 tensors of shape [1, n], one pair per run, the passage text carries the heading path', async () => {
  const model = await fakeModelDir();
  try {
    const fake = fakeModules();
    const reranker = createNeuralReranker({ modelDir: model.dir, manifestPath: model.manifestPath, logger: silentLogger }, fake.internals);
    const long = Array.from({ length: 700 }, (_, i) => `w${i}`).join(' ');
    await reranker.rerank('readiness probe', [scoredChunk(0, 'short body', { headingPath: ['Probes', 'Readiness'] }), scoredChunk(1, long)], LONG);
    assert.equal(fake.calls.runs.length, 2);
    const [first, second] = fake.calls.runs;
    for (const feeds of [first, second]) {
      const n = feeds.input_ids.data.length;
      for (const name of ['input_ids', 'attention_mask', 'token_type_ids'] as const) {
        assert.equal(feeds[name].type, 'int64');
        assert.ok(feeds[name].data instanceof BigInt64Array);
        assert.deepEqual(feeds[name].dims, [1, n]);
      }
      assert.ok(n <= PAIR_MAX_TOKENS);
      assert.equal(feeds.input_ids.data[0], 101n);
      assert.equal(feeds.input_ids.data[n - 1], 102n);
      assert.ok([...feeds.attention_mask.data].every((v) => v === 1n));
    }
    const ids = [...first.input_ids.data].map((id) => WORDS.get(Number(id)));
    assert.deepEqual(ids, ['[CLS]', 'readiness', 'probe', '[SEP]', 'probes', 'readiness', 'short', 'body', '[SEP]']);
    assert.deepEqual([...first.token_type_ids.data].map(Number), [0, 0, 0, 0, 1, 1, 1, 1, 1]);
    assert.equal(second.input_ids.data.length, PAIR_MAX_TOKENS);
  } finally {
    await model.cleanup();
  }
});

test('ordering by score: higher logit first, ties keep the input (BM25) order, every pair scored', async () => {
  const model = await fakeModelDir();
  try {
    const scores: Record<string, number> = { alpha: 1, bravo: 3, charlie: 3, delta: -2, echo: 7 };
    const fake = fakeModules({ score: (passage) => scores[passage.at(-1) as string] ?? 0 });
    const reranker = createNeuralReranker({ modelDir: model.dir, manifestPath: model.manifestPath, logger: silentLogger }, fake.internals);
    const shortlist = Object.keys(scores).map((word, i) => scoredChunk(i, word));
    const outcome = await reranker.rerank('query', shortlist, LONG);
    assert.deepEqual(texts(outcome), ['echo', 'bravo', 'charlie', 'alpha', 'delta']);
    assert.equal(outcome.ranking, 'neural');
    assert.equal(outcome.rerankedCount, 5);
    assert.equal(outcome.fallback, undefined);
    assert.ok(outcome.ranked.every((scored) => shortlist.includes(scored)), 'the same passage objects, text untouched');
  } finally {
    await model.cleanup();
  }
});

test('deadline: the scored prefix is reordered, the rest follows in input order; nothing scored → lexical', async () => {
  const model = await fakeModelDir();
  try {
    const fake = fakeModules({ delayMs: 20, score: (_passage, run) => run });
    const reranker = createNeuralReranker({ modelDir: model.dir, manifestPath: model.manifestPath, logger: silentLogger }, fake.internals);
    await reranker.rerank('q', [scoredChunk(0, 'warm')], LONG); // load outside the measured call
    const shortlist = Array.from({ length: 12 }, (_, i) => scoredChunk(i, `p${i}`));
    const outcome = await reranker.rerank('q', shortlist, { signal: new AbortController().signal, deadlineMs: 90 });
    assert.equal(outcome.fallback, 'deadline');
    assert.equal(outcome.ranking, 'neural');
    assert.ok(outcome.rerankedCount >= 1 && outcome.rerankedCount < 12, `scored ${outcome.rerankedCount}`);
    const n = outcome.rerankedCount;
    // Later runs score higher, so the scored prefix comes back reversed.
    assert.deepEqual(texts(outcome).slice(0, n), shortlist.slice(0, n).map((s) => s.chunk.text).reverse());
    assert.deepEqual(texts(outcome).slice(n), shortlist.slice(n).map((s) => s.chunk.text));

    const none = await reranker.rerank('q', shortlist, { signal: new AbortController().signal, deadlineMs: 0 });
    assert.deepEqual(none, { ranked: shortlist, ranking: 'lexical', rerankedCount: 0, fallback: 'deadline' });
  } finally {
    await model.cleanup();
  }
});

test('deadline during the first load: input order now, the load completes for the next request', async () => {
  const model = await fakeModelDir();
  try {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const fake = fakeModules();
    const slowImport = fake.internals.importRuntime as () => Promise<OrtModuleLike>;
    const reranker = createNeuralReranker(
      { modelDir: model.dir, manifestPath: model.manifestPath, logger: silentLogger },
      { ...fake.internals, importRuntime: async () => (await gate, slowImport()) }
    );
    const shortlist = [scoredChunk(0, 'a'), scoredChunk(1, 'b')];
    const first = await reranker.rerank('q', shortlist, { signal: new AbortController().signal, deadlineMs: 30 });
    assert.deepEqual(first, { ranked: shortlist, ranking: 'lexical', rerankedCount: 0, fallback: 'deadline' });
    open();
    const second = await reranker.rerank('q', shortlist, LONG);
    assert.equal(second.ranking, 'neural');
    assert.equal(fake.calls.create, 1);
  } finally {
    await model.cleanup();
  }
});

test('abort: stops between pairs and returns the scored prefix; aborted before start → input order', async () => {
  const model = await fakeModelDir();
  try {
    const controller = new AbortController();
    const fake = fakeModules({
      score: (passage, run) => {
        if (run === 2) controller.abort();
        return passage.includes('p1') ? 9 : 1;
      }
    });
    const reranker = createNeuralReranker({ modelDir: model.dir, manifestPath: model.manifestPath, logger: silentLogger }, fake.internals);
    const shortlist = Array.from({ length: 6 }, (_, i) => scoredChunk(i, `p${i}`));
    const outcome = await reranker.rerank('q', shortlist, { signal: controller.signal, deadlineMs: 10_000 });
    assert.equal(outcome.rerankedCount, 2);
    assert.equal(outcome.ranking, 'neural');
    assert.equal(outcome.fallback, 'deadline');
    assert.deepEqual(texts(outcome), ['p1', 'p0', 'p2', 'p3', 'p4', 'p5']);

    const aborted = await reranker.rerank('q', shortlist, { signal: controller.signal, deadlineMs: 10_000 });
    assert.deepEqual(aborted, { ranked: shortlist, ranking: 'lexical', rerankedCount: 0, fallback: 'deadline' });
    assert.equal(fake.calls.runs.length, 2);
  } finally {
    await model.cleanup();
  }
});

test('queue: one job runs, two wait, a third waiting job gets busy (input order)', async () => {
  const model = await fakeModelDir();
  try {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const fake = fakeModules({ gate, score: (passage) => (passage.includes('b') ? 2 : 1) });
    const reranker = withFallback(
      createNeuralReranker({ modelDir: model.dir, manifestPath: model.manifestPath, logger: silentLogger }, fake.internals),
      createLexicalReranker()
    );
    const shortlist = [scoredChunk(0, 'a'), scoredChunk(1, 'b')];
    const running = reranker.rerank('q', shortlist, LONG);
    await fake.firstRun;
    const waiting = [reranker.rerank('q', shortlist, LONG), reranker.rerank('q', shortlist, LONG)];
    const busy = await reranker.rerank('q', shortlist, LONG);
    assert.deepEqual(busy, { ranked: shortlist, ranking: 'lexical', rerankedCount: 0, fallback: 'busy' });
    assert.equal(reranker.status?.().lastFallback, 'busy');
    open();
    for (const outcome of await Promise.all([running, ...waiting])) {
      assert.equal(outcome.ranking, 'neural');
      assert.deepEqual(texts(outcome), ['b', 'a']);
    }
  } finally {
    await model.cleanup();
  }
});

test('a failed load is remembered for the process and logged once at warn', async () => {
  const model = await fakeModelDir();
  try {
    const fake = fakeModules({ runtimeImportError: new Error("Cannot find package 'onnxruntime-node'") });
    const { lines, logger } = recordingLogger();
    const reranker = withFallback(createNeuralReranker({ modelDir: model.dir, manifestPath: model.manifestPath, logger }, fake.internals), createLexicalReranker());
    const shortlist = [scoredChunk(0, 'a'), scoredChunk(1, 'b')];
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(await reranker.rerank('q', shortlist, LONG), { ranked: shortlist, ranking: 'lexical', rerankedCount: 0, fallback: 'deps_missing' });
    }
    assert.equal(fake.calls.importRuntime, 1, 'not retried per request');
    const warnings = lines.filter((line) => line.level === 'warn');
    assert.equal(warnings.length, 1);
    assert.equal((warnings[0].meta as { reason: string }).reason, 'deps_missing');
    assert.equal(lines.length, 1);
    assert.deepEqual(reranker.status?.(), { configured: 'neural', loaded: false, lastFallback: 'deps_missing' });
  } finally {
    await model.cleanup();
  }
});

test('each load fallback reason, from the real integrity and load steps', async () => {
  type Case = { name: string; reason: RerankerFallbackReason; fake?: FakeOptions; tokenizerConfig?: Record<string, unknown>; tokenizerJson?: Record<string, unknown>; arrange?: (model: FakeModel) => Promise<{ modelDir?: string; manifestPath?: string } | void> };
  const cases: Case[] = [
    { name: 'runtime package missing', reason: 'deps_missing', fake: { runtimeImportError: new Error('ERR_MODULE_NOT_FOUND') } },
    { name: 'tokenizers package missing', reason: 'deps_missing', fake: { tokenizersImportError: new Error('ERR_MODULE_NOT_FOUND') } },
    { name: 'model directory missing', reason: 'model_missing', arrange: async (m) => ({ modelDir: path.join(m.root, 'not-provisioned') }) },
    { name: 'model file missing', reason: 'model_missing', arrange: async (m) => void (await fs.rm(path.join(m.dir, 'onnx/model.onnx'))) },
    { name: 'tokenizer.json missing', reason: 'model_missing', arrange: async (m) => void (await fs.rm(path.join(m.dir, 'tokenizer.json'))) },
    { name: 'model bytes changed', reason: 'model_integrity_failed', arrange: async (m) => void (await fs.writeFile(path.join(m.dir, 'onnx/model.onnx'), 'fake onnx graph byteZ')) },
    { name: 'model size changed', reason: 'model_integrity_failed', arrange: async (m) => void (await fs.appendFile(path.join(m.dir, 'onnx/model.onnx'), '!')) },
    { name: 'tokenizer.json changed', reason: 'model_integrity_failed', arrange: async (m) => void (await fs.writeFile(path.join(m.dir, 'tokenizer.json'), '{"version":"evil"}')) },
    { name: 'manifest unreadable', reason: 'model_integrity_failed', arrange: async (m) => ({ manifestPath: path.join(m.root, 'missing.json') }) },
    {
      name: 'manifest path escapes the directory',
      reason: 'model_integrity_failed',
      arrange: async (m) => m.writeManifest({ model: '../model.onnx', files: [{ path: '../model.onnx', bytes: 1, sha256: '0'.repeat(64) }] })
    },
    { name: 'session creation throws', reason: 'load_failed', fake: { createError: new Error('invalid model') } },
    { name: 'tokenizer construction throws', reason: 'load_failed', tokenizerJson: { broken: true } },
    { name: 'separator token unknown', reason: 'load_failed', tokenizerConfig: { cls_token: '[CLS]', sep_token: '[NOPE]' } }
  ];

  for (const c of cases) {
    const model = await fakeModelDir(c.tokenizerConfig, c.tokenizerJson);
    try {
      const where = (await c.arrange?.(model)) ?? {};
      const fake = fakeModules(c.fake);
      const { lines, logger } = recordingLogger();
      const neural = createNeuralReranker({ modelDir: where.modelDir ?? model.dir, manifestPath: where.manifestPath ?? model.manifestPath, logger }, fake.internals);
      await rejectsWith(neural.rerank('q', [scoredChunk(0, 'a')], LONG), c.reason);
      await rejectsWith(neural.rerank('q', [scoredChunk(0, 'a')], LONG), c.reason);
      assert.equal(lines.length, 1, `${c.name}: logged once`);
      assert.equal(fake.calls.runs.length, 0, `${c.name}: nothing scored`);
      if (c.reason !== 'load_failed') assert.equal(fake.calls.create, 0, `${c.name}: no session`);

      const wrapped = withFallback(createNeuralReranker({ modelDir: where.modelDir ?? model.dir, manifestPath: where.manifestPath ?? model.manifestPath, logger: silentLogger }, fakeModules(c.fake).internals), createLexicalReranker());
      const outcome = await wrapped.rerank('q', [scoredChunk(0, 'a'), scoredChunk(1, 'b')], LONG);
      assert.equal(outcome.ranking, 'lexical', c.name);
      assert.equal(outcome.fallback, c.reason, c.name);
      assert.deepEqual(texts(outcome), ['a', 'b'], c.name);
    } finally {
      await model.cleanup();
    }
  }
});

test('an inference error falls back for that request only (load_failed), and is not remembered', async () => {
  const model = await fakeModelDir();
  try {
    let fail = true;
    const fake = fakeModules();
    const ort = await (fake.internals.importRuntime as () => Promise<OrtModuleLike>)();
    const { lines, logger } = recordingLogger();
    const flaky: OrtModuleLike = {
      Tensor: ort.Tensor,
      InferenceSession: {
        create: async (bytes, opts) => {
          const session = await ort.InferenceSession.create(bytes, opts);
          return { run: async (feeds) => (fail ? Promise.reject(new Error('bad shape')) : session.run(feeds)) };
        }
      }
    };
    const reranker = withFallback(
      createNeuralReranker({ modelDir: model.dir, manifestPath: model.manifestPath, logger }, { ...fake.internals, importRuntime: async () => flaky }),
      createLexicalReranker()
    );
    const shortlist = [scoredChunk(0, 'a')];
    assert.equal((await reranker.rerank('q', shortlist, LONG)).fallback, 'load_failed');
    assert.equal(lines.filter((line) => line.level === 'warn').length, 1);
    fail = false;
    assert.equal((await reranker.rerank('q', shortlist, LONG)).ranking, 'neural');
  } finally {
    await model.cleanup();
  }
});

test('repeated inference errors: warn once per run of failures, debug after; health shows it and clears on success', async () => {
  const model = await fakeModelDir();
  try {
    let fail = true;
    const fake = fakeModules();
    const ort = await (fake.internals.importRuntime as () => Promise<OrtModuleLike>)();
    const { lines, logger } = recordingLogger();
    const flaky: OrtModuleLike = {
      Tensor: ort.Tensor,
      InferenceSession: {
        create: async (bytes, opts) => {
          const session = await ort.InferenceSession.create(bytes, opts);
          return { run: async (feeds) => (fail ? Promise.reject(new Error('input name mismatch')) : session.run(feeds)) };
        }
      }
    };
    const reranker = withFallback(
      createNeuralReranker({ modelDir: model.dir, manifestPath: model.manifestPath, logger }, { ...fake.internals, importRuntime: async () => flaky }),
      createLexicalReranker()
    );
    const shortlist = [scoredChunk(0, 'a'), scoredChunk(1, 'b')];
    const level = (l: string) => lines.filter((line) => line.level === l).length;

    for (let i = 0; i < 4; i += 1) {
      assert.deepEqual(await reranker.rerank('q', shortlist, LONG), { ranked: shortlist, ranking: 'lexical', rerankedCount: 0, fallback: 'load_failed' });
    }
    assert.equal(level('warn'), 1, 'one warn for the whole run of failures');
    assert.equal(level('debug'), 3, 'later failures at debug');
    assert.equal(fake.calls.create, 1, 'the session is not recreated');
    assert.deepEqual(reranker.status?.(), { configured: 'neural', loaded: true, lastFallback: 'load_failed' });

    fail = false;
    assert.equal((await reranker.rerank('q', shortlist, LONG)).ranking, 'neural');
    assert.deepEqual(reranker.status?.(), { configured: 'neural', loaded: true, lastFallback: null }, 'a clean neural rerank clears it');

    // A new run of failures after a success is reported at warn again.
    fail = true;
    assert.equal((await reranker.rerank('q', shortlist, LONG)).fallback, 'load_failed');
    assert.equal(level('warn'), 2);
    assert.equal(level('debug'), 3);
  } finally {
    await model.cleanup();
  }
});

test('lastFallback: a transient busy or deadline clears after a clean neural rerank; a partial (deadline) one does not', async () => {
  const shortlist = [scoredChunk(0, 'a'), scoredChunk(1, 'b')];
  const outcomes: RerankOutcome[] = [
    { ranked: shortlist, ranking: 'lexical', rerankedCount: 0, fallback: 'deadline' },
    { ranked: shortlist, ranking: 'neural', rerankedCount: 2 },
    { ranked: shortlist, ranking: 'lexical', rerankedCount: 0, fallback: 'busy' },
    { ranked: shortlist, ranking: 'lexical', rerankedCount: 0 }, // e.g. an empty shortlist: no evidence the model works
    { ranked: shortlist, ranking: 'neural', rerankedCount: 1, fallback: 'deadline' },
    { ranked: shortlist, ranking: 'neural', rerankedCount: 2 }
  ];
  let next = 0;
  const scripted: Reranker = { rerank: async () => outcomes[next++] as RerankOutcome };
  const wrapped = withFallback(scripted, createLexicalReranker());
  const seen: (RerankerFallbackReason | null)[] = [];
  for (let i = 0; i < outcomes.length; i += 1) {
    await wrapped.rerank('q', shortlist, LONG);
    seen.push(wrapped.status?.().lastFallback ?? null);
  }
  assert.deepEqual(seen, ['deadline', null, 'busy', 'busy', 'deadline', null]);
});

test('withFallback: any thrown error → lexical order with a reason; outcomes pass through; status', async () => {
  const shortlist = [scoredChunk(0, 'a'), scoredChunk(1, 'b')];
  const throwing = (error: unknown): Reranker => ({
    rerank: async () => {
      throw error;
    }
  });
  for (const [error, reason] of [
    [new RerankerFallbackError('model_missing'), 'model_missing'],
    [new TypeError('boom'), 'load_failed'],
    ['not even an Error', 'load_failed']
  ] as const) {
    const outcome = await withFallback(throwing(error), createLexicalReranker()).rerank('q', shortlist, LONG);
    assert.deepEqual(outcome, { ranked: shortlist, ranking: 'lexical', rerankedCount: 0, fallback: reason });
  }

  // Even a broken fallback cannot make it throw: the shortlist is already in BM25 order.
  const outcome = await withFallback(throwing(new Error('x')), throwing(new Error('y'))).rerank('q', shortlist, LONG);
  assert.deepEqual(outcome.ranked, shortlist);

  const reversed: Reranker = { rerank: async (_q, list) => ({ ranked: [...list].reverse(), ranking: 'neural', rerankedCount: list.length }) };
  const wrapped = withFallback(reversed, createLexicalReranker());
  assert.deepEqual(texts(await wrapped.rerank('q', shortlist, LONG)), ['b', 'a']);
  assert.deepEqual(wrapped.status?.(), { configured: 'neural', loaded: false, lastFallback: null });
  assert.deepEqual(createLexicalReranker().status?.(), { configured: 'lexical', loaded: false, lastFallback: null });
});

test('createConfiguredReranker: lexical unless neural is configured; neural is wrapped in the fallback', async () => {
  const lexical = createConfiguredReranker({ reranker: 'lexical', rerankerModelDir: '/nonexistent' }, silentLogger);
  assert.deepEqual(lexical.status?.(), { configured: 'lexical', loaded: false, lastFallback: null });
  const fake = fakeModules({ runtimeImportError: new Error('missing') });
  const neural = createConfiguredReranker({ reranker: 'neural', rerankerModelDir: '/nonexistent' }, silentLogger, fake.internals);
  assert.equal(fake.calls.importRuntime, 0);
  const outcome = await neural.rerank('q', [scoredChunk(0, 'a')], LONG);
  assert.equal(outcome.fallback, 'deps_missing');
  assert.deepEqual(neural.status?.(), { configured: 'neural', loaded: false, lastFallback: 'deps_missing' });
});

test('evidence eligibility: the first rerankedCount entries regardless of BM25; the rest by BM25 > 0', () => {
  const zeroA = scoredChunk(0, 'zero a', { score: 0 });
  const zeroB = scoredChunk(1, 'zero b', { score: 0 });
  const positive = scoredChunk(2, 'positive', { score: 3 });
  const lexicalRanked = [positive, zeroA, zeroB];
  const neural = evidenceEligibility({ ranked: [zeroA, positive, zeroB], ranking: 'neural', rerankedCount: 2, fallback: 'deadline' }, lexicalRanked);
  assert.equal(neural(zeroA.chunk), true, 'scored by the model');
  assert.equal(neural(positive.chunk), true);
  assert.equal(neural(zeroB.chunk), false, 'not scored (deadline) and BM25 zero');
  const lexical = evidenceEligibility({ ranked: lexicalRanked, ranking: 'lexical', rerankedCount: 0 }, lexicalRanked);
  assert.deepEqual([positive, zeroA, zeroB].map((s) => lexical(s.chunk)), [true, false, false]);
});

// ── End to end with the fake model ────────────────────────────────────────────────────────────

const E2E_QUERY = 'kubernetes readiness probe versus liveness probe';
const ANSWER_MARK = 'kubelet withholds traffic';
const ANSWER =
  'The kubelet withholds traffic from a pod until its startup checks report success, and it restarts a container that stops responding. Those two behaviours are configured separately in the pod spec.';

const htmlPage = (title: string, sections: readonly (readonly [string, readonly string[]])[]) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>${sections
    .map(([heading, paragraphs]) => `${heading ? `<h2>${heading}</h2>` : ''}${paragraphs.map((p) => `<p>${p}</p>`).join('')}`)
    .join('')}</main></body></html>`;

const probeFiller = (topic: string, n: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `${topic} note ${i + 1}: a Kubernetes readiness probe and a liveness probe are both declared on the container. This paragraph repeats the probe vocabulary for ${topic} so that BM25 has something to match.`
  );

/** Pages: three full of query terms, one whose first passage answers with no query term at all. */
function e2ePages() {
  return [
    {
      host: 'blog.fixture.example',
      title: 'Probe configuration notes',
      html: htmlPage('Probe configuration notes', [['Readiness probe settings', probeFiller('Readiness', 4)], ['Liveness probe settings', probeFiller('Liveness', 4)]])
    },
    {
      host: 'forum.fixture.example',
      title: 'Question about probes in Kubernetes',
      html: htmlPage('Question about probes in Kubernetes', [['Readiness versus liveness', probeFiller('Forum', 6)]])
    },
    {
      host: 'answer.fixture.example',
      title: 'Pod lifecycle',
      html: htmlPage('Pod lifecycle', [
        ['', [ANSWER]],
        [
          'Scheduling',
          [
            'Pods are placed on nodes by the scheduler according to resource requests and affinity rules declared in the spec.',
            'When no node has room, the pod stays pending and the scheduler retries after the cluster changes, for example when a node joins.',
            'Taints on a node repel pods that do not tolerate them, which keeps special hardware free for the workloads that need it.'
          ]
        ]
      ])
    },
    {
      host: 'docs.fixture.example',
      title: 'Configure Liveness, Readiness and Startup Probes',
      html: htmlPage('Configure Liveness, Readiness and Startup Probes', [['Define a liveness command', probeFiller('Docs', 5)]])
    }
  ];
}

async function withRerankerApp(
  env: Record<string, string>,
  reranker: Reranker | undefined,
  fn: (baseUrl: string, pages: ReturnType<typeof e2ePages>) => Promise<void>
): Promise<void> {
  const site = await startFixtureSite();
  const mock = await startMockSearxng();
  const pages = e2ePages();
  const results = pages.map((p) => ({ url: site.set(p.host, '/page', { kind: 'ok', html: p.html }), title: p.title, content: `${p.title}.` }));
  mock.onSearch((_req, res) =>
    sendJson(res, 200, {
      results: results.map((r, i) => ({ ...r, engines: ['duckduckgo'], positions: [i + 1] })),
      unresponsive_engines: []
    })
  );
  const config = searchTestConfig({ SEARXNG_BASE_URL: mock.baseUrl.origin, ...env });
  const search = createSearchServices(config, silentLogger, {
    now: fakeClock().now,
    documentService: site.documentService(),
    ...(reranker ? { reranker } : {})
  });
  const app = await startSearchApp(config, search);
  try {
    await fn(app.baseUrl, pages);
  } finally {
    await app.stop();
    await mock.close();
    await site.close();
  }
}

const answerEvidence = (out: { evidence: { text: string }[] }) => out.evidence.find((e) => e.text.includes(ANSWER_MARK));

/** Each evidence text is a verbatim span of its page (modulo whitespace). */
function assertVerbatim(out: { evidence: { text: string }[] }, pages: ReturnType<typeof e2ePages>): void {
  const flat = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const corpus = pages.map((p) => flat(p.html));
  for (const e of out.evidence) {
    const text = flat(e.text);
    assert.ok(corpus.some((page) => page.includes(text)), `not verbatim: ${text.slice(0, 80)}`);
  }
}

test('e2e: a passage with zero lexical overlap that the model scores highest is selected (neural only)', async () => {
  assert.deepEqual(
    words(ANSWER).filter((w) => words(E2E_QUERY).some((q) => w.startsWith(q.replace(/s$/, '')))),
    [],
    'the answer shares no term with the query'
  );

  // Lexical: the answer passage has BM25 zero, so it is not eligible.
  await withRerankerApp({}, undefined, async (baseUrl, pages) => {
    const result = await callTool(baseUrl, 'web_search', { query: E2E_QUERY });
    const out = result.structuredContent;
    assert.equal(out.diagnostics.ranking, 'lexical');
    assert.equal(out.diagnostics.counts.pagesFetched, 4, 'the answer page was read');
    assert.equal(answerEvidence(out), undefined, 'lexical ranking never selects a zero-score passage');
    assertVerbatim(out, pages);
  });

  // Neural (fake model behind the seam, real integrity check): the answer is scored and selected.
  const model = await fakeModelDir();
  try {
    const fake = fakeModules({ score: (passage) => (passage.join(' ').includes('kubelet withholds traffic') ? 12 : -3) });
    const reranker = createConfiguredReranker({ reranker: 'neural', rerankerModelDir: model.dir }, silentLogger, { ...fake.internals, manifestPath: model.manifestPath });
    await withRerankerApp({ WEB_SEARCH_RERANKER: 'neural' }, reranker, async (baseUrl, pages) => {
      const result = await callTool(baseUrl, 'web_search', { query: E2E_QUERY });
      assert.ok(!result.isError, JSON.stringify(result));
      const out = result.structuredContent;
      assert.ok(webSearchOutputSchema.safeParse(out).success);
      assert.equal(out.diagnostics.ranking, 'neural');
      assert.equal(out.diagnostics.rerankerFallback, undefined);
      assert.equal(out.diagnostics.counts.pagesFetched, 4);
      const answer = answerEvidence(out);
      assert.ok(answer, JSON.stringify(out.evidence.map((e: { text: string }) => e.text.slice(0, 50))));
      assert.equal((answer as { rank: number }).rank, 1);
      assert.equal(out.sources.find((s: { id: string }) => s.id === (answer as { source: string }).source).url, 'https://answer.fixture.example/page');
      assertVerbatim(out, pages);

      const health = await fetch(`${baseUrl}/health/search`).then((r) => r.json());
      assert.deepEqual(health.reranker, { configured: 'neural', loaded: true, lastFallback: null });
    });
    assert.equal(fake.calls.create, 1);
  } finally {
    await model.cleanup();
  }
});

test('e2e: a load failure gives a normal lexical result with rerankerFallback; health reports it', async () => {
  const fake = fakeModules({ runtimeImportError: new Error('missing') });
  const reranker = createConfiguredReranker({ reranker: 'neural', rerankerModelDir: '/nonexistent' }, silentLogger, fake.internals);
  await withRerankerApp({ WEB_SEARCH_RERANKER: 'neural' }, reranker, async (baseUrl) => {
    const result = await callTool(baseUrl, 'web_search', { query: E2E_QUERY });
    assert.ok(!result.isError);
    const out = result.structuredContent;
    assert.equal(out.status, 'ok');
    assert.equal(out.diagnostics.ranking, 'lexical');
    assert.equal(out.diagnostics.rerankerFallback, 'deps_missing');
    assert.ok(out.evidence.length > 0);
    assert.equal(answerEvidence(out), undefined);
    const health = await fetch(`${baseUrl}/health/search`).then((r) => r.json());
    assert.deepEqual(health.reranker, { configured: 'neural', loaded: false, lastFallback: 'deps_missing' });
  });
});

// ── Lexical configuration never loads the optional packages (child process) ───────────────────

const CHILD = `
import { registerHooks, createRequire } from 'node:module';
const resolved = [];
registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); resolved.push(r.url); return r; } });
const { createSearchServices } = await import('./src/search/web-search.ts');
const { searchTestConfig } = await import('./test/search-app-helpers.ts');
const reranker = process.env.CHILD_RERANKER;
const config = searchTestConfig({ SEARXNG_BASE_URL: 'http://127.0.0.1:9', WEB_SEARCH_RERANKER: reranker, WEB_SEARCH_RERANKER_MODEL_DIR: process.env.CHILD_MODEL_DIR });
const provider = { name: 'fake', probe: async () => ({ ok: true }), describe: async () => ({ engines: [] }), search: async () => ({ candidates: [], diagnostics: { timeRangeApplied: false, enginesUnresponsive: [] } }) };
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const services = createSearchServices(config, logger, { provider, searxngEngineUsage: null, searxngCache: null, searxngPacer: null });
const chunk = { sourceIndex: 0, index: 0, headingPath: ['H'], text: 'some text', kind: 'prose' };
const outcome = await services.reranker.rerank('query', [{ chunk, score: 1 }], { signal: new AbortController().signal, deadlineMs: 5000 });
const cache = Object.keys(createRequire(import.meta.url).cache);
const loaded = [...resolved, ...cache].filter((u) => /onnxruntime|@huggingface[\\\\/]tokenizers/.test(u));
console.log(JSON.stringify({ outcome: { ranking: outcome.ranking, fallback: outcome.fallback ?? null }, loaded: [...new Set(loaded)].length }));
`;

async function runChild(reranker: 'lexical' | 'neural', modelDir: string): Promise<{ outcome: { ranking: string; fallback: string | null }; loaded: number }> {
  const { stdout } = await promisify(execFile)(process.execPath, ['--no-warnings', '--import', 'tsx', '--input-type=module', '-e', CHILD], {
    cwd: ROOT,
    env: { ...process.env, CHILD_RERANKER: reranker, CHILD_MODEL_DIR: modelDir, NODE_TEST_CONTEXT: '' },
    timeout: 60_000
  });
  return JSON.parse(stdout.trim().split('\n').at(-1) as string);
}

async function optionalPackagesInstalled(): Promise<boolean> {
  try {
    const runtime = 'onnxruntime-node';
    const tokenizers = '@huggingface/tokenizers';
    await import(runtime);
    await import(tokenizers);
    return true;
  } catch {
    return false;
  }
}

test('lexical configuration: a child process never loads onnxruntime-node or @huggingface/tokenizers', async () => {
  const missingDir = path.join(os.tmpdir(), 'wfm-no-model-here');
  const lexical = await runChild('lexical', missingDir);
  assert.deepEqual(lexical, { outcome: { ranking: 'lexical', fallback: null }, loaded: 0 });

  // Control: the same probe does see the packages when neural is configured (if installed).
  const neural = await runChild('neural', missingDir);
  if (await optionalPackagesInstalled()) {
    assert.ok(neural.loaded > 0, 'the detection works');
    assert.equal(neural.outcome.fallback, 'model_missing');
  } else {
    assert.equal(neural.loaded, 0);
    assert.equal(neural.outcome.fallback, 'deps_missing');
  }
});

// ── Real model (skipped unless the optional packages and models/reranker exist) ───────────────

async function realModelSkipReason(): Promise<string | undefined> {
  if (!(await optionalPackagesInstalled())) return 'optional packages not installed (npm install, without --omit=optional)';
  try {
    await fs.access(path.join(REAL_MODEL_DIR, 'onnx', 'model_qint8_arm64.onnx'));
  } catch {
    return 'models/reranker not provisioned (npm run search:provision-model)';
  }
  return undefined;
}

const realSkip = await realModelSkipReason();
if (realSkip) console.log(`# real-model reranker tests skipped: ${realSkip}`);

const RELEVANT =
  'Readiness probes decide whether a container is ready to receive traffic from a Service; a failing readiness probe removes the pod from the endpoints. Liveness probes decide whether the container should be restarted; a failing liveness probe makes the kubelet kill and restart it.';
const IRRELEVANT = 'Preheat the oven to 180 degrees. Mix two cups of flour with a pinch of salt, add the butter and knead the dough for ten minutes before baking.';
const REAL_QUERY = 'kubernetes readiness probe vs liveness probe';

test('real model: loads, ranks a relevant passage above an irrelevant one, 32 pairs under 1.5 s', { skip: realSkip }, async () => {
  const { lines, logger } = recordingLogger();
  const reranker = createNeuralReranker({ modelDir: REAL_MODEL_DIR, logger });
  const outcome = await reranker.rerank(REAL_QUERY, [scoredChunk(0, IRRELEVANT), scoredChunk(1, RELEVANT)], LONG);
  assert.deepEqual(lines, [], 'no load warning');
  assert.equal(reranker.status().loaded, true);
  assert.equal(outcome.ranking, 'neural');
  assert.equal(outcome.rerankedCount, 2);
  assert.deepEqual(texts(outcome), [RELEVANT, IRRELEVANT]);

  const passage = `${RELEVANT} ${IRRELEVANT} ${RELEVANT}`.slice(0, 900);
  const shortlist = Array.from({ length: 32 }, (_, i) => scoredChunk(i, `${i}. ${passage}`, { headingPath: ['Kubernetes', 'Probes'] }));
  const started = performance.now();
  const many = await reranker.rerank(REAL_QUERY, shortlist, LONG);
  const elapsed = performance.now() - started;
  assert.equal(many.rerankedCount, 32);
  assert.equal(many.fallback, undefined);
  assert.ok(elapsed < 1_500, `32 pairs took ${Math.round(elapsed)} ms`);
});

test('real model: a corrupted copy in a temp directory → model_integrity_failed', { skip: realSkip }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wfm-reranker-corrupt-'));
  try {
    await fs.cp(REAL_MODEL_DIR, root, { recursive: true });
    const file = path.join(root, 'onnx', 'model_qint8_arm64.onnx');
    const bytes = await fs.readFile(file);
    bytes[bytes.length >> 1] ^= 0xff;
    await fs.writeFile(file, bytes);
    const { lines, logger } = recordingLogger();
    const neural = createNeuralReranker({ modelDir: root, logger });
    await rejectsWith(neural.rerank(REAL_QUERY, [scoredChunk(0, RELEVANT)], LONG), 'model_integrity_failed');
    assert.equal(lines.length, 1);
    const wrapped = withFallback(createNeuralReranker({ modelDir: root, logger: silentLogger }), createLexicalReranker());
    assert.equal((await wrapped.rerank(REAL_QUERY, [scoredChunk(0, RELEVANT)], LONG)).fallback, 'model_integrity_failed');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('real model: the search pipeline reports ranking neural (fixture pages, no network)', { skip: realSkip }, async () => {
  // Warm the shared per-process session so the first search does not spend its stage deadline loading.
  await createNeuralReranker({ modelDir: REAL_MODEL_DIR, logger: silentLogger }).rerank(REAL_QUERY, [scoredChunk(0, RELEVANT)], LONG);
  await withRerankerApp({ WEB_SEARCH_RERANKER: 'neural', WEB_SEARCH_RERANKER_MODEL_DIR: REAL_MODEL_DIR }, undefined, async (baseUrl, pages) => {
    const result = await callTool(baseUrl, 'web_search', { query: E2E_QUERY });
    assert.ok(!result.isError, JSON.stringify(result));
    const out = result.structuredContent;
    assert.ok(webSearchOutputSchema.safeParse(out).success);
    assert.equal(out.diagnostics.ranking, 'neural');
    assert.equal(out.diagnostics.rerankerFallback, undefined);
    assert.ok(out.evidence.length > 0);
    assertVerbatim(out, pages);
    const health = await fetch(`${baseUrl}/health/search`).then((r) => r.json());
    assert.deepEqual(health.reranker, { configured: 'neural', loaded: true, lastFallback: null });
  });
});

test('real configuration: missing or corrupted model → a normal lexical result with the reason', async () => {
  const installed = await optionalPackagesInstalled();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wfm-reranker-pipeline-'));
  try {
    const cases: { dir: string; reason: RerankerFallbackReason }[] = [{ dir: path.join(root, 'missing'), reason: installed ? 'model_missing' : 'deps_missing' }];
    if (installed && !realSkip) {
      const corrupt = path.join(root, 'corrupt');
      await fs.cp(REAL_MODEL_DIR, corrupt, { recursive: true });
      await fs.writeFile(path.join(corrupt, 'tokenizer.json'), '{}');
      cases.push({ dir: corrupt, reason: 'model_integrity_failed' });
    }
    for (const c of cases) {
      await withRerankerApp({ WEB_SEARCH_RERANKER: 'neural', WEB_SEARCH_RERANKER_MODEL_DIR: c.dir }, undefined, async (baseUrl, pages) => {
        const result = await callTool(baseUrl, 'web_search', { query: E2E_QUERY });
        assert.ok(!result.isError, JSON.stringify(result));
        const out = result.structuredContent;
        assert.equal(out.status, 'ok');
        assert.equal(out.diagnostics.ranking, 'lexical');
        assert.equal(out.diagnostics.rerankerFallback, c.reason);
        assert.ok(out.evidence.length > 0);
        assertVerbatim(out, pages);
      });
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the default manifest is the tracked one and names the arm64 int8 model', async () => {
  const manifest = JSON.parse(await fs.readFile(DEFAULT_MANIFEST_PATH, 'utf8'));
  assert.equal(path.relative(ROOT, DEFAULT_MANIFEST_PATH), path.join('config', 'reranker-model.json'));
  assert.equal(manifest.model, 'onnx/model_qint8_arm64.onnx');
  assert.ok(manifest.files.some((f: { path: string }) => f.path === 'tokenizer.json'));
  assert.ok(manifest.files.some((f: { path: string }) => f.path === 'tokenizer_config.json'));
});
