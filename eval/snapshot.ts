import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { loadConfig } from '../src/config.js';
import { createDocumentService, type DocumentService, type RetrievedDocument } from '../src/services/document.js';
import type { CandidatePolicy } from '../src/search/candidates.js';
import type { EnabledSearchConfig } from '../src/search/config.js';
import { webSearchInputSchema, type WebSearchInput, type WebSearchResult } from '../src/search/contract.js';
import { openEngineUsageStore } from '../src/search/engine-usage.js';
import { createSearchLimits, SEARXNG_PACER } from '../src/search/limits.js';
import { createReadiness } from '../src/search/readiness.js';
import { classifyFetchError } from '../src/search/retrieval.js';
import { createSearxngProvider } from '../src/search/searxng-provider.js';
import { SearchProviderError, type SearchProvider } from '../src/search/types.js';
import {
  createSearxngExecutor,
  createWebSearchService,
  readinessAvailability,
  toSearchToolError,
  type WebSearchService
} from '../src/search/web-search.js';
import { createLogger, type Logger } from '../src/utils/logger.js';
import {
  EVAL_DIR,
  SNAPSHOT_FORMAT,
  SNAPSHOTS_DIR,
  TASKS_FILE,
  localDate,
  loadTasks,
  parseFlags,
  parseSplit,
  pickEngineInfo,
  selectTasks,
  type AttemptRecord,
  type DocumentRecord,
  type EvalTask,
  type ProviderRecord,
  type SnapshotEngineInfo,
  type SnapshotManifest,
  type SplitOption,
  type StoredDocument,
  type TaskSnapshot
} from './common.js';

/**
 * `npm run eval:snapshot` (M4-T5): runs every selected task once through the real web_search
 * pipeline against the local SearXNG and records the provider responses and every fetched page,
 * so that `eval:score` can replay ranking variants offline on frozen inputs.
 *
 * SearXNG only. The service is built here from the SearXNG provider alone: no metered provider,
 * no router, no meter and no usage ledger exist in this process. The command refuses to start if
 * any metered-provider key or flag is present in the environment. It never loads `.env`.
 */

export const MAX_PAGES = 8;
export const PAUSE_MS = 10_000;
/** "Retried once after 10 minutes"; the margin keeps the retry past SearXNG-side and local 10-minute caches. */
export const RETRY_DELAY_MS = 10 * 60_000 + 15_000;
const TASK_SAFETY_TIMEOUT_MS = 120_000;
const DEFAULT_SEARXNG = 'http://127.0.0.1:3003';

/** Exact names read by src/search/config.ts, plus any variable with a metered provider's prefix. */
export const METERED_ENV_NAMES = [
  'WEB_SEARCH_BRAVE_ENABLED',
  'WEB_SEARCH_EXA_ENABLED',
  'WEB_SEARCH_TAVILY_ENABLED',
  'BRAVE_SEARCH_API_KEY',
  'BRAVE_ADMIN_API_KEY',
  'EXA_API_KEY',
  'TAVILY_API_KEY',
  'WEB_SEARCH_BRAVE_MONTHLY_USD',
  'WEB_SEARCH_EXA_MONTHLY_USD',
  'WEB_SEARCH_TAVILY_MONTHLY_CREDITS'
] as const;
const METERED_PREFIX = /^(?:WEB_SEARCH_)?(?:BRAVE|EXA|TAVILY)_/i;

/** Names (never values) of metered-provider variables that are set to a non-empty value. */
export function meteredEnvProblems(env: NodeJS.ProcessEnv): string[] {
  const names = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.trim() === '') continue;
    if ((METERED_ENV_NAMES as readonly string[]).includes(name) || METERED_PREFIX.test(name)) names.add(name);
  }

  return [...names].sort();
}

export class RefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefusalError';
  }
}

// ── Brave exclusion and recording wrappers ───────────────────────────────────────────────────

export function isBraveEngine(name: string): boolean {
  return name.trim().toLowerCase().startsWith('brave');
}

