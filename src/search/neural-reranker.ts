import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Logger } from '../utils/logger.js';
import type { Chunk, ScoredChunk } from './chunker.js';
import { LimitBusyError, RERANK_JOBS_QUEUED, RERANK_JOBS_RUNNING, Semaphore } from './limits.js';
import {
  createLexicalReranker,
  RerankerFallbackError,
  withFallback,
  type Reranker,
  type RerankerFallbackReason,
  type RerankerStatus,
  type RerankOutcome
} from './reranker.js';

/**
 * Optional cross-encoder reranker (docs/web-search/05-retrieval-and-ranking.md#neural-reranking,
 * ADR-06): `onnxruntime-node` with `@huggingface/tokenizers`, both optional dependencies.
 *
 * - Nothing is imported or read at construction. The first `rerank` loads behind a single-flight
 *   promise: dynamic imports (`deps_missing`), manifest and files (`model_missing`), SHA-256 of
 *   every file it reads (`model_integrity_failed`), then tokenizer and session (`load_failed`). The
 *   session is created once per process; a failed load is remembered and logged once.
 * - An error from `session.run` after a successful load is not a load failure: the session exists
 *   and may work for the next request (a transient native error), so it is not remembered. The
 *   reason enum has no inference entry, so that request reports `load_failed`, the closest fit.
 *   It is logged at `warn` once when scoring starts failing (the first time, or the first time
 *   after a request scored successfully) and at `debug` while it keeps failing, so a model that
 *   always fails at inference costs one pair and no log noise per request. `/health/search` then
 *   shows `loaded: true` with `lastFallback: 'load_failed'`, which clears on the next success.
 * - Pairs are encoded here, not by the tokenizer library: `[CLS] q [SEP] p [SEP]`, query cut to 64
 *   tokens, passage cut so the pair fits in 512. One pair per `session.run`, then a `setImmediate`.
 * - One job runs, two wait, a third gets `busy`. The stage deadline (or an abort) returns the
 *   scored prefix sorted by score followed by the unscored rest in input (BM25) order.
 *
 * Errors surface as `RerankerFallbackError`; `withFallback` turns them into a lexical outcome.
 */

export const QUERY_MAX_TOKENS = 64;
export const PAIR_MAX_TOKENS = 512;
/** [CLS], [SEP], [SEP]. */
const SPECIAL_TOKENS_PER_PAIR = 3;
const TOKENIZER_FILE = 'tokenizer.json';
const TOKENIZER_CONFIG_FILE = 'tokenizer_config.json';
const RUNTIME_MODULE = 'onnxruntime-node';
const TOKENIZERS_MODULE = '@huggingface/tokenizers';

/** The tracked manifest (M5-T1), resolved from this file so it works from src/ and dist/. */
export const DEFAULT_MANIFEST_PATH = fileURLToPath(new URL('../../config/reranker-model.json', import.meta.url));

/** Session options from 05 — Neural reranking (runtime). */
export function sessionOptions(threads: number): Record<string, unknown> {
  return {
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    executionMode: 'sequential',
    graphOptimizationLevel: 'all',
    enableCpuMemArena: true
  };
}

// ── The parts of the two optional packages this file uses ─────────────────────────────────────

export interface OrtTensorLike {
  readonly data: ArrayLike<number | bigint>;
}

export interface OrtSessionLike {
  readonly outputNames?: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike>>;
}

export interface OrtModuleLike {
  readonly InferenceSession: { create(model: Uint8Array, options: Record<string, unknown>): Promise<OrtSessionLike> };
  readonly Tensor: new (type: 'int64', data: BigInt64Array, dims: readonly number[]) => unknown;
}

export interface TokenizerLike {
  encode(text: string, options: { add_special_tokens: boolean }): { ids: readonly number[] };
  token_to_id(token: string): number | undefined;
}

export interface TokenizersModuleLike {
  readonly Tokenizer: new (tokenizerJson: object, tokenizerConfig: object) => TokenizerLike;
}

/** Internal seam for tests: replace the two dynamic imports with fakes. Not operator configuration. */
export interface NeuralRerankerInternals {
  readonly importRuntime?: () => Promise<OrtModuleLike>;
  readonly importTokenizers?: () => Promise<TokenizersModuleLike>;
}

export interface NeuralRerankerOptions {
  /** Operator-configured directory (`WEB_SEARCH_RERANKER_MODEL_DIR`). */
  readonly modelDir: string;
  /** Default: the tracked `config/reranker-model.json`. */
  readonly manifestPath?: string;
  readonly logger: Logger;
  /** `intraOpNumThreads`. */
  readonly threads?: number;
}

