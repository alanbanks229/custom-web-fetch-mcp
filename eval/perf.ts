import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance, type IntervalHistogram } from 'node:perf_hooks';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadConfig } from '../src/config.js';
import { createDocumentService } from '../src/services/document.js';
import { createRobotsPolicy } from '../src/services/robots.js';
import { webSearchInputSchema, type WebSearchInput, type WebSearchResult } from '../src/search/contract.js';
import { DEFAULT_MANIFEST_PATH, createConfiguredReranker, createNeuralReranker } from '../src/search/neural-reranker.js';
import type { Reranker } from '../src/search/reranker.js';
import { SearchProviderError, type EngineFailureReason, type SearchProvider, type SearchProviderErrorKind } from '../src/search/types.js';
import { createSearchServices, toSearchToolError } from '../src/search/web-search.js';
import type { Logger } from '../src/utils/logger.js';
import { EVAL_DIR, REPORTS_DIR, SNAPSHOTS_DIR, loadTasks, parseFlags, type EvalTask, type ProviderRecord, type SnapshotManifest, type TaskSnapshot } from './common.js';
import { meteredEnvProblems } from './snapshot.js';

/**
 * `npm run eval:perf` (M5-T3; 07 — Performance targets, "How to measure").
 *
 * - 30 queries: the core held-out tasks without NA-2 and NA-3 (the G4-H task set), fixed in advance.
 * - Provider responses are replayed from a snapshot, each delayed by its recorded latency: nothing
 *   is sent to SearXNG or any other search engine (the SearXNG provider is never constructed).
 * - Pages are fetched live through the production guarded document service (SSRF guard, robots.txt,
 *   User-Agent, per-host limits), built by the production `createSearchServices`.
 * - Runs, once with `WEB_SEARCH_RERANKER=lexical` and once with `neural`:
 *     cold         one new process per query (empty caches, model not loaded);
 *     warm         one process; the model is loaded first, every query gets a fresh service bundle
 *                  (fresh robots.txt cache and limits), the model session is shared;
 *     concurrency  one process, one service bundle, model loaded, 7 searches started together
 *                  (exercises the two search slots, the queue, the busy rejection and the reranker queue).
 * - Per search: the stage timings the server logs ("Search completed": provider, fetch, convert,
 *   retrieval, chunk, lexical, rerank, pack, total) plus queue (call → first provider request);
 *   event-loop delay from `monitorEventLoopDelay` (10 ms resolution) over the search and over the
 *   rerank stage alone; RSS sampled every 100 ms (peak) and before/after; CPU time.
 *
 * Writes `eval/reports/<UTC date>-perf.md` (numbers and task ids only) and the raw per-search
 * records to `eval/private/<UTC date>-perf.json` (git-ignored).
 */

const RESOLUTION_MS = 10;
const RSS_SAMPLE_MS = 100;
const CONCURRENCY = 7;
const DEFAULT_PAUSE_MS = 1_000;
const SEARCH_SAFETY_TIMEOUT_MS = 60_000;
const PERF_TASKS_EXCLUDED = new Set(['NA-2', 'NA-3']);
const PERF_QUERIES = 30;
const RESULT_PREFIX = 'PERF_RESULT ';
const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_DIR = path.resolve(EVAL_DIR, '..');
const DEFAULT_MODEL_DIR = path.join(REPO_DIR, 'models', 'reranker');
const PRIVATE_DIR = path.join(EVAL_DIR, 'private');

export type RerankerMode = 'lexical' | 'neural';
export type RunKind = 'cold' | 'warm' | 'concurrency';

/** The fixed perf task set: core held-out tasks without NA-2 and NA-3, in file order. */
export function perfTasks(tasks: readonly EvalTask[]): EvalTask[] {
  return tasks.filter((task) => (task.set ?? 'core') === 'core' && task.split === 'heldout' && !PERF_TASKS_EXCLUDED.has(task.id));
}

/** Production defaults: the task's arguments only (no maxPages override). */
export function perfInput(task: EvalTask): WebSearchInput {
  return webSearchInputSchema.parse({ query: task.query, ...task.args });
}

// ── Provider replay ───────────────────────────────────────────────────────────────────────────

const ENGINE_REASONS = new Set<EngineFailureReason>(['access_denied', 'captcha', 'rate_limited', 'timeout', 'http_error', 'connection_error', 'parse_error', 'crash', 'other']);
const PROVIDER_ERRORS = new Set<string>(['unreachable', 'timeout', 'json_disabled', 'rate_limited', 'local_rate_limit', 'bad_request', 'server_error', 'invalid_response']);

export interface ReplayStats {
  readonly misses: string[];
  /** Query text → time (performance.now) of the first provider request for it. */
  readonly firstRequestAt: Map<string, number>;
}

/**
 * A SearchProvider that answers from recorded responses (matched by the query as sent and its
 * index), after the recorded latency. It never opens a connection.
 */