/** True when every engine that returned the result is Brave-derived (results without engines are kept). */
export function isBraveOnly(engines: readonly string[]): boolean {
  return engines.length > 0 && engines.every(isBraveEngine);
}

export interface RecordingSink {
  provider: ProviderRecord[];
  documents: DocumentRecord[];
}

/**
 * Wraps the SearXNG provider: drops Brave-only results before the pipeline sees them (so they are
 * never fetched), and records each search request and what the pipeline received.
 */
export function recordingProvider(inner: SearchProvider, sink: () => RecordingSink): SearchProvider {
  return {
    name: inner.name,
    probe: (signal) => inner.probe(signal),
    describe: (signal) => inner.describe(signal),
    async search(request, options) {
      const started = Date.now();
      const base = {
        queryIndex: request.queryIndex,
        query: request.query,
        category: request.category,
        ...(request.freshness ? { freshness: request.freshness } : {}),
        ...(request.language ? { language: request.language } : {}),
        startedAt: new Date(started).toISOString()
      };
      try {
        const response = await inner.search(request, options);
        const kept = response.candidates.filter((candidate) => !isBraveOnly(candidate.engines));
        sink().provider.push({
          ...base,
          ms: Date.now() - started,
          ok: true,
          received: response.candidates.length,
          droppedBrave: response.candidates.length - kept.length,
          enginesResponded: [...response.diagnostics.enginesResponded],
          enginesUnresponsive: response.diagnostics.enginesUnresponsive.map((entry) => ({ engine: entry.engine, reason: entry.reason })),
          ...(response.diagnostics.enginesSkipped?.length
            ? { enginesSkipped: response.diagnostics.enginesSkipped.map((entry) => ({ engine: entry.engine, reason: entry.reason })) }
            : {}),
          timeRangeApplied: response.diagnostics.timeRangeApplied,
          candidates: kept
        });
        return { ...response, candidates: kept };
      } catch (error) {
        sink().provider.push({
          ...base,
          ms: Date.now() - started,
          ok: false,
          error: error instanceof SearchProviderError ? error.kind : 'error',
          received: 0,
          droppedBrave: 0,
          enginesResponded: [],
          enginesUnresponsive: [],
          timeRangeApplied: false,
          candidates: []
        });
        throw error;
      }
    }
  };
}

/** Field by field: nothing else (no response headers, cookies or request options) is ever stored. */
export function storedDocument(document: RetrievedDocument): StoredDocument {
  const metadata = document.metadata;
  return {
    requestedUrl: document.requestedUrl,
    finalUrl: document.finalUrl,
    ...(document.title !== undefined ? { title: document.title } : {}),
    markdown: document.markdown,
    contentType: document.contentType,
    contentKind: document.contentKind,
    statusCode: document.statusCode,
    fetchedAt: document.fetchedAt,
    contentBytes: document.contentBytes,
    ...(metadata
      ? {
          metadata: {
            ...(metadata.publishedAt ? { publishedAt: metadata.publishedAt } : {}),
            ...(metadata.modifiedAt ? { modifiedAt: metadata.modifiedAt } : {}),
            ...(metadata.canonicalUrl ? { canonicalUrl: metadata.canonicalUrl } : {}),
            ...(metadata.dateSource ? { dateSource: metadata.dateSource } : {})
          }
        }
      : {}),
    truncated: document.truncated,
    quality: { chars: document.quality.chars, thin: document.quality.thin },
    timings: { fetchMs: document.timings.fetchMs, convertMs: document.timings.convertMs }
  };
}

/**
 * Wraps the guarded document service. A page is stored only when it was read with a 2xx status
 * and the retrieval stage was still waiting for it; everything else is recorded as a failure code.
 */