export interface NeuralReranker extends Reranker {
  status(): RerankerStatus;
}

// ── Pair encoding ─────────────────────────────────────────────────────────────────────────────

export interface EncodedPair {
  readonly inputIds: readonly number[];
  readonly tokenTypeIds: readonly number[];
  readonly attentionMask: readonly number[];
}

export interface PairTokenizer {
  /** Token ids without special tokens. */
  encode(text: string): readonly number[];
  readonly clsId: number;
  readonly sepId: number;
}

/**
 * `[CLS] q [SEP] p [SEP]`: query cut to 64 tokens, passage cut to `512 − 3 − queryLength`, so both
 * separators survive truncation. Type ids 0 for `[CLS] q [SEP]`, 1 for `p [SEP]`; mask all ones.
 */
export function encodePair(tokenizer: PairTokenizer, query: string, passage: string): EncodedPair {
  const q = tokenizer.encode(query).slice(0, QUERY_MAX_TOKENS);
  const p = tokenizer.encode(passage).slice(0, Math.max(0, PAIR_MAX_TOKENS - SPECIAL_TOKENS_PER_PAIR - q.length));
  const inputIds = [tokenizer.clsId, ...q, tokenizer.sepId, ...p, tokenizer.sepId];
  const first = q.length + 2;
  return {
    inputIds,
    tokenTypeIds: inputIds.map((_, i) => (i < first ? 0 : 1)),
    attentionMask: inputIds.map(() => 1)
  };
}

/** The text the model scores for a passage: its heading path, a newline, then the passage. */
export function passageText(chunk: Chunk): string {
  return chunk.headingPath.join(' > ') + '\n' + chunk.text;
}

// ── Manifest and integrity ────────────────────────────────────────────────────────────────────

interface ManifestFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

interface Manifest {
  readonly model: string;
  readonly files: readonly ManifestFile[];
}

function parseManifest(text: string): Manifest {
  const raw = JSON.parse(text) as { model?: unknown; files?: unknown };
  if (typeof raw.model !== 'string' || !Array.isArray(raw.files)) throw new Error('manifest: model or files missing');
  const files = raw.files.map((entry: { path?: unknown; bytes?: unknown; sha256?: unknown }) => {
    if (
      typeof entry?.path !== 'string' ||
      !Number.isSafeInteger(entry.bytes) ||
      (entry.bytes as number) < 0 ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(entry.sha256)
    ) {
      throw new Error('manifest: invalid file entry');
    }
    return { path: entry.path, bytes: entry.bytes as number, sha256: entry.sha256 };
  });
  return { model: raw.model, files };
}

/** A manifest path, resolved inside `modelDir`; refuses absolute paths and traversal. */
function resolveInside(modelDir: string, relative: string): string {
  const parts = relative.split('/');
  if (path.isAbsolute(relative) || relative.includes('\\') || parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('manifest: unsafe path');
  }
  return path.join(modelDir, ...parts);
}

class LoadError extends Error {
  constructor(
    readonly reason: RerankerFallbackReason,
    message: string
  ) {
    super(message);
  }
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Reads the model and the named files from the manifest; every byte the loader uses is
 * hash-checked first, and the checked bytes are what is loaded (no second read).
 */
async function readVerified(
  modelDir: string,
  manifestPath: string,
  names: readonly string[]
): Promise<{ readonly model: Buffer; readonly files: Map<string, Buffer> }> {
  let manifest: Manifest;
  let entries: { name: string; entry: ManifestFile; file: string }[];
  try {
    manifest = parseManifest(await fs.readFile(manifestPath, 'utf8'));
    entries = [manifest.model, ...names].map((name) => {
      const entry = manifest.files.find((file) => file.path === name);
      if (!entry) throw new Error(`manifest: ${name} not listed`);
      return { name, entry, file: resolveInside(modelDir, name) };
    });
  } catch (error) {
    // Without a usable manifest nothing can be verified, so nothing is loaded.
    throw new LoadError('model_integrity_failed', errorMessage(error));
  }

  // Existence first, so a partly provisioned directory reports `model_missing`.
  for (const { name, file } of entries) {
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) throw new Error('not a file');
    } catch (error) {
      throw new LoadError('model_missing', `${name}: ${errorMessage(error)}`);
    }
  }

  const contents = new Map<string, Buffer>();
  for (const { name, entry, file } of entries) {
    const stat = await fs.stat(file);
    if (stat.size !== entry.bytes) throw new LoadError('model_integrity_failed', `${name}: ${stat.size} bytes, expected ${entry.bytes}`);
    const bytes = await fs.readFile(file);
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== entry.bytes || actual !== entry.sha256) {
      throw new LoadError('model_integrity_failed', `${name}: sha256 ${actual}, expected ${entry.sha256}`);
    }
    contents.set(name, bytes);
  }

  return { model: contents.get(manifest.model) as Buffer, files: contents };
}