export function replayProvider(snapshots: readonly TaskSnapshot[], stats: ReplayStats): SearchProvider {
  const byKey = new Map<string, ProviderRecord>();
  for (const snapshot of snapshots) for (const record of snapshot.provider) byKey.set(`${record.queryIndex}\0${record.query}`, record);
  return {
    name: 'searxng',
    probe: async () => ({ kind: 'ready' }),
    describe: async () => ({ engines: [] }),
    async search(request, options) {
      if (!stats.firstRequestAt.has(request.query)) stats.firstRequestAt.set(request.query, performance.now());
      const record = byKey.get(`${request.queryIndex}\0${request.query}`);
      if (!record) {
        stats.misses.push(request.query);
        throw new SearchProviderError('invalid_response', 'not in snapshot');
      }
      await sleepMs(record.ms, undefined, { signal: options.signal });
      if (!record.ok) {
        const kind = (PROVIDER_ERRORS.has(record.error ?? '') ? record.error : 'server_error') as SearchProviderErrorKind;
        throw new SearchProviderError(kind, `recorded ${record.error ?? 'error'}`);
      }
      return {
        candidates: record.candidates,
        diagnostics: {
          provider: 'searxng',
          enginesResponded: record.enginesResponded,
          enginesUnresponsive: record.enginesUnresponsive.map((entry) => ({
            engine: entry.engine,
            reason: (ENGINE_REASONS.has(entry.reason as EngineFailureReason) ? entry.reason : 'other') as EngineFailureReason
          })),
          latencyMs: record.ms,
          timeRangeApplied: record.timeRangeApplied
        }
      };
    }
  };
}

// ── Measurement ───────────────────────────────────────────────────────────────────────────────

/** Event-loop delay in ms above the timer resolution (a sample of 10 ms means no stall). */
const stallMs = (ns: number) => Math.max(0, ns / 1e6 - RESOLUTION_MS);