export function recordingDocuments(inner: DocumentService, sink: () => RecordingSink): DocumentService {
  const calls = new WeakMap<RecordingSink, number>();
  return async (request) => {
    const started = Date.now();
    const current = sink();
    const order = calls.get(current) ?? 0; // call order (records are pushed in completion order)
    calls.set(current, order + 1);
    const records = current.documents;
    const base = { url: request.url, order, startedAt: new Date(started).toISOString() };
    try {
      const document = await inner(request);
      if (document.statusCode < 200 || document.statusCode > 299) {
        records.push({ ...base, ms: Date.now() - started, ok: false, failure: `http_${document.statusCode}` });
      } else if (request.signal?.aborted) {
        // The retrieval stage had already given up on this page (timeout or stop).
        records.push({ ...base, ms: Date.now() - started, ok: false, failure: 'timeout' });
      } else {
        records.push({ ...base, ms: Date.now() - started, ok: true, document: storedDocument(document) });
      }

      return document;
    } catch (error) {
      records.push({ ...base, ms: Date.now() - started, ok: false, failure: classifyFetchError(error) });
      throw error;
    }
  };
}

// ── Service and run ───────────────────────────────────────────────────────────────────────────

export interface SnapshotDeps {
  /** The SearXNG provider (production: createSearxngProvider). Nothing else can be passed. */
  readonly provider: SearchProvider;
  /** The guarded document service (production: createDocumentService). */
  readonly documentService: DocumentService;
  readonly config: EnabledSearchConfig;
  readonly documents: { readonly requestTimeoutMs: number; readonly maxFetchBytes: number };
  readonly logger: Logger;
  readonly outboundSecrets?: readonly string[];
  /** Tests only (fixture hostnames). */
  readonly candidatePolicy?: CandidatePolicy;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
}

export interface SnapshotRunOptions {
  readonly tasks: readonly EvalTask[];
  readonly outDir: string;
  readonly manifest: Omit<SnapshotManifest, 'tasks' | 'endedAt'>;
  readonly pauseMs?: number;
  readonly retryDelayMs?: number;
}

export function taskInput(task: EvalTask): WebSearchInput {
  return webSearchInputSchema.parse({ query: task.query, ...task.args, maxPages: MAX_PAGES });
}

interface Outcome {
  readonly snapshot: TaskSnapshot;
  readonly failed: boolean;
  readonly endedAt: number;
}