// ── Loading ───────────────────────────────────────────────────────────────────────────────────

interface LoadedModel {
  readonly tokenizer: PairTokenizer;
  score(pair: EncodedPair): Promise<number>;
}

type LoadResult = { readonly ok: true; readonly model: LoadedModel } | { readonly ok: false; readonly reason: RerankerFallbackReason };

const moduleNamespace = <T>(namespace: Record<string, unknown>, key: string): T =>
  (key in namespace ? namespace : (namespace.default as Record<string, unknown> | undefined) ?? namespace) as T;

// The specifiers are variables so the build does not need the optional packages' types.
const defaultImportRuntime = async () => moduleNamespace<OrtModuleLike>(await import(RUNTIME_MODULE), 'InferenceSession');
const defaultImportTokenizers = async () => moduleNamespace<TokenizersModuleLike>(await import(TOKENIZERS_MODULE), 'Tokenizer');

async function loadModel(
  modelDir: string,
  manifestPath: string,
  threads: number,
  internals: NeuralRerankerInternals
): Promise<LoadedModel> {
  let ort: OrtModuleLike;
  let tokenizers: TokenizersModuleLike;
  try {
    ort = await (internals.importRuntime ?? defaultImportRuntime)();
    tokenizers = await (internals.importTokenizers ?? defaultImportTokenizers)();
  } catch (error) {
    throw new LoadError('deps_missing', errorMessage(error));
  }

  let verified: { readonly model: Buffer; readonly files: Map<string, Buffer> };
  try {
    verified = await readVerified(modelDir, manifestPath, [TOKENIZER_FILE, TOKENIZER_CONFIG_FILE]);
  } catch (error) {
    if (error instanceof LoadError) throw error;
    throw new LoadError('model_missing', errorMessage(error));
  }

  try {
    const { files } = verified;
    const tokenizerConfig = JSON.parse((files.get(TOKENIZER_CONFIG_FILE) as Buffer).toString('utf8')) as Record<string, unknown>;
    const library = new tokenizers.Tokenizer(JSON.parse((files.get(TOKENIZER_FILE) as Buffer).toString('utf8')), tokenizerConfig);
    const special = (key: string, fallback: string) => {
      const token = typeof tokenizerConfig[key] === 'string' ? (tokenizerConfig[key] as string) : fallback;
      const id = library.token_to_id(token);
      if (typeof id !== 'number') throw new Error(`tokenizer has no id for ${token}`);
      return id;
    };
    const tokenizer: PairTokenizer = {
      clsId: special('cls_token', '[CLS]'),
      sepId: special('sep_token', '[SEP]'),
      encode: (text) => library.encode(text, { add_special_tokens: false }).ids
    };

    const session = await ort.InferenceSession.create(verified.model, sessionOptions(threads));
    files.clear();
    const output = session.outputNames?.[0] ?? 'logits';
    const tensor = (values: readonly number[]) => new ort.Tensor('int64', BigInt64Array.from(values, (v) => BigInt(v)), [1, values.length]);
    return {
      tokenizer,
      async score(pair) {
        const result = await session.run({
          input_ids: tensor(pair.inputIds),
          attention_mask: tensor(pair.attentionMask),
          token_type_ids: tensor(pair.tokenTypeIds)
        });
        const logits = result.logits ?? result[output];
        return Number(logits?.data[0]);
      }
    };
  } catch (error) {
    throw new LoadError('load_failed', errorMessage(error));
  }
}

/** Real (non-seam) loads are shared per model directory and manifest: one session per process. */
const processLoads = new Map<string, Promise<LoadResult>>();

// ── The reranker ──────────────────────────────────────────────────────────────────────────────