export interface LoopStats {
  readonly samples: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

function loopStats(histogram: IntervalHistogram): LoopStats {
  if (histogram.count === 0) return { samples: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  return {
    samples: histogram.count,
    p50: stallMs(histogram.percentile(50)),
    p95: stallMs(histogram.percentile(95)),
    p99: stallMs(histogram.percentile(99)),
    max: stallMs(histogram.max)
  };
}

/**
 * One rerank window's event-loop delay distribution: the histogram's sample count and its
 * percentile points (fraction of samples ≤ value, in ns). Node cannot merge interval histograms,
 * and toggling one histogram on and off records the gap between windows as a delay, so every
 * window gets a fresh histogram and windows are pooled from these points.
 */
export interface WindowDistribution {
  readonly count: number;
  readonly maxNs: number;
  readonly points: readonly (readonly [number, number])[];
}

function windowDistribution(histogram: IntervalHistogram): WindowDistribution {
  const points = [...histogram.percentiles].map(([p, v]) => [v, p / 100] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { count: histogram.count, maxNs: histogram.count ? histogram.max : 0, points };
}

/** Pooled stall percentiles over windows (each weighted by its sample count). */
export function pooledLoopStats(windows: readonly WindowDistribution[]): LoopStats {
  const used = windows.filter((w) => w.count > 0);
  const total = used.reduce((sum, w) => sum + w.count, 0);
  if (total === 0) return { samples: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const cdf = (w: WindowDistribution, x: number) => {
    let fraction = 0;
    for (const [value, f] of w.points) if (value <= x && f > fraction) fraction = f;
    return fraction;
  };
  const candidates = [...new Set(used.flatMap((w) => w.points.map(([value]) => value)))].sort((a, b) => a - b);
  const at = (q: number) => {
    for (const x of candidates) if (used.reduce((sum, w) => sum + w.count * cdf(w, x), 0) / total >= q - 1e-12) return x;
    return candidates.at(-1) as number;
  };
  return { samples: total, p50: stallMs(at(0.5)), p95: stallMs(at(0.95)), p99: stallMs(at(0.99)), max: stallMs(Math.max(...used.map((w) => w.maxNs))) };
}

class RssSampler {
  peak = process.memoryUsage().rss;
  private readonly timer: NodeJS.Timeout;
  constructor() {
    this.timer = setInterval(() => this.sample(), RSS_SAMPLE_MS);
  }
  sample(): number {
    const rss = process.memoryUsage().rss;
    if (rss > this.peak) this.peak = rss;
    return rss;
  }
  stop(): void {
    clearInterval(this.timer);
    this.sample();
  }
}

const mb = (bytes: number) => bytes / (1024 * 1024);

interface RerankWindows {
  active: number;
  current?: IntervalHistogram;
  readonly done: WindowDistribution[];
  readonly calls: { ms: number; ranking: string; fallback?: string; pairs: number; shortlist: number }[];
}

/**
 * Wraps the configured reranker: times each call and records event-loop delay while any rerank
 * call is in progress (overlapping calls in the concurrency run share one window).
 */
function instrumentReranker(inner: Reranker, windows: RerankWindows): Reranker {
  return {
    ...(inner.status ? { status: () => (inner.status as NonNullable<Reranker['status']>)() } : {}),
    async rerank(query, shortlist, options) {
      if (windows.active++ === 0) {
        windows.current = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
        windows.current.enable();
      }
      const started = performance.now();
      try {
        const outcome = await inner.rerank(query, shortlist, options);
        windows.calls.push({
          ms: performance.now() - started,
          ranking: outcome.ranking,
          ...(outcome.fallback ? { fallback: outcome.fallback } : {}),
          pairs: outcome.rerankedCount,
          shortlist: shortlist.length
        });
        return outcome;
      } finally {
        if (--windows.active === 0 && windows.current) {
          windows.current.disable();
          windows.done.push(windowDistribution(windows.current));
          windows.current = undefined;
        }
      }
    }
  };
}

export interface SearchRecord {
  readonly task: string;
  readonly mode: string;
  readonly outcome: 'ok' | 'error';
  readonly error?: string;
  readonly errorReason?: string;
  readonly status?: string;
  readonly ranking?: string;
  readonly rerankerFallback?: string;
  readonly pages?: { attempted: number; read: number };
  readonly passages?: number;
  /** Wall-clock of the call, measured here. */
  readonly wallMs: number;
  /** Call start → first provider request (readiness check and search-slot wait). */
  readonly queueMs?: number;
  /** As logged by the server ("Search completed" → ms). */
  readonly ms?: Record<string, number>;
  readonly rerankCalled: boolean;
  readonly rerankPairs?: number;
  readonly loop?: LoopStats;
  readonly cpuMs?: number;
  readonly rssBeforeMb?: number;
  readonly rssAfterMb?: number;
}

export interface ChildResult {
  readonly kind: RunKind;
  readonly reranker: RerankerMode;
  readonly searches: SearchRecord[];
  readonly rerankLoop: LoopStats;
  /** Every rerank window's distribution (pooled across processes for the cold runs). */
  readonly rerankWindows: readonly WindowDistribution[];
  readonly runLoop: LoopStats;
  readonly rss: { readonly startMb: number; readonly readyMb: number; readonly peakMb: number; readonly endMb: number };
  readonly cpuMs: number;
  readonly modelLoadMs?: number;
  readonly replayMisses: number;
}

interface ChildArgs {
  readonly kind: RunKind;
  readonly reranker: RerankerMode;
  readonly snapshotDir: string;
  readonly modelDir: string;
  readonly tasks: readonly string[];
  readonly pauseMs: number;
}

function capturingLogger(sink: Record<string, unknown>[]): Logger {
  const forward = (level: 'warn' | 'error') => (message: string, meta?: unknown) => process.stderr.write(`[${level}] ${message} ${meta ? JSON.stringify(meta) : ''}\n`);
  return {
    debug: () => {},
    info: (message, meta) => {
      if (message === 'Search completed' && meta && typeof meta === 'object') sink.push(meta as Record<string, unknown>);
    },
    warn: forward('warn'),
    error: forward('error')
  };
}

async function runChild(args: ChildArgs): Promise<ChildResult> {
  const sampler = new RssSampler();
  const startMb = mb(process.memoryUsage().rss);
  const cpuStart = process.cpuUsage();
  const runLoop = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  runLoop.enable();

  const all = loadTasks({ set: 'core' });
  const tasks = args.tasks.map((id) => all.find((task) => task.id === id) as EvalTask);
  const snapshots = tasks.map((task) => JSON.parse(readFileSync(path.join(args.snapshotDir, `${task.id}.json`), 'utf8')) as TaskSnapshot);
  const stats: ReplayStats = { misses: [], firstRequestAt: new Map() };
  const provider = replayProvider(snapshots, stats);

  // Curated environment, as eval:snapshot: no metered provider can be configured, nothing reads .env.
  const config = loadConfig({
    HOST: '127.0.0.1',
    WEB_SEARCH_ENABLED: 'true',
    WEB_SEARCH_GENERAL_PROVIDERS: 'searxng',
    SEARXNG_BASE_URL: 'http://127.0.0.1:3003', // never contacted: the provider is the replay above
    WEB_SEARCH_RERANKER: args.reranker,
    WEB_SEARCH_RERANKER_MODEL_DIR: args.modelDir
  });
  const logs: Record<string, unknown>[] = [];
  const logger = capturingLogger(logs);
  const windows: RerankWindows = { active: 0, done: [], calls: [] };
  const bundle = () => {
    if (!config.search?.enabled) throw new Error('search configuration invalid');
    const reranker = instrumentReranker(createConfiguredReranker(config.search, logger), windows);
    // Production document service with a fresh robots.txt policy (cache) per bundle.
    const documentService = createDocumentService(config, logger, { robots: createRobotsPolicy({ userAgent: config.userAgent }) });
    const services = createSearchServices(config, logger, { provider, documentService, reranker, searxngPacer: null, searxngCache: null, searxngEngineUsage: null });
    if (!services.webSearch) throw new Error('search services not built');
    return services.webSearch;
  };

  let modelLoadMs: number | undefined;
  if (args.reranker === 'neural' && args.kind !== 'cold') {
    // Warm: load the shared per-process session before the timed searches (same key as the server's).
    const started = performance.now();
    const probe = createNeuralReranker({ modelDir: args.modelDir, manifestPath: DEFAULT_MANIFEST_PATH, logger });
    const outcome = await probe.rerank('probe', [{ chunk: { sourceIndex: 0, index: 0, headingPath: [], text: 'probe', kind: 'prose' }, score: 1 }], {
      signal: new AbortController().signal,
      deadlineMs: 120_000
    });
    if (outcome.ranking !== 'neural') throw new Error(`model did not load (${outcome.fallback ?? 'unknown'})`);
    modelLoadMs = performance.now() - started;
  }
  const readyMb = mb(sampler.sample());

  const one = async (task: EvalTask, service: ReturnType<typeof bundle>, measureLoop: boolean): Promise<SearchRecord> => {
    const input = perfInput(task);
    const callsBefore = windows.calls.length;
    const logsBefore = logs.length;
    const rssBefore = mb(process.memoryUsage().rss);
    const cpu = process.cpuUsage();
    const searchLoop = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
    if (measureLoop) searchLoop.enable();
    const started = performance.now();
    let result: WebSearchResult | undefined;
    let error: { type: string; reason?: string } | undefined;
    try {
      result = await service(input, { signal: AbortSignal.timeout(SEARCH_SAFETY_TIMEOUT_MS), clientIp: '127.0.0.1' });
    } catch (caught) {
      const toolError = toSearchToolError(caught);
      error = { type: toolError.type, ...(toolError.info.reason ? { reason: toolError.info.reason } : {}) };
    }
    const wallMs = performance.now() - started;
    if (measureLoop) searchLoop.disable();
    const cpuUsed = process.cpuUsage(cpu);
    const primary = snapshots[tasks.indexOf(task)].provider.find((record) => record.queryIndex === 0);
    const first = primary ? stats.firstRequestAt.get(primary.query) : undefined;
    const log = result ? findLog(logs.slice(logsBefore), result, input) : undefined;
    const rerankCalls = windows.calls.slice(callsBefore);
    return {
      task: task.id,
      mode: input.mode,
      outcome: result ? 'ok' : 'error',
      ...(error ? { error: error.type, ...(error.reason ? { errorReason: error.reason } : {}) } : {}),
      ...(result
        ? {
            status: result.status,
            ranking: result.diagnostics.ranking,
            ...(result.diagnostics.rerankerFallback ? { rerankerFallback: result.diagnostics.rerankerFallback } : {}),
            pages: { attempted: result.diagnostics.counts.pagesAttempted, read: result.diagnostics.counts.pagesFetched },
            passages: result.diagnostics.counts.passages
          }
        : {}),
      wallMs,
      ...(first !== undefined && first >= started ? { queueMs: first - started } : {}),
      ...(log?.ms ? { ms: log.ms as Record<string, number> } : {}),
      // Sequential runs only: in the concurrency run calls interleave and are reported per run.
      rerankCalled: args.kind !== 'concurrency' && rerankCalls.length > 0,
      ...(args.kind !== 'concurrency' && rerankCalls.length ? { rerankPairs: rerankCalls.reduce((sum, call) => sum + call.pairs, 0) } : {}),
      ...(measureLoop ? { loop: loopStats(searchLoop) } : {}),
      ...(args.kind !== 'concurrency' ? { cpuMs: (cpuUsed.user + cpuUsed.system) / 1000 } : {}),
      rssBeforeMb: rssBefore,
      rssAfterMb: mb(process.memoryUsage().rss)
    };
  };

  const searches: SearchRecord[] = [];
  if (args.kind === 'concurrency') {
    const service = bundle();
    searches.push(...(await Promise.all(tasks.map((task) => one(task, service, false)))));
  } else {
    for (const [index, task] of tasks.entries()) {
      if (index > 0) await sleepMs(args.pauseMs);
      // Fresh bundle per query: caches and limits cleared; the model session is per process.
      searches.push(await one(task, bundle(), true));
    }
  }

  runLoop.disable();
  sampler.stop();
  const cpuUsed = process.cpuUsage(cpuStart);
  return {
    kind: args.kind,
    reranker: args.reranker,
    searches,
    rerankLoop: pooledLoopStats(windows.done),
    rerankWindows: windows.done,
    runLoop: loopStats(runLoop),
    rss: { startMb, readyMb, peakMb: mb(sampler.peak), endMb: mb(process.memoryUsage().rss) },
    cpuMs: (cpuUsed.user + cpuUsed.system) / 1000,
    ...(modelLoadMs !== undefined ? { modelLoadMs } : {}),
    replayMisses: stats.misses.length
  };
}

/**
 * The "Search completed" record of this result among those logged since the call started (the
 * request id is not in the result): matched by query length, mode, status, elapsed time and estimate.
 */
function findLog(logs: readonly Record<string, unknown>[], result: WebSearchResult, input: WebSearchInput): Record<string, unknown> | undefined {
  const matches = logs.filter((record) => {
    const ms = record.ms as { total?: number } | undefined;
    const budget = record.budget as { estimated?: number } | undefined;
    return (
      record.queryChars === input.query.length &&
      record.mode === input.mode &&
      record.status === result.status &&
      ms?.total === result.diagnostics.elapsedMs &&
      budget?.estimated === result.budget.estimated
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}

// ── Parent: orchestration and report ──────────────────────────────────────────────────────────

function spawnChild(args: ChildArgs): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '--import', 'tsx', THIS_FILE, '--child', JSON.stringify(args)], {
      cwd: REPO_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? os.tmpdir() }
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      const line = out.split('\n').find((l) => l.startsWith(RESULT_PREFIX));
      if (code !== 0 || !line) {
        reject(new Error(`child ${args.kind}/${args.reranker} exited ${code}: ${err.slice(-2000)}`));
        return;
      }
      if (err.trim()) process.stderr.write(err.split('\n').map((l) => (l ? `  [${args.kind}/${args.reranker}] ${l}` : l)).join('\n'));
      resolve(JSON.parse(line.slice(RESULT_PREFIX.length)) as ChildResult);
    });
  });
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

const fmt = (value: number | undefined, digits = 0) => (value === undefined || Number.isNaN(value) ? '–' : value.toFixed(digits));
const row = (cells: readonly (string | number)[]) => `| ${cells.map((cell) => String(cell).replace(/\|/g, '\\|')).join(' | ')} |`;
const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]) => [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');

const STAGES = ['queue', 'provider', 'fetch', 'convert', 'retrieval', 'chunk', 'lexical', 'rerank', 'pack', 'total'] as const;

function stageValue(search: SearchRecord, stage: (typeof STAGES)[number]): number | undefined {
  if (stage === 'queue') return search.queueMs;
  return search.ms?.[stage];
}

const maxOf = (values: readonly number[]) => (values.length ? Math.max(...values) : Number.NaN);

/** Results grouped by run and reranker, in run order (cold has one result per process). */
function groupsOf(results: readonly ChildResult[]): { key: string; kind: RunKind; reranker: RerankerMode; results: ChildResult[]; searches: SearchRecord[] }[] {
  const groups: { key: string; kind: RunKind; reranker: RerankerMode; results: ChildResult[]; searches: SearchRecord[] }[] = [];
  for (const result of results) {
    const key = `${result.kind} / ${result.reranker}`;
    let group = groups.find((g) => g.key === key);
    if (!group) groups.push((group = { key, kind: result.kind, reranker: result.reranker, results: [], searches: [] }));
    group.results.push(result);
    group.searches.push(...result.searches);
  }
  return groups;
}

function stageTable(results: readonly ChildResult[]): string {
  const rows: (string | number)[][] = [];
  for (const group of groupsOf(results)) {
    const ok = group.searches.filter((s) => s.outcome === 'ok');
    for (const stage of STAGES) {
      const values = ok
        .filter((s) => stage !== 'rerank' || s.rerankCalled || group.kind === 'concurrency')
        .map((s) => stageValue(s, stage))
        .filter((v): v is number => typeof v === 'number');
      rows.push([group.key, stage, values.length, fmt(percentile(values, 50)), fmt(percentile(values, 90)), fmt(percentile(values, 95)), fmt(maxOf(values))]);
    }
  }
  return table(['Run', 'Stage (ms)', 'n', 'p50', 'p90', 'p95', 'max'], rows);
}

export interface PerfSummary {
  readonly rerankP95Warm: number;
  readonly addedPeakRssMb: number;
  readonly addedPeakRssBy: Record<string, number>;
  /**
   * Gate figure: p99 stall over every neural rerank window (cold, warm and concurrency runs pooled by
   * sample count). The criterion names no run, so the cold windows, where the first rerank loads
   * the model, count.
   */
  readonly rerankLoopP99: number;
  readonly rerankLoopP99By: Record<RunKind, number>;
  readonly rerankLoopP99Warm: number;
}

export function summarise(results: readonly ChildResult[]): PerfSummary {
  const pick = (kind: RunKind, reranker: RerankerMode) => results.filter((r) => r.kind === kind && r.reranker === reranker);
  const warmNeural = pick('warm', 'neural')[0];
  const rerankWarm = warmNeural.searches.filter((s) => s.outcome === 'ok' && s.rerankCalled).map((s) => s.ms?.rerank).filter((v): v is number => typeof v === 'number');
  const peak = (kind: RunKind, reranker: RerankerMode) => maxOf(pick(kind, reranker).map((r) => r.rss.peakMb));
  const addedPeakRssBy: Record<string, number> = {
    warm: peak('warm', 'neural') - peak('warm', 'lexical'),
    concurrency: peak('concurrency', 'neural') - peak('concurrency', 'lexical'),
    cold: peak('cold', 'neural') - peak('cold', 'lexical')
  };
  const neuralWindows = (kind?: RunKind) => results.filter((r) => r.reranker === 'neural' && (!kind || r.kind === kind)).flatMap((r) => r.rerankWindows);
  const rerankLoopP99By: Record<RunKind, number> = {
    warm: pooledLoopStats(neuralWindows('warm')).p99,
    cold: pooledLoopStats(neuralWindows('cold')).p99,
    concurrency: pooledLoopStats(neuralWindows('concurrency')).p99
  };
  return {
    rerankP95Warm: percentile(rerankWarm, 95),
    addedPeakRssMb: Math.max(...Object.values(addedPeakRssBy)),
    addedPeakRssBy,
    rerankLoopP99: pooledLoopStats(neuralWindows()).p99,
    rerankLoopP99By,
    rerankLoopP99Warm: rerankLoopP99By.warm
  };
}

function renderPerf(results: readonly ChildResult[], meta: { snapshot: string; tasks: readonly string[]; concurrencyTasks: readonly string[]; started: string; ended: string; commit: string | null }): string {
  const out: string[] = [];
  const summary = summarise(results);
  out.push(`# Performance report — ${meta.started.slice(0, 10)}`, '');
  out.push(
    `- Machine: ${os.cpus()[0]?.model ?? 'unknown'} (${os.cpus().length} cores), ${Math.round(os.totalmem() / 1024 ** 3)} GB, ${os.platform()} ${os.release()}, Node ${process.version}. Code \`${meta.commit ?? 'unknown'}\`.`,
    `- Run ${meta.started} → ${meta.ended}. Provider responses replayed from snapshot \`${meta.snapshot}\` with their recorded latency (no request to SearXNG or any engine); pages fetched live through the production guarded document service (robots.txt respected).`,
    `- Queries (${meta.tasks.length}): ${meta.tasks.join(', ')}. Production defaults (no maxPages override). Concurrency run: ${meta.concurrencyTasks.join(', ')} started together.`,
    `- Event-loop figures are stalls: \`monitorEventLoopDelay\` (resolution ${RESOLUTION_MS} ms) samples minus the ${RESOLUTION_MS} ms resolution. "Rerank stage" figures are samples taken while a rerank call was in progress.`,
    ''
  );

  out.push('## Summary against the M5-T3 thresholds', '');
  out.push(
    table(
      ['Criterion', 'Threshold', 'Measured', 'Result'],
      [
        ['Rerank stage p95, warm, neural', '≤ 700 ms', `${fmt(summary.rerankP95Warm)} ms`, summary.rerankP95Warm <= 700 ? 'pass' : 'fail'],
        [
          'Added peak RSS, neural − lexical (largest of warm, concurrency, cold)',
          '≤ 250 MB',
          `${fmt(summary.addedPeakRssMb, 1)} MB (warm ${fmt(summary.addedPeakRssBy.warm, 1)}, concurrency ${fmt(summary.addedPeakRssBy.concurrency, 1)}, cold ${fmt(summary.addedPeakRssBy.cold, 1)})`,
          summary.addedPeakRssMb <= 250 ? 'pass' : 'fail'
        ],
        [
          'p99 event-loop stall attributable to reranking, neural (every rerank window: cold, warm and concurrency pooled)',
          '≤ 50 ms',
          `${fmt(summary.rerankLoopP99, 1)} ms (warm ${fmt(summary.rerankLoopP99By.warm, 1)}, cold ${fmt(summary.rerankLoopP99By.cold, 1)}, concurrency ${fmt(summary.rerankLoopP99By.concurrency, 1)})`,
          summary.rerankLoopP99 <= 50 ? 'pass' : 'fail'
        ]
      ]
    ),
    ''
  );

  out.push('## Stage timings (successful searches; rerank row: searches that reached the reranker)', '', stageTable(results), '');

  out.push('## Event loop', '');
  const loopRows: (string | number)[][] = [];
  for (const group of groupsOf(results)) {
    const perSearchMax = group.searches.map((s) => s.loop?.max).filter((v): v is number => typeof v === 'number');
    const worst = (pick: (l: LoopStats) => number, from: (r: ChildResult) => LoopStats) => fmt(maxOf(group.results.map((r) => pick(from(r)))), 1);
    const rerank = pooledLoopStats(group.results.flatMap((r) => r.rerankWindows));
    const windowMax = group.results.flatMap((r) => r.rerankWindows).filter((w) => w.count > 0).map((w) => stallMs(w.maxNs));
    loopRows.push([
      group.key,
      `${rerank.samples} in ${windowMax.length}`,
      fmt(rerank.p50, 1),
      fmt(rerank.p95, 1),
      fmt(rerank.p99, 1),
      fmt(rerank.max, 1),
      windowMax.filter((v) => v > 50).length,
      perSearchMax.length ? fmt(percentile(perSearchMax, 95), 1) : '–',
      perSearchMax.length ? fmt(maxOf(perSearchMax), 1) : '–',
      worst((l) => l.p99, (r) => r.runLoop),
      worst((l) => l.max, (r) => r.runLoop)
    ]);
  }
  out.push(
    'Rerank columns pool every rerank window of the run (cold: across its processes), each window weighted by its sample count. "Longest stall per search": the maximum stall over each whole search (not measured per search in the concurrency run). Whole-run columns: cold rows show the largest per-process value.',
    '',
    table(['Run', 'Rerank samples in windows', 'Rerank p50 (ms)', 'Rerank p95', 'Rerank p99', 'Rerank max', 'Windows with a stall > 50 ms', 'Longest stall per search, p95', 'Longest stall per search, max', 'Whole run p99', 'Whole run max'], loopRows),
    ''
  );

  out.push('## Memory and CPU', '');
  out.push(
    table(
      ['Run', 'Processes', 'RSS at start (MB)', 'RSS ready (MB)', 'Peak RSS (MB)', 'RSS at end (MB)', 'CPU time (s)', 'Model load (ms)'],
      results
        .filter((r) => r.kind !== 'cold')
        .map((r) => [`${r.kind} / ${r.reranker}`, 1, fmt(r.rss.startMb), fmt(r.rss.readyMb), fmt(r.rss.peakMb), fmt(r.rss.endMb), fmt(r.cpuMs / 1000, 1), r.modelLoadMs === undefined ? '–' : fmt(r.modelLoadMs)])
    ),
    ''
  );
  const cold = (reranker: RerankerMode) => results.filter((r) => r.kind === 'cold' && r.reranker === reranker);
  const coldRows = (['lexical', 'neural'] as const).map((reranker) => {
    const group = cold(reranker);
    const peaks = group.map((r) => r.rss.peakMb);
    const cpu = group.map((r) => r.cpuMs / 1000);
    return [`cold / ${reranker}`, group.length, fmt(percentile(group.map((r) => r.rss.startMb), 50)), fmt(percentile(peaks, 50)), fmt(maxOf(peaks)), fmt(percentile(cpu, 50), 2), fmt(maxOf(cpu), 2)];
  });
  out.push(table(['Run', 'Processes', 'RSS at start, median (MB)', 'Peak RSS, median (MB)', 'Peak RSS, max (MB)', 'CPU per process, median (s)', 'CPU per process, max (s)'], coldRows), '');
  const pairs = cold('neural').map((n) => {
    const l = cold('lexical').find((x) => x.searches[0]?.task === n.searches[0]?.task);
    return l ? n.rss.peakMb - l.rss.peakMb : Number.NaN;
  }).filter((v) => !Number.isNaN(v));
  out.push(`Cold, per query, peak RSS neural − lexical (MB): median ${fmt(percentile(pairs, 50), 1)}, max ${fmt(maxOf(pairs), 1)}, min ${fmt(pairs.length ? Math.min(...pairs) : Number.NaN, 1)} (n=${pairs.length}).`, '');

  out.push('## Outcomes', '');
  out.push(
    table(
      ['Run', 'Searches', 'ok', 'errors', 'ranking neural', 'reranker fallbacks', 'status partial', 'replay misses'],
      groupsOf(results).map(({ key, results: group, searches }) => {
        const fallbacks = new Map<string, number>();
        for (const s of searches) if (s.rerankerFallback) fallbacks.set(s.rerankerFallback, (fallbacks.get(s.rerankerFallback) ?? 0) + 1);
        const errors = new Map<string, number>();
        for (const s of searches) if (s.error) errors.set(`${s.error}${s.errorReason ? ` (${s.errorReason})` : ''}`, (errors.get(`${s.error}${s.errorReason ? ` (${s.errorReason})` : ''}`) ?? 0) + 1);
        return [
          key,
          searches.length,
          searches.filter((s) => s.outcome === 'ok').length,
          [...errors].map(([k, n]) => `${k}: ${n}`).join(', ') || '0',
          searches.filter((s) => s.ranking === 'neural').length,
          [...fallbacks].map(([k, n]) => `${k}: ${n}`).join(', ') || '0',
          searches.filter((s) => s.status === 'partial').length,
          group.reduce((sum, r) => sum + r.replayMisses, 0)
        ];
      })
    ),
    ''
  );

  out.push('## Concurrency run (7 searches started together)', '');
  for (const r of results.filter((x) => x.kind === 'concurrency')) {
    out.push(`### ${r.reranker}`, '');
    out.push(
      table(
        ['Task', 'Outcome', 'Wall (ms)', 'Queue (ms)', 'Rerank (ms)', 'Total logged (ms)', 'Ranking', 'Fallback'],
        r.searches.map((s) => [s.task, s.outcome === 'ok' ? 'ok' : `${s.error}${s.errorReason ? ` (${s.errorReason})` : ''}`, fmt(s.wallMs), fmt(s.queueMs), fmt(s.ms?.rerank), fmt(s.ms?.total), s.ranking ?? '', s.rerankerFallback ?? ''])
      ),
      ''
    );
  }

  out.push('## Per query (warm)', '');
  const warm = (reranker: RerankerMode) => results.find((r) => r.kind === 'warm' && r.reranker === reranker);
  const wl = warm('lexical');
  const wn = warm('neural');
  out.push(
    table(
      ['Task', 'Mode', 'Total lexical (ms)', 'Total neural (ms)', 'Rerank neural (ms)', 'Pairs', 'Longest stall neural (ms)', 'Status neural', 'Fallback neural'],
      (wn?.searches ?? []).map((s) => {
        const l = wl?.searches.find((x) => x.task === s.task);
        return [s.task, s.mode, fmt(l?.ms?.total), fmt(s.ms?.total), s.rerankCalled ? fmt(s.ms?.rerank) : '–', s.rerankPairs ?? '–', fmt(s.loop?.max, 1), s.status ?? s.error ?? '', s.rerankerFallback ?? '']
      })
    ),
    ''
  );
  return out.join('\n');
}

const HELP = `Usage: npm run eval:perf -- [--snapshot NAME] [--snapshots-dir DIR] [--model-dir DIR] [--pause-ms 1000] [--runs cold,warm,concurrency] [--only lexical|neural]
       npm run eval:perf -- --from-json eval/private/<date>-perf.json [--commit SHA]   (re-render the report from raw records; no search, no fetch)

Latency, event loop, memory and CPU of web_search with the lexical and the neural reranker
(07 — Performance targets). Provider responses are replayed from the snapshot (default: the latest
dated one); pages are fetched live. Writes eval/reports/<UTC date>-perf.md and eval/private/<UTC date>-perf.json.`;

function latestSnapshot(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort().at(-1);
}

function git(args: readonly string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: REPO_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === '--child') {
    const result = await runChild(JSON.parse(argv[1]) as ChildArgs);
    process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(result)}\n`);
    return 0;
  }

  let flags: Record<string, string | true>;
  try {
    flags = parseFlags(argv, {
      snapshot: 'value',
      'snapshots-dir': 'value',
      'model-dir': 'value',
      'pause-ms': 'value',
      runs: 'value',
      only: 'value',
      'from-json': 'value',
      commit: 'value',
      help: 'boolean'
    });
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  if (flags.help) {
    console.log(HELP);
    return 0;
  }

  if (typeof flags['from-json'] === 'string') return rerender(path.resolve(flags['from-json']), typeof flags.commit === 'string' ? flags.commit : undefined);

  const metered = meteredEnvProblems(process.env);
  if (metered.length > 0) {
    console.error(`Refusing to start: metered search provider settings are present in the environment (${metered.join(', ')}).`);
    return 2;
  }

  const snapshotsDir = typeof flags['snapshots-dir'] === 'string' ? path.resolve(flags['snapshots-dir']) : SNAPSHOTS_DIR;
  const snapshot = typeof flags.snapshot === 'string' ? flags.snapshot : latestSnapshot(snapshotsDir);
  const snapshotDir = snapshot ? path.join(snapshotsDir, snapshot) : '';
  if (!snapshot || !existsSync(path.join(snapshotDir, 'manifest.json'))) {
    console.error('No snapshot found (see --snapshot, --snapshots-dir).');
    return 2;
  }
  const manifest = JSON.parse(readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf8')) as SnapshotManifest;
  const tasks = perfTasks(loadTasks({ set: 'core' })).filter((task) => existsSync(path.join(snapshotDir, `${task.id}.json`)));
  if (tasks.length !== PERF_QUERIES) {
    console.error(`Expected ${PERF_QUERIES} perf queries in the snapshot, found ${tasks.length}.`);
    return 2;
  }
  const modelDir = typeof flags['model-dir'] === 'string' ? path.resolve(flags['model-dir']) : DEFAULT_MODEL_DIR;
  const pauseMs = typeof flags['pause-ms'] === 'string' ? Number.parseInt(flags['pause-ms'], 10) : DEFAULT_PAUSE_MS;
  const runs = (typeof flags.runs === 'string' ? flags.runs.split(',') : ['cold', 'warm', 'concurrency']) as RunKind[];
  const rerankers = (typeof flags.only === 'string' ? [flags.only] : ['lexical', 'neural']) as RerankerMode[];
  const ids = tasks.map((task) => task.id);
  const concurrencyIds = ids.slice(0, CONCURRENCY);
  const started = new Date().toISOString();
  const results: ChildResult[] = [];
  const base = { snapshotDir, modelDir, pauseMs };

  if (runs.includes('cold')) {
    for (const id of ids) {
      for (const reranker of rerankers) {
        results.push(await spawnChild({ ...base, kind: 'cold', reranker, tasks: [id] }));
        await sleepMs(pauseMs);
      }
      const last = results.at(-1)?.searches[0];
      console.log(`cold ${id}: ${results.filter((r) => r.kind === 'cold' && r.searches[0]?.task === id).map((r) => `${r.reranker} ${fmt(r.searches[0]?.ms?.total ?? r.searches[0]?.wallMs)} ms`).join(', ')}${last?.rerankerFallback ? ` (neural fallback ${last.rerankerFallback})` : ''}`);
    }
  }
  for (const kind of ['warm', 'concurrency'] as const) {
    if (!runs.includes(kind)) continue;
    for (const reranker of rerankers) {
      const result = await spawnChild({ ...base, kind, reranker, tasks: kind === 'warm' ? ids : concurrencyIds });
      results.push(result);
      console.log(`${kind} ${reranker}: peak RSS ${fmt(result.rss.peakMb)} MB, rerank-stage p99 stall ${fmt(result.rerankLoop.p99, 1)} ms, max ${fmt(result.rerankLoop.max, 1)} ms`);
      await sleepMs(pauseMs);
    }
  }

  const ended = new Date().toISOString();
  const date = started.slice(0, 10);
  mkdirSync(PRIVATE_DIR, { recursive: true });
  const commit = git(['rev-parse', 'HEAD']);
  writeFileSync(path.join(PRIVATE_DIR, `${date}-perf.json`), `${JSON.stringify({ snapshot: manifest.date, started, ended, commit, tasks: ids, concurrencyTasks: concurrencyIds, results }, null, 1)}\n`);
  if (!(runs.includes('cold') && runs.includes('warm') && runs.includes('concurrency') && rerankers.length === 2)) {
    console.log(`Partial run: raw records in ${path.join(PRIVATE_DIR, `${date}-perf.json`)}; the report needs every run with both rerankers.`);
    return 0;
  }
  mkdirSync(REPORTS_DIR, { recursive: true });
  const file = path.join(REPORTS_DIR, `${date}-perf.md`);
  writeFileSync(file, `${renderPerf(results, { snapshot, tasks: ids, concurrencyTasks: concurrencyIds, started, ended, commit })}\n`);
  console.log(`Report written: ${file}`);
  return 0;
}

/** Re-renders `<date>-perf.md` from the raw records of an earlier full run (nothing is measured again). */
function rerender(file: string, commitFlag: string | undefined): number {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as {
    snapshot: string;
    started: string;
    ended: string;
    commit?: string | null;
    tasks?: string[];
    concurrencyTasks?: string[];
    results: ChildResult[];
  };
  const complete = (['cold', 'warm', 'concurrency'] as const).every((kind) => (['lexical', 'neural'] as const).every((reranker) => raw.results.some((r) => r.kind === kind && r.reranker === reranker)));
  if (!complete) {
    console.error('The raw file does not hold every run with both rerankers.');
    return 2;
  }
  const tasks = raw.tasks ?? raw.results.filter((r) => r.kind === 'warm' && r.reranker === 'neural').flatMap((r) => r.searches.map((s) => s.task));
  const concurrencyTasks = raw.concurrencyTasks ?? raw.results.filter((r) => r.kind === 'concurrency' && r.reranker === 'neural').flatMap((r) => r.searches.map((s) => s.task));
  const out = path.join(REPORTS_DIR, `${raw.started.slice(0, 10)}-perf.md`);
  mkdirSync(REPORTS_DIR, { recursive: true });
  writeFileSync(out, `${renderPerf(raw.results, { snapshot: raw.snapshot, tasks, concurrencyTasks, started: raw.started, ended: raw.ended, commit: commitFlag ?? raw.commit ?? null })}\n`);
  console.log(`Report re-rendered from ${file}: ${out}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.stack ?? error.message : String(error));
      process.exitCode = 1;
    }
  );
}