export async function runSnapshot(deps: SnapshotDeps, options: SnapshotRunOptions): Promise<SnapshotManifest> {
  const sleep = deps.sleep ?? ((ms: number) => sleepMs(ms));
  const log = deps.log ?? ((line: string) => console.log(line));
  const pauseMs = options.pauseMs ?? PAUSE_MS;
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;

  let current: RecordingSink = { provider: [], documents: [] };
  const sink = () => current;
  const provider = recordingProvider(deps.provider, sink);
  const readiness = createReadiness({ provider, logger: deps.logger });
  const limits = createSearchLimits({ rateLimitWindowMs: 60_000, rateLimitMax: deps.config.rateLimitMax });
  const service: WebSearchService = createWebSearchService({
    config: deps.config,
    executor: createSearxngExecutor(provider, readiness),
    availability: readinessAvailability(readiness),
    logger: deps.logger,
    outboundSecrets: deps.outboundSecrets ?? [],
    limits,
    ...(deps.candidatePolicy ? { candidatePolicy: deps.candidatePolicy } : {}),
    documents: { service: recordingDocuments(deps.documentService, sink), ...deps.documents }
  });

  const runTask = async (task: EvalTask, previous: readonly AttemptRecord[]): Promise<Outcome> => {
    current = { provider: [], documents: [] };
    const input = taskInput(task);
    const started = Date.now();
    let result: WebSearchResult | undefined;
    let error: { type: string; kind?: string } | undefined;
    try {
      result = await service(input, { signal: AbortSignal.timeout(TASK_SAFETY_TIMEOUT_MS), clientIp: '127.0.0.1' });
    } catch (caught) {
      const toolError = toSearchToolError(caught);
      error = { type: toolError.type, ...(toolError.info.kind ? { kind: toolError.info.kind } : {}) };
    }

    const ended = Date.now();
    const records = current;
    const candidates = records.provider.reduce((sum, record) => sum + record.candidates.length, 0);
    const unresponsive = new Map<string, string>();
    for (const record of records.provider) for (const entry of record.enginesUnresponsive) if (!unresponsive.has(entry.engine)) unresponsive.set(entry.engine, entry.reason);
    const answered = new Set(records.provider.flatMap((record) => record.enginesResponded));
    const attempt: AttemptRecord = {
      startedAt: new Date(started).toISOString(),
      ms: ended - started,
      candidates,
      unresponsive: unresponsive.size,
      ...(error ? { error: error.type } : {})
    };
    // No candidates because engines failed, or the search itself failed: an engine failure.
    const failed = (candidates === 0 && unresponsive.size > 0) || error !== undefined;
    const snapshot: TaskSnapshot = {
      format: SNAPSHOT_FORMAT,
      id: task.id,
      category: task.category,
      split: task.split,
      query: task.query,
      args: task.args,
      input: { ...input },
      status: failed ? 'engine_failure' : 'ok',
      attempts: [...previous, attempt],
      provider: records.provider,
      documents: records.documents,
      droppedBrave: records.provider.reduce((sum, record) => sum + record.droppedBrave, 0),
      enginesAnswered: [...answered].sort(),
      enginesUnresponsive: [...unresponsive].map(([engine, reason]) => ({ engine, reason })),
      ...(result
        ? {
            live: {
              status: result.status,
              diagnostics: result.diagnostics,
              budget: result.budget,
              sources: result.sources.map((source) => ({
                url: source.url,
                retrieval: source.retrieval,
                ...(source.failure ? { failure: source.failure } : {})
              }))
            }
          }
        : {}),
      ...(error ? { error } : {}),
      timings: { totalMs: ended - started }
    };
    return { snapshot, failed, endedAt: ended };
  };

  const write = (snapshot: TaskSnapshot) =>
    writeFileSync(path.join(options.outDir, `${snapshot.id}.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
  const statuses = new Map<string, TaskSnapshot['status']>();
  const writeManifest = (endedAt: string | null) => {
    const manifest: SnapshotManifest = {
      ...options.manifest,
      endedAt,
      tasks: options.tasks.map((task) => ({ id: task.id, split: task.split, ...(statuses.has(task.id) ? { status: statuses.get(task.id) } : {}) }))
    };
    writeFileSync(path.join(options.outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  };

  writeManifest(null);
  const retries: { task: EvalTask; previous: readonly AttemptRecord[]; failedAt: number }[] = [];
  let first = true;
  for (const task of options.tasks) {
    if (!first) await sleep(pauseMs);
    first = false;
    const outcome = await runTask(task, []);
    write(outcome.snapshot);
    statuses.set(task.id, outcome.snapshot.status);
    log(`${task.id}: ${outcome.failed ? 'engine failure, retry queued' : 'ok'} (${outcome.snapshot.provider.reduce((s, r) => s + r.candidates.length, 0)} candidates, ${outcome.snapshot.documents.filter((d) => d.ok).length} pages stored, ${outcome.snapshot.droppedBrave} Brave-only dropped)`);
    if (outcome.failed) retries.push({ task, previous: outcome.snapshot.attempts, failedAt: outcome.endedAt });
  }

  // Each failed task is retried once, at least `retryDelayMs` after its failure (queued to the end
  // so that the other tasks are not held up), then left marked engine_failure.
  for (const retry of retries) {
    const wait = retry.failedAt + retryDelayMs - Date.now();
    await sleep(Math.max(pauseMs, wait));
    const outcome = await runTask(retry.task, retry.previous);
    write(outcome.snapshot);
    statuses.set(retry.task.id, outcome.snapshot.status);
    log(`${retry.task.id} (retry): ${outcome.failed ? 'engine_failure' : 'ok'}`);
  }

  return writeManifest(new Date().toISOString());
}

// ── Command line ──────────────────────────────────────────────────────────────────────────────

const HELP = `Usage: npm run eval:snapshot -- [--split dev|heldout|all] [--only ID,ID] [--check]

Runs the selected evaluation tasks once against the local SearXNG (SearXNG only) and writes
eval/snapshots/<today>/<id>.json plus manifest.json. Tasks run one at a time, ${PAUSE_MS / 1000} s apart.

  --split   dev, heldout or all (default all)
  --only    comma-separated task ids
  --check   run every refusal check and print the plan; contacts nothing
  --help    this text

Refuses to start when a metered-provider key or flag is set, when SEARXNG_BASE_URL is not
loopback, or when today's snapshot directory already exists. Never reads .env.`;

export interface SnapshotPlan {
  readonly tasks: EvalTask[];
  readonly split: SplitOption;
  readonly only: string[];
  readonly date: string;
  readonly outDir: string;
  readonly baseUrl: URL;
  readonly config: ReturnType<typeof loadConfig>;
  readonly search: EnabledSearchConfig;
  readonly check: boolean;
  readonly help: boolean;
}

/** Every check that needs no network. Throws RefusalError with a message for the operator. */
export function prepareSnapshot(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  options: { snapshotsDir?: string; tasksFile?: string; now?: Date } = {}
): SnapshotPlan | { help: true } {
  let flags: Record<string, string | true>;
  try {
    flags = parseFlags(argv, { split: 'value', only: 'value', check: 'boolean', help: 'boolean' });
  } catch (error) {
    throw new RefusalError((error as Error).message);
  }

  if (flags.help) return { help: true };

  // 1. Metered providers: structurally excluded, and refused if configured at all.
  const metered = meteredEnvProblems(env);
  if (metered.length > 0) {
    throw new RefusalError(
      `Refusing to start: metered search provider settings are present in the environment (${metered.join(', ')}). ` +
        'Snapshots use SearXNG only and must not be able to reach a metered provider. Unset them and try again.'
    );
  }

  // 2. Configuration from a curated environment: only the variables the pipeline needs. No key,
  //    flag or allowance of a metered provider can reach it.
  const curated: NodeJS.ProcessEnv = { HOST: '127.0.0.1', WEB_SEARCH_ENABLED: 'true', WEB_SEARCH_GENERAL_PROVIDERS: 'searxng' };
  for (const name of ['SEARXNG_BASE_URL', 'USER_AGENT', 'REQUEST_TIMEOUT_MS', 'MAX_FETCH_BYTES', 'MAX_REDIRECTS', 'WEB_SEARCH_DEADLINE_MS', 'npm_package_version']) {
    if (env[name] !== undefined) curated[name] = env[name];
  }
  curated.SEARXNG_BASE_URL ??= DEFAULT_SEARXNG;

  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(curated);
  } catch (error) {
    throw new RefusalError(`Refusing to start: ${(error as Error).message}`);
  }

  const search = config.search;
  if (!search?.enabled) {
    throw new RefusalError(`Refusing to start: ${search && 'reason' in search && search.reason ? search.reason : 'search configuration invalid'}`);
  }

  if (!isLoopbackUrl(search.baseUrl)) {
    throw new RefusalError('Refusing to start: SEARXNG_BASE_URL must be a loopback address.');
  }

  // 3. Tasks.
  let tasks: EvalTask[];
  let split: SplitOption;
  const only = typeof flags.only === 'string' ? flags.only.split(',').map((id) => id.trim()).filter(Boolean) : [];
  try {
    split = parseSplit(flags.split);
    tasks = selectTasks(loadTasks(options.tasksFile ?? TASKS_FILE), { split, only });
    for (const task of tasks) taskInput(task);
  } catch (error) {
    throw new RefusalError(`Refusing to start: ${(error as Error).message}`);
  }

  if (tasks.length === 0) throw new RefusalError('Refusing to start: no task matches the selection.');

  // 4. One snapshot per day.
  const date = localDate(options.now);
  const outDir = path.join(options.snapshotsDir ?? SNAPSHOTS_DIR, date);
  if (existsSync(outDir)) {
    throw new RefusalError(`Refusing to start: a snapshot for ${date} already exists (${outDir}). One snapshot per day.`);
  }

  return { tasks, split, only, date, outDir, baseUrl: search.baseUrl, config, search, check: flags.check === true, help: false };
}

function isLoopbackUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '::1';
}

function git(args: readonly string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: EVAL_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** Reads /config through the provider and keeps only version and the engine list. */
export async function describeEngines(provider: SearchProvider): Promise<SnapshotEngineInfo> {
  return pickEngineInfo(await provider.describe(AbortSignal.timeout(5_000)));
}

async function main(): Promise<number> {
  let plan: ReturnType<typeof prepareSnapshot>;
  try {
    plan = prepareSnapshot(process.argv.slice(2), process.env);
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }

  if (plan.help) {
    console.log(HELP);
    return 0;
  }

  console.log(`Snapshot ${plan.date}: ${plan.tasks.length} task(s) (split ${plan.split}${plan.only.length ? `, only ${plan.only.join(',')}` : ''}), SearXNG ${plan.baseUrl.origin}, out ${plan.outDir}`);
  if (plan.check) {
    console.log('Check only: every refusal check passed; nothing was contacted.');
    return 0;
  }

  const outboundSecrets = [process.env.API_KEY, process.env.HF_TOKEN].filter((value): value is string => typeof value === 'string' && value.trim().length >= 8);
  // Same engine etiquette as production: the process-wide pacer (>= 1 s apart, <= 300/h) and the
  // persistent per-engine store shared with the MCP server. No query cache, so every task's
  // recorded response is fresh.
  const engineUsage = openEngineUsageStore();
  const engineHealth = engineUsage.health();
  if (!engineHealth.ok) {
    console.error(`Refusing to start: the SearXNG engine usage store is not usable (${engineHealth.detail}), so engine quotas cannot be honoured.`);
    return 1;
  }

  const provider = createSearxngProvider({
    baseUrl: plan.baseUrl,
    userAgent: `web-fetch-mcp/${plan.config.serverVersion}`,
    outboundSecrets,
    pacer: SEARXNG_PACER,
    engineUsage
  });
  let engines: SnapshotEngineInfo;
  try {
    engines = await describeEngines(provider);
  } catch {
    console.error(`SearXNG at ${plan.baseUrl.origin} did not answer GET /config. Start it with: npm run search:up`);
    return 1;
  }

  mkdirSync(plan.outDir, { recursive: true });
  const logger = createLogger('warn');
  const commit = git(['rev-parse', 'HEAD']);
  const status = git(['status', '--porcelain']);
  const manifest = await runSnapshot(
    {
      provider,
      documentService: createDocumentService(plan.config, logger),
      config: plan.search,
      documents: { requestTimeoutMs: plan.config.requestTimeoutMs, maxFetchBytes: plan.config.maxFetchBytes },
      logger,
      outboundSecrets
    },
    {
      tasks: plan.tasks,
      outDir: plan.outDir,
      manifest: {
        format: SNAPSHOT_FORMAT,
        date: plan.date,
        startedAt: new Date().toISOString(),
        code: { commit, dirty: status === null ? null : status.length > 0 },
        tasksFileSha256: createHash('sha256').update(readFileSync(TASKS_FILE)).digest('hex'),
        options: { split: plan.split, only: plan.only, maxPages: MAX_PAGES, pauseMs: PAUSE_MS, retryDelayMs: RETRY_DELAY_MS },
        provider: 'searxng',
        meteredProviders: 'excluded',
        braveResults: 'excluded',
        searxng: engines
      }
    }
  );
  engineUsage.close();
  const failures = manifest.tasks.filter((task) => task.status === 'engine_failure').map((task) => task.id);
  console.log(`Done: ${manifest.tasks.length} task(s), engine failures: ${failures.length ? failures.join(', ') : 'none'}. Written to ${plan.outDir}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  );
}