export function createNeuralReranker(options: NeuralRerankerOptions, internals: NeuralRerankerInternals = {}): NeuralReranker {
  const modelDir = path.resolve(options.modelDir);
  const manifestPath = path.resolve(options.manifestPath ?? DEFAULT_MANIFEST_PATH);
  const threads = options.threads ?? 2;
  const seamed = internals.importRuntime !== undefined || internals.importTokenizers !== undefined;
  const jobs = new Semaphore(RERANK_JOBS_RUNNING, RERANK_JOBS_QUEUED);
  let loading: Promise<LoadResult> | undefined;
  let settled: LoadResult | undefined;
  /** Scoring has failed since the last request that scored successfully (warn once per run of failures). */
  let inferenceFailing = false;

  const load = (): Promise<LoadResult> => {
    if (loading) return loading;
    const start = (): Promise<LoadResult> =>
      loadModel(modelDir, manifestPath, threads, internals).then(
        (model): LoadResult => ({ ok: true, model }),
        (error: unknown): LoadResult => {
          const reason = error instanceof LoadError ? error.reason : 'load_failed';
          options.logger.warn('Neural reranker unavailable; ranking stays lexical until restart', { reason, detail: errorMessage(error) });
          return { ok: false, reason };
        }
      );
    const key = `${modelDir}\0${manifestPath}\0${threads}`;
    if (seamed) {
      loading = start();
    } else {
      loading = processLoads.get(key) ?? start();
      processLoads.set(key, loading);
    }
    void loading.then((result) => (settled = result));
    return loading;
  };

  const unchanged = (shortlist: readonly ScoredChunk[], fallback: RerankerFallbackReason): RerankOutcome => ({
    ranked: shortlist,
    ranking: 'lexical',
    rerankedCount: 0,
    fallback
  });

  return {
    status: () => ({ configured: 'neural', loaded: settled?.ok === true, lastFallback: null }),

    async rerank(query, shortlist, { signal, deadlineMs }) {
      const deadlineAt = Date.now() + Math.max(0, deadlineMs);
      if (settled && !settled.ok) throw new RerankerFallbackError(settled.reason);
      if (shortlist.length === 0) return { ranked: shortlist, ranking: 'lexical', rerankedCount: 0 };

      let release: () => void;
      try {
        release = await jobs.acquire({ signal, timeoutMs: deadlineAt - Date.now() });
      } catch (error) {
        return unchanged(shortlist, error instanceof LimitBusyError && error.reason === 'queue_full' ? 'busy' : 'deadline');
      }

      try {
        const loaded = await untilDeadline(load(), deadlineAt, signal);
        if (loaded === undefined) return unchanged(shortlist, 'deadline'); // the load goes on for the next request
        if (!loaded.ok) throw new RerankerFallbackError(loaded.reason);
        const { model } = loaded;

        const scores: number[] = [];
        try {
          for (const scored of shortlist) {
            if (signal.aborted || Date.now() >= deadlineAt) break;
            const score = await model.score(encodePair(model.tokenizer, query, passageText(scored.chunk)));
            scores.push(Number.isFinite(score) ? score : Number.NEGATIVE_INFINITY);
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        } catch (error) {
          const meta = { reason: 'load_failed', detail: errorMessage(error) };
          if (inferenceFailing) options.logger.debug('Neural rerank failed again; this request uses lexical order', meta);
          else options.logger.warn('Neural rerank failed; this request uses lexical order', meta);
          inferenceFailing = true;
          throw new RerankerFallbackError('load_failed');
        }
        if (scores.length > 0) inferenceFailing = false;

        return assemble(shortlist, scores);
      } finally {
        release();
      }
    }
  };
}

/** Scored prefix by score (ties keep input order), then the unscored rest in input order. */
function assemble(shortlist: readonly ScoredChunk[], scores: readonly number[]): RerankOutcome {
  const scored = scores
    .map((score, i) => ({ score, i }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(({ i }) => shortlist[i] as ScoredChunk);
  const ranked = [...scored, ...shortlist.slice(scores.length)];
  return {
    ranked,
    ranking: scores.length > 0 ? 'neural' : 'lexical',
    rerankedCount: scores.length,
    ...(scores.length < shortlist.length ? { fallback: 'deadline' as const } : {})
  };
}

/** Resolves with the promise's value, or `undefined` once the deadline passes or the signal aborts. */
function untilDeadline<T>(promise: Promise<T>, deadlineAt: number, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      finish();
      resolve(undefined);
    };
    const timer = setTimeout(onAbort, Math.max(0, deadlineAt - Date.now()));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        finish();
        resolve(value);
      },
      (error: unknown) => {
        finish();
        reject(error);
      }
    );
  });
}

/**
 * The reranker the server uses (02 — service construction): `neural` → the cross-encoder behind
 * `withFallback`, so every failure ranks lexically; otherwise the lexical one, and the optional
 * packages are never imported.
 */
export function createConfiguredReranker(
  config: { readonly reranker: 'lexical' | 'neural'; readonly rerankerModelDir: string },
  logger: Logger,
  internals: NeuralRerankerInternals & { readonly manifestPath?: string } = {}
): Reranker {
  if (config.reranker !== 'neural') return createLexicalReranker();
  const { manifestPath, ...seams } = internals;
  return withFallback(createNeuralReranker({ modelDir: config.rerankerModelDir, logger, ...(manifestPath ? { manifestPath } : {}) }, seams), createLexicalReranker());
}
