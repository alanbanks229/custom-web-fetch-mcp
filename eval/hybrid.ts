import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadConfig, type AppConfig } from '../src/config.js';
import { createDocumentService, type DocumentService, type RetrievedDocument } from '../src/services/document.js';
import { WebFetchError } from '../src/services/errors.js';
import { MODE_DEFAULT_BUDGET } from '../src/search/budget.js';
import type { CandidatePolicy } from '../src/search/candidates.js';
import type { EnabledSearchConfig } from '../src/search/config.js';
import type { WebSearchResult } from '../src/search/contract.js';
import { ENGINE_USAGE_SCHEMA_VERSION, openEngineUsageStore, resolveEngineUsagePath, type EngineUsageStore } from '../src/search/engine-usage.js';
import { createExaProvider } from '../src/search/exa-provider.js';
import { openLedger, type UsageLedger } from '../src/search/ledger.js';
import { PAGE_BODY_MAX_BYTES, resolveModeProfiles, SEARXNG_PACER } from '../src/search/limits.js';
import { clientKeyFor, createMeter, MeteredProviderError, validateSpec, type Meter } from '../src/search/meter.js';
import { loadPricing, maxCost, type Pricing } from '../src/search/pricing.js';
import { normaliseDomains, planQueries } from '../src/search/query.js';
import { createReadiness } from '../src/search/readiness.js';
import { createSearxngProvider } from '../src/search/searxng-provider.js';
import { SearchProviderError, type SearchCandidate, type SearchProvider, type SearchRequest } from '../src/search/types.js';
import { createSearxngExecutor, toSearchToolError, type SearchPlan } from '../src/search/web-search.js';
import { createLogger, type Logger } from '../src/utils/logger.js';
import {
  EVAL_DIR,
  SNAPSHOT_FORMAT,
  SNAPSHOTS_DIR,
  SUPPLEMENTARY_TASKS_FILE,
  TASKS_FILE,
  loadTasks,
  parseFlags,
  type EvalArm,
  type EvalTask,
  type ProviderRecord,
  type SnapshotEngineInfo,
  type SnapshotManifest,
  type TaskSnapshot
} from './common.js';
import { firstExpectedSourceRank, matchesExpectedSource, mean } from './metrics.js';
import { recordingDocuments, recordingProvider, RefusalError, taskInput, describeEngines, MAX_PAGES, type RecordingSink } from './snapshot.js';
import { buildVariant, isUnsupported, replayTask, VARIANTS, variantExtras, variantMetrics, type LiveReading, type Replay, type Variant, type VariantMetrics } from './score.js';

/**
 * `npm run eval:hybrid` — the owner-approved capped hybrid run of the G4 amendment 2026-12-19
 * (docs/web-search/08-implementation-plan.md, "G4 amendment 2026-12-19: approved alternative path").
 *
 * 48 fixed tasks (30 core held-out without NA-2 and NA-3, 18 supplementary held-out), three arms:
 *   S  SearXNG only (production provider, persistent engine usage store and pacer, no response cache)
 *   X  Exa only: exactly one `lite` request per task through the production meter and ledger
 *   H  S and X candidates fused by the production rankCandidates (as router.ts accumulates them)
 * Every arm reads pages through one guarded document service shared by the three arms, so each URL is
 * fetched at most once per task. Pages are read in two passes: a fetch pass (the production retrieval
 * path with no stage deadline, so every page settles to one outcome) and a scoring pass under the
 * production deadline over the settled pages. All arms and variants see the same outcome for each URL.
 *
 * Retention (Exa terms §4.2(a)): nothing derived from Exa content is written to disk or logs. Only
 * numbers, booleans, counts, latencies, costs, failure codes and task ids are kept. Arm S alone is
 * also written as an ordinary SearXNG snapshot (eval/snapshots/<date>-hybrid-s/) for eval:score.
 *
 * There is no retry mode: a failed Exa request stays failed, and the run stops on the first billing
 * or ledger refusal.
 */

// ── Fixed parameters (pre-registered; do not tune) ───────────────────────────────────────────

export const HYBRID_EXCLUDED_IDS: readonly string[] = ['NA-2', 'NA-3'];
export const HYBRID_CORE_TASKS = 30;
export const HYBRID_SUPPLEMENTARY_TASKS = 18;
export const HYBRID_TASKS = HYBRID_CORE_TASKS + HYBRID_SUPPLEMENTARY_TASKS;
/** In-process hard cap on Exa dispatches. */
export const EXA_REQUEST_CAP = 48;
/** The verified $0.004 shape (lite, 10 results, highlights ≤ 2,000 characters), in µUSD. */
export const EXA_VERIFIED_RESERVATION = 4_000;
/** 48 × $0.004. */
export const EXA_SPEND_CAP = EXA_REQUEST_CAP * EXA_VERIFIED_RESERVATION;
/**
 * Meter daily fraction for this process. The ledger caps one client at half the daily cap, so the
 * binding limit is floor(floor(allowance × fraction) / 2): at the 9,000,000 µUSD Exa allowance that
 * is 193,499 µUSD, which holds 48 reservations of 4,000 and not 49 (owner-approved: at most 48
 * requests, $0.192). The daily cap itself (386,999 µUSD) would hold 96.
 */
export const HYBRID_DAILY_FRACTION = 0.043;
export const HYBRID_PAUSE_MS = 10_000;
export const HYBRID_BUDGETS: readonly number[] = [800, 2_500, 6_000];
export const GATE_BUDGET = 2_500;
/** The run must finish on the UTC day it starts. */
export const MIN_DAY_REMAINING_MS = 90 * 60_000;
export const PRIVATE_DIR = path.join(EVAL_DIR, 'private');
const DEFAULT_SEARXNG = 'http://127.0.0.1:3003';
const HYBRID_CLIENT_KEY = clientKeyFor('eval-hybrid');
const SEARXNG_STAGE_TIMEOUT_MS = 60_000;
const EXA_CALL_DEADLINE_MS = 10_000;
const DAY_MS = 86_400_000;

export const HYBRID_ARMS = ['S', 'X', 'H'] as const;
export type HybridArm = (typeof HYBRID_ARMS)[number];
export const ARM_NAME: Readonly<Record<HybridArm, EvalArm>> = { S: 'searxng', X: 'exa', H: 'combined' };
/** Variants the pre-registered criteria use (C0 and E are reported, not gating). */
export const GATED_VARIANTS: readonly Variant[] = ['A', 'B', 'C'];

/** MeteredProviderError kinds that stop the run (billing or ledger refusals). Anything else is an exa_failure for that task. */
export const STOP_KINDS: ReadonlySet<string> = new Set([
  'budget_exhausted',
  'quota_exhausted',
  'rate_limited',
  'auth',
  'not_usable',
  'ledger',
  'unexpected_cost',
  'paygo_enabled',
  'invalid_spec'
]);

export function utcDate(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

// ── Task selection ───────────────────────────────────────────────────────────────────────────

/** 30 core held-out tasks without NA-2 and NA-3, then the 18 supplementary held-out tasks; refuses otherwise. */
export function selectHybridTasks(core: readonly EvalTask[], supplementary: readonly EvalTask[]): EvalTask[] {
  const coreHeldout = core.filter((task) => (task.set ?? 'core') === 'core' && task.split === 'heldout');
  for (const id of HYBRID_EXCLUDED_IDS) {
    if (!coreHeldout.some((task) => task.id === id)) throw new RefusalError(`Refusing to start: ${id} is not a core held-out task; the pre-registered selection no longer applies.`);
  }

  const selectedCore = coreHeldout.filter((task) => !HYBRID_EXCLUDED_IDS.includes(task.id));
  const selectedSupplementary = supplementary.filter((task) => task.set === 'supplementary' && task.split === 'heldout');
  if (selectedCore.length !== HYBRID_CORE_TASKS || selectedSupplementary.length !== HYBRID_SUPPLEMENTARY_TASKS) {
    throw new RefusalError(
      `Refusing to start: the selection must be ${HYBRID_CORE_TASKS} core and ${HYBRID_SUPPLEMENTARY_TASKS} supplementary held-out tasks; found ${selectedCore.length} and ${selectedSupplementary.length}.`
    );
  }

  const tasks = [...selectedCore, ...selectedSupplementary];
  if (tasks.length !== HYBRID_TASKS || new Set(tasks.map((task) => task.id)).size !== HYBRID_TASKS) {
    throw new RefusalError(`Refusing to start: the selection must be exactly ${HYBRID_TASKS} distinct tasks.`);
  }

  const notFrozen = tasks.filter((task) => task.labelStatus !== 'frozen').map((task) => task.id);
  if (notFrozen.length > 0) throw new RefusalError(`Refusing to start: labels not frozen: ${notFrozen.join(', ')}.`);
  return tasks;
}

// ── Exa capacity under the ledger caps ───────────────────────────────────────────────────────

export interface ExaCapacity {
  readonly allowance: number;
  readonly dailyFraction: number;
  /** floor(allowance × dailyFraction): the meter's daily limit. */
  readonly dailyCap: number;
  /** floor(dailyCap / 2): the ledger's per-client daily limit (this process is one client). */
  readonly clientCap: number;
  readonly requestsByDailyCap: number;
  readonly requestsByClientCap: number;
  /** Requests that fit both caps. */
  readonly requests: number;
}

/** The same arithmetic as createMeter (dailyLimit, clientDailyLimit). */
export function exaCapacity(allowance: number, dailyFraction = HYBRID_DAILY_FRACTION, reservation = EXA_VERIFIED_RESERVATION): ExaCapacity {
  const dailyCap = Math.floor(allowance * dailyFraction);
  const clientCap = Math.floor(dailyCap / 2);
  const requestsByDailyCap = Math.floor(dailyCap / reservation);
  const requestsByClientCap = Math.floor(clientCap / reservation);
  return { allowance, dailyFraction, dailyCap, clientCap, requestsByDailyCap, requestsByClientCap, requests: Math.min(requestsByDailyCap, requestsByClientCap) };
}

// ── Plan and refusal checks ──────────────────────────────────────────────────────────────────

export interface HybridPlan {
  readonly mode: 'check' | 'run';
  readonly tasks: readonly EvalTask[];
  readonly date: string;
  readonly config: AppConfig;
  readonly search: EnabledSearchConfig;
  readonly baseUrl: URL;
  /** Never printed, logged or stored. */
  readonly exaKey: string;
  readonly capacity: ExaCapacity;
  /** HYBRID_DAILY_FRACTION (only a test may pass another value; the command line cannot). */
  readonly dailyFraction: number;
  readonly pricing: Pricing;
  readonly reportJson: string;
  readonly reportMd: string;
  readonly reviewSheet: string;
  readonly snapshotDir: string;
  readonly outboundSecrets: readonly string[];
}

export interface PrepareOptions {
  readonly now?: () => number;
  readonly privateDir?: string;
  readonly snapshotsDir?: string;
  readonly tasks?: { readonly core: readonly EvalTask[]; readonly supplementary: readonly EvalTask[] };
  /** Tests only (not reachable from the command line): another meter daily fraction. */
  readonly dailyFraction?: number;
}

const HELP = `Usage: npm run eval:hybrid -- --check | --run

The capped hybrid run of the G4 amendment (2026-12-19): ${HYBRID_TASKS} fixed held-out tasks, arms S
(SearXNG), X (Exa, one lite request per task, at most ${EXA_REQUEST_CAP}, $${(EXA_SPEND_CAP / 1e6).toFixed(3)}) and H (both).

  --check   every refusal check and the plan; contacts nothing and writes nothing
  --run     the live run (operator only; one run in all, refused if an earlier run's outputs or
            ledger rows exist; there is no retry mode)

Needs WEB_SEARCH_EXA_ENABLED=true and EXA_API_KEY in the environment (never .env). Brave and Tavily
are never constructed, even if their keys are set. Writes eval/private/<date>-hybrid.{json,md},
eval/private/<date>-review-sheet.md and eval/snapshots/<date>-hybrid-s/.`;

function isLoopbackUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '::1';
}

/** Every network-free, ledger-free check. Throws RefusalError (messages never contain a key). */
export function prepareHybrid(argv: readonly string[], env: NodeJS.ProcessEnv, options: PrepareOptions = {}): HybridPlan | { help: true } {
  let flags: Record<string, string | true>;
  try {
    flags = parseFlags(argv, { check: 'boolean', run: 'boolean', help: 'boolean' });
  } catch (error) {
    throw new RefusalError((error as Error).message);
  }

  if (flags.help) return { help: true };
  if (Boolean(flags.check) === Boolean(flags.run)) throw new RefusalError('Give exactly one of --check or --run (there is no retry mode).');
  const now = (options.now ?? Date.now)();

  // 1. Tasks: fixed selection, frozen labels.
  let tasks: EvalTask[];
  try {
    const sets = options.tasks ?? { core: loadTasks({ set: 'core' }), supplementary: loadTasks({ set: 'supplementary' }) };
    tasks = selectHybridTasks(sets.core, sets.supplementary);
    for (const task of tasks) taskInput(task);
  } catch (error) {
    if (error instanceof RefusalError) throw error;
    throw new RefusalError(`Refusing to start: ${(error as Error).message}`);
  }

  // 2. Configuration from a curated environment: the pipeline's variables and Exa's only. No Brave or
  //    Tavily key, flag or allowance can reach the config loader.
  const curated: NodeJS.ProcessEnv = { HOST: '127.0.0.1', WEB_SEARCH_ENABLED: 'true', WEB_SEARCH_GENERAL_PROVIDERS: 'searxng' };
  for (const name of ['SEARXNG_BASE_URL', 'USER_AGENT', 'REQUEST_TIMEOUT_MS', 'MAX_FETCH_BYTES', 'MAX_REDIRECTS', 'WEB_SEARCH_DEADLINE_MS', 'npm_package_version', 'WEB_SEARCH_EXA_ENABLED', 'EXA_API_KEY', 'WEB_SEARCH_EXA_MONTHLY_USD']) {
    if (env[name] !== undefined) curated[name] = env[name];
  }
  curated.SEARXNG_BASE_URL ??= DEFAULT_SEARXNG;

  let config: AppConfig;
  try {
    config = loadConfig(curated);
  } catch (error) {
    throw new RefusalError(`Refusing to start: ${(error as Error).message}`);
  }

  const search = config.search;
  if (!search?.enabled) throw new RefusalError(`Refusing to start: ${search && 'reason' in search && search.reason ? search.reason : 'search configuration invalid'}`);
  if (!isLoopbackUrl(search.baseUrl)) throw new RefusalError('Refusing to start: SEARXNG_BASE_URL must be a loopback address.');
  if (config.respectRobotsTxt === false) throw new RefusalError('Refusing to start: robots.txt must be respected.');
  const exa = search.metered.exa;
  if (!exa.enabled || !exa.apiKey) {
    throw new RefusalError(`Refusing to start: Exa is not enabled (${exa.disabledReason ?? 'set WEB_SEARCH_EXA_ENABLED=true and EXA_API_KEY in the environment'}).`);
  }
  if (search.metered.brave.enabled || search.metered.tavily.enabled) throw new RefusalError('Refusing to start: only Exa may be configured for this run.');

  // 3. Pricing: the verified $0.004 shape.
  const pricingLoad = loadPricing();
  if (!pricingLoad.ok) throw new RefusalError(`Refusing to start: pricing file invalid (${pricingLoad.detail}).`);
  const reservation = maxCost(pricingLoad.pricing, validateSpec(exaSpecShape('probe')));
  if (reservation !== EXA_VERIFIED_RESERVATION) {
    throw new RefusalError(`Refusing to start: the Exa reservation for the run's request shape is ${reservation} µUSD, not the verified ${EXA_VERIFIED_RESERVATION}.`);
  }

  // 4. Ledger caps at this process's daily fraction must hold all 48 requests.
  const dailyFraction = options.dailyFraction ?? HYBRID_DAILY_FRACTION;
  const capacity = exaCapacity(exa.allowance, dailyFraction);
  if (capacity.requests < EXA_REQUEST_CAP) {
    const limiting =
      capacity.requestsByClientCap < EXA_REQUEST_CAP
        ? `the ledger's per-client daily cap (half the daily cap: ${capacity.clientCap} µUSD) holds only ${capacity.requestsByClientCap} requests of ${EXA_VERIFIED_RESERVATION} µUSD`
        : `the daily cap (${capacity.dailyCap} µUSD) holds only ${capacity.requestsByDailyCap} requests of ${EXA_VERIFIED_RESERVATION} µUSD`;
    throw new RefusalError(
      `Refusing to start: at daily fraction ${dailyFraction} with an Exa allowance of ${exa.allowance} µUSD, ${limiting}; the run needs ${EXA_REQUEST_CAP}. ` +
        'The run would stop part-way. This needs an owner decision; nothing was sent.'
    );
  }

  // 5. One run per UTC day, finished on that day.
  const date = utcDate(now);
  const dayEnd = Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
  if (dayEnd - now < MIN_DAY_REMAINING_MS) {
    throw new RefusalError(`Refusing to start: less than ${MIN_DAY_REMAINING_MS / 60_000} minutes remain in the UTC day; the run must finish on the day it starts.`);
  }

  const privateDir = options.privateDir ?? PRIVATE_DIR;
  const snapshotsDir = options.snapshotsDir ?? SNAPSHOTS_DIR;
  const plan: HybridPlan = {
    mode: flags.check ? 'check' : 'run',
    tasks,
    date,
    config,
    search,
    baseUrl: search.baseUrl,
    exaKey: exa.apiKey,
    capacity,
    dailyFraction,
    pricing: pricingLoad.pricing,
    reportJson: path.join(privateDir, `${date}-hybrid.json`),
    reportMd: path.join(privateDir, `${date}-hybrid.md`),
    reviewSheet: path.join(privateDir, `${date}-review-sheet.md`),
    snapshotDir: path.join(snapshotsDir, `${date}-hybrid-s`),
    outboundSecrets: [env.API_KEY, env.HF_TOKEN].filter((value): value is string => typeof value === 'string' && value.trim().length >= 8)
  };
  for (const target of [plan.reportJson, plan.reportMd, plan.reviewSheet, plan.snapshotDir]) {
    if (existsSync(target)) throw new RefusalError(`Refusing to start: ${target} already exists. G4-H is one capped run; there is no retry mode.`);
  }
  const earlier = earlierHybridOutputs(privateDir, snapshotsDir);
  if (earlier.length > 0) {
    throw new RefusalError(
      `Refusing to start: an earlier hybrid run already exists (${earlier.join(', ')}). G4-H is one capped run on a single UTC day; there is no retry mode. ` +
        'Another run needs an owner decision.'
    );
  }

  return plan;
}

/** Outputs of any earlier hybrid run, on any day (G4-H is one run, not one per day). */
export function earlierHybridOutputs(privateDir: string, snapshotsDir: string): string[] {
  const list = (dir: string, pattern: RegExp) => {
    try {
      return readdirSync(dir).filter((name) => pattern.test(name)).map((name) => path.join(dir, name));
    } catch {
      return [];
    }
  };
  return [...list(privateDir, /-(hybrid\.(json|md)|review-sheet\.md)$/), ...list(snapshotsDir, /-hybrid-s$/)].sort();
}

/** The request shape the production Exa adapter sends (for the pricing check only). */
function exaSpecShape(query: string) {
  return { provider: 'exa' as const, query, type: 'lite', numResults: 10, highlightsMaxCharacters: 2_000 };
}

/** The production meter with only the Exa key, at this process's daily fraction. Brave and Tavily have no key. */
export function buildHybridMeter(
  plan: HybridPlan,
  ledger: UsageLedger,
  logger: Logger,
  seams: { fetchFn?: typeof fetch; now?: () => number } = {}
): Meter {
  return createMeter({
    ledger,
    pricing: { ok: true, pricing: plan.pricing },
    keys: { exa: plan.exaKey },
    allowances: { brave: plan.search.metered.brave.allowance, exa: plan.search.metered.exa.allowance, tavily: plan.search.metered.tavily.allowance },
    dailyFraction: plan.dailyFraction,
    logger,
    outboundSecrets: plan.outboundSecrets,
    ...(seams.fetchFn ? { fetchFn: seams.fetchFn } : {}),
    ...(seams.now ? { now: seams.now } : {})
  });
}

// ── Ledger activity (read-only) ──────────────────────────────────────────────────────────────

export interface ProviderActivity {
  readonly rows: number;
  /** COALESCE(settled, reserved) over counted states (reserved, settled, uncertain), µUSD or credits. */
  readonly counted: number;
  readonly byState: Readonly<Record<string, number>>;
}

export type LedgerActivity = Readonly<Record<'brave' | 'exa' | 'tavily', ProviderActivity>>;

/** Rows created in [from, to], per provider. Opens the database read-only; writes nothing. */
export function ledgerActivity(dbPath: string, from: number, to: number): LedgerActivity {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT provider, state, COUNT(*) AS n, COALESCE(SUM(CASE WHEN state IN ('reserved', 'settled', 'uncertain') THEN COALESCE(settled_amount, reserved_amount) ELSE 0 END), 0) AS amount
         FROM requests WHERE created_at >= ? AND created_at <= ? GROUP BY provider, state`
      )
      .all(from, to) as Array<{ provider: string; state: string; n: number; amount: number }>;
    const out: Record<string, { rows: number; counted: number; byState: Record<string, number> }> = {
      brave: { rows: 0, counted: 0, byState: {} },
      exa: { rows: 0, counted: 0, byState: {} },
      tavily: { rows: 0, counted: 0, byState: {} }
    };
    for (const row of rows) {
      const entry = (out[row.provider] ??= { rows: 0, counted: 0, byState: {} });
      entry.rows += Number(row.n);
      entry.counted += Number(row.amount);
      entry.byState[row.state] = (entry.byState[row.state] ?? 0) + Number(row.n);
    }
    return out as LedgerActivity;
  } finally {
    db.close();
  }
}

/** Ledger rows any earlier hybrid run created (its tool call ids start with `eval-hybrid:`), on any day. Read-only. */
export function hybridLedgerRows(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM requests WHERE tool_call_id LIKE 'eval-hybrid:%'").get() as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

/** Ledger checks shared by --check and --run. Reads only. */
export function preflight(ledger: UsageLedger, meter: Meter, now: number): void {
  const health = ledger.health();
  if (health.state !== 'healthy') throw new RefusalError(`Refusing to start: the usage ledger is not usable (${health.state}: ${health.detail}).`);
  const earlier = hybridLedgerRows(ledger.paths.db);
  if (earlier > 0) {
    throw new RefusalError(`Refusing to start: the ledger already has ${earlier} row(s) from an earlier hybrid run. G4-H is one capped run; there is no retry mode.`);
  }
  const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const today = ledgerActivity(ledger.paths.db, dayStart, now);
  if (today.exa.rows > 0) {
    throw new RefusalError(`Refusing to start: the ledger already has ${today.exa.rows} Exa row(s) today (UTC). The capped run needs a day with no Exa usage.`);
  }
  const state = meter.usable('exa');
  if (!state.usable) throw new RefusalError(`Refusing to start: Exa is not usable (${state.reason}).`);
}

// ── Shared pages ─────────────────────────────────────────────────────────────────────────────

/** Margin between a shared fetch's own bound and the retrieval cut-off in the fetch pass. */
export const SETTLE_GRACE_MS = 2_000;
/** Fetch-pass stage deadline: long enough that no window, soft stop or stage deadline cuts a page off. */
export const SETTLE_DEADLINE_MS = 10 * 60_000;
/** Scoring-pass repeats when a scoring pass asked for a page the fetch pass had not settled. */
const SCORE_PASSES_MAX = 3;

export interface SettledDocuments {
  readonly service: DocumentService;
  /** Resolves once every fetch started so far has settled. */
  settle(): Promise<void>;
  /** Underlying fetches started (one per URL). */
  fetches(): number;
}

/**
 * One fetch per URL per task, shared by every arm, with an outcome that does not depend on which arm
 * asked first or when it stopped waiting: each fetch runs under one fixed page timeout (never a
 * caller's signal or remaining deadline) and is bounded by its own timer, so the cached outcome is
 * final before any caller's cut-off. Every caller gets the same promise, so the same converted
 * document or the same failure.
 */
export function settledDocuments(inner: DocumentService, timeoutMs: number): SettledDocuments {
  const cache = new Map<string, Promise<RetrievedDocument>>();
  let fetches = 0;
  const boundMs = timeoutMs + SETTLE_GRACE_MS / 2;
  const service: DocumentService = (request) => {
    let pending = cache.get(request.url);
    if (!pending) {
      const { signal: _signal, ...rest } = request;
      fetches += 1;
      let timer: NodeJS.Timeout | undefined;
      const bound = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new WebFetchError('TIMEOUT', 'page timeout')), boundMs);
      });
      pending = Promise.race([inner({ ...rest, timeoutMs, signal: AbortSignal.timeout(boundMs) }), bound]).finally(() => clearTimeout(timer));
      pending.catch(() => undefined);
      cache.set(request.url, pending);
    }

    return pending;
  };
  return {
    service,
    settle: async () => {
      let size = -1;
      while (size !== cache.size) {
        size = cache.size;
        await Promise.allSettled([...cache.values()]);
      }
    },
    fetches: () => fetches
  };
}

// ── Records (numbers, booleans, codes and task ids only) ─────────────────────────────────────

export type ArmStatus = 'ok' | 'engine_failure' | 'exa_failure' | 'not_run';

export interface StoredMetrics {
  readonly hasAnswer: boolean | null;
  readonly firstAnswerRank: number | null;
  readonly rr: number;
  readonly ndcg5: number;
  readonly p5: number;
  readonly duplicateRate: number;
  readonly hosts: number;
  readonly estimated: number;
  readonly freshness?: number | null;
  readonly sensesCovered?: number;
  readonly hostsOk?: boolean;
  readonly rubric?: VariantMetrics['rubric'];
  readonly navigational?: boolean;
  readonly citation?: { readonly checked: number; readonly verbatim: number; readonly violations: readonly { readonly evidence: string; readonly kind: string; readonly reason: string }[] };
  readonly budget: { readonly limit: number; readonly estimated: number; readonly measured: number; readonly ok: boolean };
}

export interface ArmRecord {
  readonly status: ArmStatus;
  readonly unsupported: boolean;
  /** Failure code (search tool error type or Exa error kind with its reason); never text. */
  readonly failure?: string;
  readonly latencyMs?: number;
  readonly candidates?: number;
  readonly pagesAttempted?: number;
  readonly pagesRead?: number;
  /** null: expected source not in the pool; absent: no expectSources. */
  readonly sourceRank?: number | null;
  readonly expectedRead?: boolean;
  /** X only. */
  readonly exa?: { readonly dispatched: boolean; readonly results: number; readonly chargedUsd: number | null; readonly latencyMs: number; readonly failure?: string };
  /** budget → variant → metrics. */
  readonly variants?: Readonly<Record<string, Readonly<Partial<Record<Variant, StoredMetrics>>>>>;
}

export interface TaskRecord {
  readonly id: string;
  readonly set: 'core' | 'supplementary';
  readonly split: string;
  readonly category: string;
  readonly answerPatterns: number;
  readonly arms: Readonly<Record<HybridArm, ArmRecord>>;
  /** Page fetches for the task (one per URL), fetches a scoring pass had to add, and whether the last scoring pass needed none. */
  readonly pages?: { readonly fetches: number; readonly late: number; readonly settled: boolean };
}

function storeMetrics(metrics: VariantMetrics): StoredMetrics {
  return {
    hasAnswer: metrics.hasAnswer,
    firstAnswerRank: metrics.firstAnswerRank,
    rr: metrics.rr,
    ndcg5: metrics.ndcg5,
    p5: metrics.p5,
    duplicateRate: metrics.duplicateRate,
    hosts: metrics.hosts,
    estimated: metrics.estimated,
    ...('freshness' in metrics ? { freshness: metrics.freshness ?? null } : {}),
    ...(metrics.senses ? { sensesCovered: metrics.senses.length } : {}),
    ...(metrics.hostsOk !== undefined ? { hostsOk: metrics.hostsOk } : {}),
    ...(metrics.rubric ? { rubric: metrics.rubric } : {}),
    ...(metrics.navigational !== undefined ? { navigational: metrics.navigational } : {}),
    ...(metrics.citation
      ? {
          citation: {
            checked: metrics.citation.checked,
            verbatim: metrics.citation.verbatim,
            violations: metrics.citation.violations.map((v) => ({ evidence: v.evidence, kind: v.kind, reason: v.reason }))
          }
        }
      : {}),
    budget: metrics.budgetCheck
      ? { limit: metrics.budgetCheck.limit, estimated: metrics.budgetCheck.estimated, measured: metrics.budgetCheck.measured, ok: metrics.budgetCheck.ok }
      : { limit: 0, estimated: metrics.estimated, measured: metrics.estimated, ok: false }
  };
}

// ── The run ──────────────────────────────────────────────────────────────────────────────────

export class HybridStop extends Error {
  constructor(readonly reason: string) {
    super(`hybrid run stopped: ${reason}`);
    this.name = 'HybridStop';
  }
}

/** Wraps the meter: asserts the verified reservation and the in-process cap before every dispatch. */
export function guardedMeter(inner: Meter, pricing: Pricing, counter: { dispatches: number }): Meter {
  return {
    usable: (provider) => inner.usable(provider),
    summary: (provider) => inner.summary(provider),
    enabledProviders: () => inner.enabledProviders(),
    async dispatch(spec, context) {
      if (spec.provider !== 'exa') throw new HybridStop('non_exa_dispatch');
      if (maxCost(pricing, validateSpec(spec)) !== EXA_VERIFIED_RESERVATION) throw new HybridStop('unexpected_reservation');
      if (counter.dispatches >= EXA_REQUEST_CAP) throw new HybridStop('exa_cap');
      counter.dispatches += 1;
      return inner.dispatch(spec, context);
    }
  };
}

export interface HybridDeps {
  /** Production: createSearxngProvider with SEARXNG_PACER and the persistent engine usage store, no cache. */
  readonly searxng: SearchProvider;
  /** Production: buildHybridMeter (Exa key only). The Exa adapter is always the production one. */
  readonly meter: Meter;
  readonly ledger: UsageLedger;
  readonly pricing: Pricing;
  /** Production: the guarded document service (SSRF guard, robots.txt). */
  readonly documentService: DocumentService;
  readonly search: EnabledSearchConfig;
  readonly documents: { readonly requestTimeoutMs: number; readonly maxFetchBytes: number };
  readonly logger: Logger;
  readonly engines: SnapshotEngineInfo;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
  readonly candidatePolicy?: CandidatePolicy;
  /** Runs the budget property test (production: test/search-budget.test.ts in a child process). */
  readonly budgetPropertyTest: () => boolean;
  /** Tests only: observes each arm's in-memory replay (never stored). */
  readonly observe?: (taskId: string, arm: HybridArm, replay: Replay) => void;
  readonly code?: { readonly commit: string | null; readonly dirty: boolean | null };
}

export interface HybridRunOptions {
  readonly tasks: readonly EvalTask[];
  readonly date: string;
  readonly reportJson: string;
  readonly reportMd: string;
  readonly reviewSheet: string;
  readonly snapshotDir: string;
  readonly pauseMs?: number;
  /** For the record only (the meter is built by the caller). */
  readonly dailyFraction?: number;
}

export interface HybridOutput {
  readonly format: 1;
  readonly kind: 'g4-hybrid';
  readonly date: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly code: { readonly commit: string | null; readonly dirty: boolean | null };
  readonly parameters: {
    readonly tasks: number;
    readonly budgets: readonly number[];
    readonly dailyFraction: number;
    readonly reservation: number;
    readonly requestCap: number;
    readonly spendCap: number;
    readonly pauseMs: number;
  };
  readonly providersConstructed: readonly string[];
  readonly stopped: string | null;
  readonly complete: boolean;
  readonly exa: { readonly dispatches: number };
  readonly ledger: { readonly healthy: boolean; readonly activity: LedgerActivity | null };
  readonly budgetPropertyTest: boolean | null;
  readonly tasks: readonly TaskRecord[];
  readonly verdict: G4HVerdict;
}

interface ReviewEntry {
  readonly id: string;
  readonly query: string;
  readonly status: ArmStatus;
  readonly passages: readonly { readonly rank: number; readonly url: string; readonly text: string }[];
}

export async function runHybrid(deps: HybridDeps, options: HybridRunOptions): Promise<HybridOutput> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => sleepMs(ms));
  const log = deps.log ?? ((line: string) => console.log(line));
  const pauseMs = options.pauseMs ?? HYBRID_PAUSE_MS;
  const counter = { dispatches: 0 };
  const exa = createExaProvider({ meter: guardedMeter(deps.meter, deps.pricing, counter), logger: deps.logger });
  const asOf = new Date(`${options.date}T23:59:59Z`);
  const records: TaskRecord[] = [];
  const review: ReviewEntry[] = [];
  const startedAt = Date.now();
  let stopped: string | null = null;
  let lastStart: number | undefined;

  mkdirSync(options.snapshotDir, { recursive: true });
  mkdirSync(path.dirname(options.reportJson), { recursive: true });
  const snapshotStatuses = new Map<string, TaskSnapshot['status']>();
  const writeManifest = (endedAt: string | null) => {
    const manifest: SnapshotManifest = {
      format: SNAPSHOT_FORMAT,
      date: options.date,
      startedAt: new Date(startedAt).toISOString(),
      endedAt,
      code: deps.code ?? { commit: null, dirty: null },
      tasksFileSha256: tasksFilesSha256(),
      options: { split: 'heldout', only: options.tasks.map((task) => task.id), maxPages: MAX_PAGES, pauseMs, retryDelayMs: 0 },
      provider: 'searxng',
      meteredProviders: 'excluded',
      braveResults: 'excluded',
      searxng: deps.engines,
      tasks: options.tasks.map((task) => ({ id: task.id, split: task.split, ...(snapshotStatuses.has(task.id) ? { status: snapshotStatuses.get(task.id) } : {}) }))
    };
    writeFileSync(path.join(options.snapshotDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  };
  writeManifest(null);

  for (const task of options.tasks) {
    const notRun = (): TaskRecord => ({
      id: task.id,
      set: task.set ?? 'core',
      split: task.split,
      category: task.category,
      answerPatterns: task.answerPatterns.length,
      arms: Object.fromEntries(HYBRID_ARMS.map((arm) => [arm, { status: 'not_run', unsupported: isUnsupported(task, ARM_NAME[arm]) }])) as unknown as Record<HybridArm, ArmRecord>
    });
    if (stopped || counter.dispatches >= EXA_REQUEST_CAP) {
      stopped ??= 'exa_cap';
      records.push(notRun());
      continue;
    }

    if (lastStart !== undefined) {
      const wait = lastStart + pauseMs - Date.now();
      if (wait > 0) await sleep(wait);
    }
    lastStart = Date.now();

    const outcome = await runTask(task);
    records.push(outcome.record);
    if (outcome.review) review.push(outcome.review);
    if (outcome.stop) stopped = outcome.stop;
    const arms = outcome.record.arms;
    log(
      `${task.id}: S ${arms.S.status} (${arms.S.candidates ?? 0} candidates, ${arms.S.pagesRead ?? 0} pages), ` +
        `X ${arms.X.status}${arms.X.exa?.failure ? ` (${arms.X.exa.failure})` : ''}, H ${arms.H.status}; Exa dispatches ${counter.dispatches}/${EXA_REQUEST_CAP}` +
        (outcome.stop ? `; run stopped: ${outcome.stop}` : '')
    );
  }

  writeManifest(new Date().toISOString());
  const endedAt = Date.now();
  const health = deps.ledger.health();
  let activity: LedgerActivity | null = null;
  try {
    activity = ledgerActivity(deps.ledger.paths.db, startedAt, endedAt);
  } catch {
    activity = null;
  }

  let budgetPropertyTest: boolean | null;
  try {
    budgetPropertyTest = deps.budgetPropertyTest();
  } catch {
    budgetPropertyTest = false;
  }

  const complete = !stopped && records.every((record) => HYBRID_ARMS.every((arm) => record.arms[arm].status !== 'not_run'));
  const verdict = computeG4H({ tasks: records, dispatches: counter.dispatches, ledgerHealthy: health.state === 'healthy', activity, budgetPropertyTest, complete });
  const output: HybridOutput = {
    format: 1,
    kind: 'g4-hybrid',
    date: options.date,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    code: deps.code ?? { commit: null, dirty: null },
    parameters: {
      tasks: options.tasks.length,
      budgets: HYBRID_BUDGETS,
      dailyFraction: options.dailyFraction ?? HYBRID_DAILY_FRACTION,
      reservation: EXA_VERIFIED_RESERVATION,
      requestCap: EXA_REQUEST_CAP,
      spendCap: EXA_SPEND_CAP,
      pauseMs
    },
    providersConstructed: ['searxng', 'exa'],
    stopped,
    complete,
    exa: { dispatches: counter.dispatches },
    ledger: { healthy: health.state === 'healthy', activity },
    budgetPropertyTest,
    tasks: records,
    verdict
  };
  writeFileSync(options.reportJson, `${JSON.stringify(output, null, 2)}\n`);
  writeFileSync(options.reportMd, `${renderHybridReport(output)}\n`);
  writeFileSync(options.reviewSheet, `${renderReviewSheet(options.date, review)}\n`);
  return output;

  // ── One task ───────────────────────────────────────────────────────────────────────────────

  async function runTask(task: EvalTask): Promise<{ record: TaskRecord; review?: ReviewEntry; stop?: string }> {
    const input = taskInput(task);
    const mode = input.mode;
    const profile = resolveModeProfiles()[mode];
    const plan: SearchPlan = {
      queries: planQueries(input, profile.alternates).queries,
      category: input.category,
      ...(input.language ? { language: input.language } : {}),
      ...(input.freshness ? { freshness: input.freshness } : {}),
      includeDomains: normaliseDomains(input.includeDomains),
      excludeDomains: normaliseDomains(input.excludeDomains)
    };
    const deadlineMs = Math.min(profile.deadlineMs, deps.search.deadlineMs);
    const pageTimeoutMs = Math.max(1, Math.min(profile.pageTimeoutMs, deps.documents.requestTimeoutMs));
    const pageCap = Math.min(deps.documents.maxFetchBytes, PAGE_BODY_MAX_BYTES);
    const docs = settledDocuments(deps.documentService, pageTimeoutMs);
    // Fetch pass: the production retrieval path with no stage deadline to cut a page off, so every URL
    // settles to its own outcome, whichever arm asks first.
    const fetchPass: LiveReading = { documents: docs.service, deadlineMs: SETTLE_DEADLINE_MS, pageTimeoutMs: pageTimeoutMs + SETTLE_GRACE_MS, pageCap };
    // Scoring pass: the production deadline over the settled pages, as eval:score replays a snapshot.
    const scorePass = (documents: DocumentService): LiveReading => ({ documents, deadlineMs, pageTimeoutMs, pageCap });
    let stop: string | undefined;

    // S: the production SearXNG route, recorded in eval:snapshot's format (Brave-only results dropped).
    const sink: RecordingSink = { provider: [], documents: [] };
    const recorded = recordingProvider(deps.searxng, () => sink);
    const executor = createSearxngExecutor(recorded, createReadiness({ provider: recorded, logger: deps.logger }));
    const sStarted = Date.now();
    let sError: { type: string; kind?: string } | undefined;
    try {
      await executor(plan, {
        signal: AbortSignal.timeout(SEARXNG_STAGE_TIMEOUT_MS),
        deadline: Date.now() + deadlineMs,
        clientIp: '127.0.0.1',
        clientKey: HYBRID_CLIENT_KEY,
        toolCallId: `eval-hybrid:${task.id}:searxng`
      });
    } catch (caught) {
      const toolError = toSearchToolError(caught);
      sError = { type: toolError.type, ...(toolError.info.kind ? { kind: toolError.info.kind } : {}) };
    }
    const sLatency = Date.now() - sStarted;
    const sResponses = plan.queries.map((_query, index) => sink.provider.filter((r) => r.queryIndex === index).flatMap((r) => [...r.candidates]));
    const sCandidates = sResponses.reduce((sum, list) => sum + list.length, 0);
    const unresponsive = new Map<string, string>();
    for (const record of sink.provider) for (const entry of record.enginesUnresponsive) if (!unresponsive.has(entry.engine)) unresponsive.set(entry.engine, entry.reason);
    const sFailed = (sCandidates === 0 && unresponsive.size > 0) || sError !== undefined;
    const sTimeRange = sink.provider.some((r) => r.timeRangeApplied);

    // X: exactly one Exa request (the router's request shape), no retry.
    let xCandidates: SearchCandidate[] = [];
    let xStatus: ArmStatus = 'ok';
    let xTimeRange = false;
    let exaInfo: NonNullable<ArmRecord['exa']>;
    const exaRequest: SearchRequest = {
      query: plan.queries[0],
      category: plan.category,
      ...(plan.language ? { language: plan.language } : {}),
      ...(plan.freshness ? { freshness: plan.freshness } : {}),
      queryIndex: 0,
      includeDomains: plan.includeDomains,
      excludeDomains: plan.excludeDomains
    };
    const xStarted = Date.now();
    const before = counter.dispatches;
    if (utcDate(now()) !== options.date) {
      stop = 'utc_day_changed';
      xStatus = 'exa_failure';
      exaInfo = { dispatched: false, results: 0, chargedUsd: null, latencyMs: 0, failure: 'utc_day_changed' };
    } else {
      try {
        const response = await exa.search(exaRequest, {
          signal: AbortSignal.timeout(EXA_CALL_DEADLINE_MS + 5_000),
          deadline: Date.now() + EXA_CALL_DEADLINE_MS,
          toolCallId: `eval-hybrid:${task.id}:exa`,
          clientKey: HYBRID_CLIENT_KEY
        });
        xCandidates = [...response.candidates];
        xTimeRange = response.diagnostics.timeRangeApplied;
        exaInfo = { dispatched: true, results: xCandidates.length, chargedUsd: response.usage?.charged ?? null, latencyMs: Date.now() - xStarted };
        // A charge above the reservation blocks Exa in the ledger (unexpected_cost): stop after this task.
        const state = deps.meter.usable('exa');
        if (!state.usable && state.reason === 'unexpected_cost') stop = 'unexpected_cost';
      } catch (error) {
        xStatus = 'exa_failure';
        const dispatched = counter.dispatches > before && !(error instanceof MeteredProviderError && !error.dispatched);
        let failure: string;
        if (error instanceof HybridStop) {
          failure = error.reason;
          stop = error.reason;
        } else if (error instanceof MeteredProviderError) {
          failure = `${error.kind}${error.reason ? `:${error.reason}` : ''}`;
          if (STOP_KINDS.has(error.kind)) stop = failure;
        } else if (error instanceof SearchProviderError) {
          failure = error.kind;
        } else {
          failure = 'error';
        }
        exaInfo = { dispatched, results: 0, chargedUsd: null, latencyMs: Date.now() - xStarted, failure };
      }
      if (deps.ledger.health().state !== 'healthy') stop ??= 'ledger_unhealthy';
    }

    // H: S's lists plus X's candidates on the primary query, as the router accumulates them.
    const hResponses = sResponses.map((list) => [...list]);
    hResponses[0].push(...xCandidates);
    const hFailed = sFailed && xStatus !== 'ok';

    const armSnapshot = (responses: SearchCandidate[][], status: TaskSnapshot['status'], timeRangeApplied: boolean, records?: readonly ProviderRecord[]): TaskSnapshot => ({
      format: SNAPSHOT_FORMAT,
      id: task.id,
      category: task.category,
      split: task.split,
      query: task.query,
      args: task.args,
      input: { ...input },
      status,
      attempts: [],
      provider:
        records ??
        responses.map((candidates, queryIndex) => ({
          queryIndex,
          query: plan.queries[queryIndex] ?? plan.queries[0],
          category: plan.category,
          startedAt: new Date(sStarted).toISOString(),
          ms: 0,
          ok: true,
          received: candidates.length,
          droppedBrave: 0,
          enginesResponded: [],
          enginesUnresponsive: [],
          timeRangeApplied,
          candidates
        })),
      documents: [],
      droppedBrave: 0,
      enginesAnswered: [],
      enginesUnresponsive: status === 'engine_failure' ? [...unresponsive].map(([engine, reason]) => ({ engine, reason })) : [],
      timings: { totalMs: 0 }
    });

    type Slot = { readonly arm: HybridArm; readonly snapshot: TaskSnapshot; readonly status: ArmStatus; readonly extra: Partial<ArmRecord> };
    const slots: readonly Slot[] = [
      {
        arm: 'S',
        snapshot: armSnapshot(sResponses, sFailed ? 'engine_failure' : 'ok', sTimeRange, sink.provider),
        status: sFailed ? 'engine_failure' : 'ok',
        extra: { latencyMs: sLatency, ...(sError ? { failure: sError.kind ? `${sError.type}:${sError.kind}` : sError.type } : {}) }
      },
      { arm: 'X', snapshot: armSnapshot([xCandidates], 'ok', xTimeRange), status: xStatus, extra: { latencyMs: exaInfo.latencyMs, exa: exaInfo, ...(exaInfo.failure ? { failure: exaInfo.failure } : {}) } },
      { arm: 'H', snapshot: armSnapshot(hResponses, hFailed ? 'engine_failure' : 'ok', sTimeRange || xTimeRange), status: hFailed ? 'engine_failure' : 'ok', extra: {} }
    ];

    // 1. Fetch pass, arms S, X, H: every page any arm selects is fetched once and settles.
    for (const slot of slots) if (slot.status === 'ok') await replayTask(task, slot.snapshot, deps.candidatePolicy, fetchPass);
    await docs.settle();

    // 2. Scoring pass over the settled pages: every arm sees the same outcome for every URL. A URL the
    //    fetch pass did not settle (completion order can differ) is fetched, settled, and the pass repeated.
    let replays = new Map<HybridArm, Replay>();
    let sDocuments: RecordingSink = { provider: [], documents: [] };
    let lateFetches = 0;
    let settledPass = false;
    for (let pass = 0; pass < SCORE_PASSES_MAX && !settledPass; pass += 1) {
      const before = docs.fetches();
      const recording: RecordingSink = { provider: [], documents: [] };
      const next = new Map<HybridArm, Replay>();
      for (const slot of slots) {
        if (slot.status !== 'ok') continue;
        // Only S's own page reads are recorded, for its snapshot.
        const documents = slot.arm === 'S' ? recordingDocuments(docs.service, () => recording) : docs.service;
        next.set(slot.arm, await replayTask(task, slot.snapshot, deps.candidatePolicy, scorePass(documents)));
      }
      replays = next;
      sDocuments = recording;
      const added = docs.fetches() - before;
      lateFetches += added;
      settledPass = added === 0;
      if (!settledPass) await docs.settle();
    }

    const score = async (slot: Slot) => {
      const { arm, status, extra } = slot;
      const unsupported = isUnsupported(task, ARM_NAME[arm]);
      const replay = replays.get(arm);
      if (status !== 'ok' || !replay) return { record: { status, unsupported, ...extra } as ArmRecord };
      deps.observe?.(task.id, arm, replay);
      const urls = replay.ranked.map((candidate) => candidate.url);
      const rank = firstExpectedSourceRank(urls, task.expectSources);
      const readUrls = (replay.reading?.retrieval?.pages ?? []).flatMap(({ candidate, document }) => [candidate.url, document.finalUrl]);
      const variants: Record<string, Partial<Record<Variant, StoredMetrics>>> = {};
      const results = new Map<string, WebSearchResult>();
      for (const budget of HYBRID_BUDGETS) {
        const perVariant: Partial<Record<Variant, StoredMetrics>> = {};
        for (const variant of VARIANTS) {
          const result = await buildVariant(replay, variant, budget);
          results.set(`${budget}:${variant}`, result);
          perVariant[variant] = storeMetrics({ ...variantMetrics(task, result, variant, asOf), ...variantExtras(task, replay, result, variant, budget, asOf) });
        }
        variants[String(budget)] = perVariant;
      }
      const record: ArmRecord = {
        status,
        unsupported,
        ...extra,
        candidates: replay.ranked.length,
        pagesAttempted: replay.reading?.retrieval?.attempted ?? 0,
        pagesRead: replay.reading?.retrieval?.pages.length ?? 0,
        ...(task.expectSources.length ? { sourceRank: rank ?? null, expectedRead: readUrls.some((url) => matchesExpectedSource(url, task.expectSources)) } : {}),
        variants
      };
      return { record, replay, results };
    };

    const [sScored, xScored, hScored] = [await score(slots[0]), await score(slots[1]), await score(slots[2])];

    // The S snapshot file, in eval:snapshot's format (SearXNG-derived content only).
    const liveResult = sScored.results?.get(`${MODE_DEFAULT_BUDGET[mode]}:C`) ?? (sScored.replay ? await buildVariant(sScored.replay, 'C', MODE_DEFAULT_BUDGET[mode]) : undefined);
    const snapshot: TaskSnapshot = {
      ...armSnapshot(sResponses, sFailed ? 'engine_failure' : 'ok', sTimeRange, sink.provider),
      attempts: [{ startedAt: new Date(sStarted).toISOString(), ms: sLatency, candidates: sCandidates, unresponsive: unresponsive.size, ...(sError ? { error: sError.type } : {}) }],
      documents: sDocuments.documents,
      droppedBrave: sink.provider.reduce((sum, record) => sum + record.droppedBrave, 0),
      enginesAnswered: [...new Set(sink.provider.flatMap((record) => record.enginesResponded))].sort(),
      enginesUnresponsive: [...unresponsive].map(([engine, reason]) => ({ engine, reason })),
      ...(liveResult
        ? {
            live: {
              status: liveResult.status,
              diagnostics: liveResult.diagnostics,
              budget: liveResult.budget,
              sources: liveResult.sources.map((source) => ({ url: source.url, retrieval: source.retrieval, ...(source.failure ? { failure: source.failure } : {}) }))
            }
          }
        : {}),
      ...(sError ? { error: sError } : {}),
      timings: { totalMs: sLatency }
    };
    writeFileSync(path.join(options.snapshotDir, `${task.id}.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
    snapshotStatuses.set(task.id, snapshot.status);

    // Human review sheet: supplementary tasks, arm S, variant C at 2,500, top 5 passages.
    let reviewEntry: ReviewEntry | undefined;
    if (task.set === 'supplementary') {
      const result = sScored.results?.get(`${GATE_BUDGET}:C`);
      const urlOf = new Map((result?.sources ?? []).map((source) => [source.id, source.url]));
      const passages = (result?.evidence ?? [])
        .map((item, index) => ({ item, index }))
        .sort((a, b) => a.item.rank - b.item.rank || a.index - b.index)
        .slice(0, 5)
        .map(({ item }, i) => ({ rank: i + 1, url: urlOf.get(item.source) ?? '', text: item.text }));
      reviewEntry = { id: task.id, query: task.query, status: sScored.record.status, passages };
    }

    return {
      record: {
        id: task.id,
        set: task.set ?? 'core',
        split: task.split,
        category: task.category,
        answerPatterns: task.answerPatterns.length,
        arms: { S: sScored.record, X: xScored.record, H: hScored.record },
        pages: { fetches: docs.fetches(), late: lateFetches, settled: settledPass }
      },
      ...(reviewEntry ? { review: reviewEntry } : {}),
      ...(stop ? { stop } : {})
    };
  }
}

function tasksFilesSha256(): string | null {
  try {
    return createHash('sha256').update(readFileSync(TASKS_FILE)).update(readFileSync(SUPPLEMENTARY_TASKS_FILE)).digest('hex');
  } catch {
    return null;
  }
}

// ── G4-H verdict ─────────────────────────────────────────────────────────────────────────────

export interface Criterion {
  readonly id: number;
  readonly title: string;
  readonly pass: boolean;
  readonly detail: string;
}

export interface G4HVerdict {
  readonly pass: boolean;
  readonly complete: boolean;
  readonly criteria: readonly Criterion[];
}

const metricsAt = (record: ArmRecord, budget: number, variant: Variant) => record.variants?.[String(budget)]?.[variant];

/**
 * The criteria's task scope, as pre-registered: core tasks with answer patterns, excluding the arm's
 * engine (or Exa) failures. Unsupported tasks stay in: the plan reports them separately from failures
 * but does not take them out of the gate.
 */
export function gateScope(tasks: readonly TaskRecord[], arm: HybridArm): TaskRecord[] {
  return tasks.filter((t) => t.set === 'core' && t.answerPatterns > 0 && t.arms[arm].status === 'ok');
}

export function answerCounts(tasks: readonly TaskRecord[], arm: HybridArm, budget = GATE_BUDGET): { scorable: number } & Record<'A' | 'B' | 'C', number> {
  const scope = gateScope(tasks, arm);
  const count = (variant: Variant) => scope.filter((t) => metricsAt(t.arms[arm], budget, variant)?.hasAnswer === true).length;
  return { scorable: scope.length, A: count('A'), B: count('B'), C: count('C') };
}

export function computeG4H(input: {
  tasks: readonly TaskRecord[];
  dispatches: number;
  ledgerHealthy: boolean;
  activity: LedgerActivity | null;
  budgetPropertyTest: boolean | null;
  complete: boolean;
}): G4HVerdict {
  const h = answerCounts(input.tasks, 'H');
  const s = answerCounts(input.tasks, 'S');
  const c1 = h.C >= h.A + 3 && h.C >= h.B + 3;
  const c2 = h.C >= s.C;
  // For information (not gating): the tasks both arms scored, and the tasks H lost against S there.
  const paired = gateScope(input.tasks, 'H').filter((t) => t.arms.S.status === 'ok');
  const cOn = (t: TaskRecord, a: HybridArm) => metricsAt(t.arms[a], GATE_BUDGET, 'C')?.hasAnswer === true;
  const pairedH = paired.filter((t) => cOn(t, 'H')).length;
  const pairedS = paired.filter((t) => cOn(t, 'S')).length;
  const lost = paired.filter((t) => cOn(t, 'S') && !cOn(t, 'H')).map((t) => t.id);

  let checked = 0;
  let verbatim = 0;
  const perArm: string[] = [];
  const emptyArms: HybridArm[] = [];
  let overBudget = 0;
  let results = 0;
  for (const arm of HYBRID_ARMS) {
    let armChecked = 0;
    let armVerbatim = 0;
    for (const t of gateScope(input.tasks, arm)) {
      for (const variant of GATED_VARIANTS) {
        const m = metricsAt(t.arms[arm], GATE_BUDGET, variant);
        if (!m) continue;
        results += 1;
        if (!m.budget.ok) overBudget += 1;
        if (variant === 'A' || !m.citation) continue;
        armChecked += m.citation.checked;
        armVerbatim += m.citation.verbatim;
      }
    }
    checked += armChecked;
    verbatim += armVerbatim;
    if (armChecked === 0) emptyArms.push(arm);
    perArm.push(armChecked === 0 ? `${arm} n/a (no passage checked)` : `${arm} ${armVerbatim}/${armChecked}`);
  }
  // "100% in every arm" needs passages in every arm: an arm with none checked is not evaluable, not a pass.
  const c3 = verbatim === checked && emptyArms.length === 0;
  const c4 = overBudget === 0 && input.budgetPropertyTest === true;

  const activity = input.activity;
  const exaRows = activity?.exa.rows ?? Number.NaN;
  const exaCost = activity?.exa.counted ?? Number.NaN;
  const braveRows = activity?.brave.rows ?? Number.NaN;
  const tavilyRows = activity?.tavily.rows ?? Number.NaN;
  const stuck = activity?.exa.byState.reserved ?? 0;
  const consistent = input.ledgerHealthy && activity !== null && stuck === 0 && exaRows <= input.dispatches;
  const c5 =
    activity !== null && input.dispatches <= EXA_REQUEST_CAP && exaRows <= EXA_REQUEST_CAP && exaCost <= EXA_SPEND_CAP && braveRows === 0 && tavilyRows === 0 && consistent;

  const criteria: Criterion[] = [
    { id: 1, title: 'Arm H: C ≥ A + 3 and C ≥ B + 3 (answer-bearing, 2,500)', pass: c1, detail: `H scorable ${h.scorable}: A ${h.A}, B ${h.B}, C ${h.C} (C − A ${h.C - h.A}, C − B ${h.C - h.B})` },
    {
      id: 2,
      title: "Arm H's C count ≥ arm S's C count",
      pass: c2,
      detail:
        `H C ${h.C} (of ${h.scorable}) vs S C ${s.C} (of ${s.scorable}). ` +
        `Not gating, tasks both arms scored (${paired.length}): H ${pairedH}, S ${pairedS}; H lost: ${lost.join(', ') || 'none'}`
    },
    {
      id: 3,
      title: 'Citation accuracy 100% in every arm (B and C passages verbatim in the cited page)',
      pass: c3,
      detail: `verbatim/checked: ${perArm.join(', ')}${emptyArms.length ? `; not evaluable for ${emptyArms.join(', ')}` : ''}`
    },
    {
      id: 4,
      title: 'Every result within its token budget; the budget property test passes',
      pass: c4,
      detail: `${results - overBudget}/${results} results within budget; budget property test ${input.budgetPropertyTest === null ? 'not run' : input.budgetPropertyTest ? 'passed' : 'failed'}`
    },
    {
      id: 5,
      title: 'Exa ≤ 48 requests and ≤ $0.192; Brave and Tavily 0; ledger consistent',
      pass: c5,
      detail:
        activity === null
          ? 'ledger activity could not be read'
          : `in-process dispatches ${input.dispatches}; ledger Exa rows ${exaRows}, counted ${exaCost} µUSD ($${(exaCost / 1e6).toFixed(3)}); Brave rows ${braveRows}; Tavily rows ${tavilyRows}; ledger ${input.ledgerHealthy ? 'healthy' : 'unhealthy'}; unsettled Exa rows ${stuck}`
    }
  ];
  return { pass: input.complete && criteria.every((criterion) => criterion.pass), complete: input.complete, criteria };
}

// ── Report ───────────────────────────────────────────────────────────────────────────────────

const fmt = (value: number | undefined | null, digits = 2) => (value === undefined || value === null || Number.isNaN(value) ? '–' : value.toFixed(digits));
const pct = (n: number, d: number) => (d === 0 ? '–' : `${n}/${d} (${Math.round((100 * n) / d)}%)`);
const row = (cells: readonly (string | number)[]) => `| ${cells.map((cell) => String(cell).replace(/\|/g, '\\|')).join(' | ')} |`;
const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]) => [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');

export function renderHybridReport(output: HybridOutput): string {
  const out: string[] = [];
  const sets = ['core', 'supplementary'] as const;
  out.push(`# G4-H hybrid evaluation — ${output.date}`, '');
  out.push(
    `- Run ${output.startedAt} → ${output.endedAt}; code \`${output.code.commit ?? 'unknown'}\`${output.code.dirty ? ' (dirty)' : ''}. Tasks: ${output.parameters.tasks} (held-out; core without NA-2, NA-3; supplementary).`,
    `- Exa: ${output.exa.dispatches} dispatch(es) of at most ${output.parameters.requestCap}; daily fraction ${output.parameters.dailyFraction}; reservation ${output.parameters.reservation} µUSD. Providers constructed: ${output.providersConstructed.join(', ')}.`,
    `- ${output.complete ? 'Complete run.' : `**Incomplete run** (${output.stopped ?? 'tasks not run'}).`} Only numbers are kept: no Exa-derived URL, title, excerpt or page text is stored.`,
    ''
  );

  out.push('## Status per arm', '');
  out.push(
    table(
      ['Set', 'Arm', 'Tasks', 'OK', 'Engine failures', 'Exa failures', 'Not run', 'Unsupported', 'Unsupported ids'],
      sets.flatMap((set) =>
        HYBRID_ARMS.map((arm) => {
          const group = output.tasks.filter((t) => t.set === set);
          const by = (status: ArmStatus) => group.filter((t) => t.arms[arm].status === status && !t.arms[arm].unsupported).length;
          const unsupported = group.filter((t) => t.arms[arm].unsupported);
          return [set, arm, group.length, by('ok'), by('engine_failure'), by('exa_failure'), by('not_run'), unsupported.length, unsupported.map((t) => t.id).join(', ') || 'none'];
        })
      )
    ),
    ''
  );
  const exaFailures = output.tasks.filter((t) => t.arms.X.exa?.failure).map((t) => `${t.id} ${t.arms.X.exa?.failure}`);
  out.push(`Exa failure codes: ${exaFailures.join('; ') || 'none'}.`, '');
  const unsettled = output.tasks.filter((t) => t.pages && !t.pages.settled).map((t) => t.id);
  out.push(
    `Pages: ${output.tasks.reduce((sum, t) => sum + (t.pages?.fetches ?? 0), 0)} fetched (once per URL per task, shared by the arms); ` +
      `${output.tasks.reduce((sum, t) => sum + (t.pages?.late ?? 0), 0)} added by a scoring pass; tasks whose last scoring pass still added one: ${unsettled.join(', ') || 'none'}.`,
    ''
  );

  out.push('## Core set: per arm, variant and budget', '', 'Held-out core tasks; unsupported and failed tasks excluded (reporting only; the G4-H criteria keep unsupported tasks). Answer-bearing over tasks with answer patterns; source recall over tasks with expectSources.', '');
  out.push(
    table(
      ['Arm', 'Budget', 'Variant', 'Answer-bearing', 'Source recall', 'MRR', 'nDCG@5', 'P@5', 'Duplicate rate', 'Hosts', 'Tokens', 'Freshness'],
      HYBRID_ARMS.flatMap((arm) =>
        HYBRID_BUDGETS.flatMap((budget) =>
          VARIANTS.map((variant) => {
            const group = output.tasks.filter((t) => t.set === 'core' && t.arms[arm].status === 'ok' && !t.arms[arm].unsupported);
            const metrics = group.map((t) => metricsAt(t.arms[arm], budget, variant)).filter((m): m is StoredMetrics => !!m);
            const scorable = metrics.filter((m) => m.hasAnswer !== null);
            const withSources = group.filter((t) => t.arms[arm].sourceRank !== undefined);
            const fresh = metrics.map((m) => m.freshness).filter((f): f is number => typeof f === 'number');
            return [
              arm,
              budget,
              variant,
              pct(scorable.filter((m) => m.hasAnswer).length, scorable.length),
              pct(withSources.filter((t) => typeof t.arms[arm].sourceRank === 'number').length, withSources.length),
              fmt(mean(scorable.map((m) => m.rr))),
              fmt(mean(scorable.map((m) => m.ndcg5))),
              fmt(mean(scorable.map((m) => m.p5))),
              fmt(mean(metrics.map((m) => m.duplicateRate))),
              fmt(mean(metrics.map((m) => m.hosts)), 1),
              fmt(mean(metrics.map((m) => m.estimated)), 0),
              fresh.length ? fmt(mean(fresh)) : '–'
            ];
          })
        )
      )
    ),
    ''
  );

  out.push('## Rubric per arm, variant and budget', '', 'Tasks with facets, per set (never pooled); unsupported and failed tasks excluded.', '');
  for (const set of sets) {
    out.push(`### ${set}`, '');
    const faceted = output.tasks.filter((t) => t.set === set && HYBRID_ARMS.some((a) => metricsAt(t.arms[a], GATE_BUDGET, 'C')?.rubric || metricsAt(t.arms[a], GATE_BUDGET, 'C')?.navigational !== undefined));
    if (faceted.length === 0) {
      out.push('No scored task with facets or a navigational target.', '');
      continue;
    }
    out.push(
      table(
        ['Arm', 'Budget', 'Variant', 'Tasks', 'Facet coverage', 'Sides present', 'Domains', 'Types', 'Freshness', 'Primary share', 'Tokens / facet', 'Navigational'],
        HYBRID_ARMS.flatMap((arm) =>
          HYBRID_BUDGETS.flatMap((budget) =>
            VARIANTS.map((variant) => {
              const group = output.tasks.filter((t) => t.set === set && t.arms[arm].status === 'ok' && !t.arms[arm].unsupported);
              const metrics = group.map((t) => metricsAt(t.arms[arm], budget, variant)).filter((m): m is StoredMetrics => !!m);
              const rubrics = metrics.map((m) => m.rubric).filter((r): r is NonNullable<StoredMetrics['rubric']> => !!r);
              const nums = (values: readonly (number | null | undefined)[]) => values.filter((v): v is number => typeof v === 'number');
              const sides = nums(rubrics.map((r) => r.sidesPresent));
              const fresh = nums(rubrics.map((r) => r.freshness));
              const nav = metrics.filter((m) => m.navigational !== undefined);
              return [
                arm,
                budget,
                variant,
                rubrics.length,
                rubrics.length ? fmt(mean(rubrics.map((r) => r.facetCoverage))) : '–',
                sides.length ? fmt(mean(sides)) : '–',
                rubrics.length ? fmt(mean(rubrics.map((r) => r.domains)), 1) : '–',
                rubrics.length ? fmt(mean(rubrics.map((r) => r.sourceTypes)), 1) : '–',
                fresh.length ? fmt(mean(fresh)) : '–',
                nums(rubrics.map((r) => r.primaryShare)).length ? fmt(mean(nums(rubrics.map((r) => r.primaryShare)))) : '–',
                nums(rubrics.map((r) => r.tokensPerFacet)).length ? fmt(mean(nums(rubrics.map((r) => r.tokensPerFacet))), 0) : '–',
                nav.length ? pct(nav.filter((m) => m.navigational).length, nav.length) : '–'
              ];
            })
          )
        )
      ),
      ''
    );
  }

  out.push('## Citation accuracy and token budget (all tasks)', '', 'Passages verbatim in the cited text ÷ passages, per arm, variant and budget (A: snippets, n/a). Over budget: packed results whose estimate or re-measure exceeds the limit.', '');
  const violations: (string | number)[][] = [];
  out.push(
    table(
      ['Arm', 'Budget', ...VARIANTS.map((v) => `${v} citations`), 'Over budget'],
      HYBRID_ARMS.flatMap((arm) =>
        HYBRID_BUDGETS.map((budget) => {
          let over = 0;
          const cells = VARIANTS.map((variant) => {
            let checked = 0;
            let ok = 0;
            for (const t of output.tasks) {
              const m = metricsAt(t.arms[arm], budget, variant);
              if (!m) continue;
              if (!m.budget.ok) over += 1;
              if (!m.citation) continue;
              checked += m.citation.checked;
              ok += m.citation.verbatim;
              for (const v of m.citation.violations) violations.push([t.id, arm, budget, variant, v.evidence, v.kind, v.reason]);
            }
            return variant === 'A' ? 'n/a' : pct(ok, checked);
          });
          return [arm, budget, ...cells, over];
        })
      )
    ),
    ''
  );
  out.push(violations.length ? table(['Task', 'Arm', 'Budget', 'Variant', 'Evidence', 'Kind', 'Reason'], violations) : 'No citation violations.', '');

  out.push(`## G4-H verdict: ${output.verdict.pass ? '**pass**' : '**fail**'}${output.verdict.complete ? '' : ' (incomplete run)'}`, '');
  out.push(
    'Pre-registered criteria (docs/web-search/08-implementation-plan.md, G4 amendment 2026-12-19). Scope for 1–4: core tasks with answer patterns, excluding the arm\'s engine or Exa failures (unsupported tasks stay in), budget 2,500, variants A, B, C. Criterion 3 needs checked passages in every arm. Criterion 5 from the ledger rows created during the run.',
    '',
    table(
      ['#', 'Criterion', 'Result', 'Numbers'],
      output.verdict.criteria.map((criterion) => [criterion.id, criterion.title, criterion.pass ? 'pass' : 'fail', criterion.detail])
    ),
    ''
  );
  return out.join('\n');
}

function renderReviewSheet(date: string, entries: readonly ReviewEntry[]): string {
  const out = [
    `# Human review sheet — hybrid run ${date}`,
    '',
    'Arm S (SearXNG) only, supplementary held-out tasks, variant C at 2,500 tokens: the top 5 passages. Arms X and H cannot be retained (Exa terms) and get automatic measures only.',
    'Relevance: 0 (not relevant), 1 (partly), 2 (relevant). Authority: ok or weak. Not gating.',
    ''
  ];
  for (const entry of entries) {
    out.push(`## ${entry.id}: ${entry.query}`, '');
    if (entry.passages.length === 0) {
      out.push(`No passage (arm S status: ${entry.status}).`, '');
      continue;
    }
    for (const passage of entry.passages) {
      out.push(`### ${passage.rank}. ${passage.url}`, '', passage.text.split('\n').map((line) => `> ${line}`).join('\n'), '', '- Relevance (0-2): ', '- Authority (ok/weak): ', '');
    }
  }
  return out.join('\n');
}

// ── Command line ─────────────────────────────────────────────────────────────────────────────

export interface HybridMainOptions extends PrepareOptions {
  /** Tests: a temporary ledger path; production opens the fixed path. */
  readonly ledgerPath?: string;
  /** Tests: a temporary engine usage store path. */
  readonly engineUsagePath?: string;
  readonly log?: (line: string) => void;
}

function git(args: readonly string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: EVAL_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function runBudgetPropertyTest(): boolean {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = spawnSync(process.execPath, ['--test', '--import', 'tsx', '--test-name-pattern', 'budget property', 'test/search-budget.test.ts'], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'ignore'],
    timeout: 300_000
  });
  return result.status === 0;
}

/**
 * The --check counterpart of openEngineUsageStore's checks, without writing anything (not even SQLite
 * sidecar files): owner-only permissions, a read-only open and the schema version. --run still opens it for writing, which proves writability.
 */
export function engineUsageReadOnlyProblem(file: string): string | undefined {
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    for (const [target, label] of [
      [path.dirname(file), 'directory'],
      [file, 'file']
    ] as const) {
      const stat = statSync(target);
      if (uid !== undefined && stat.uid !== uid) return `the engine usage ${label} is not owned by this user`;
      if ((stat.mode & 0o077) !== 0) return `the engine usage ${label} is accessible by other users (expected owner-only permissions)`;
    }
  } catch {
    return 'the engine usage store could not be inspected';
  }

  let db: DatabaseSync | undefined;
  try {
    // With no WAL sidecars (no writer has it open), a plain read-only open would create them: read the
    // file as immutable instead, which creates nothing. With a writer, the sidecars already exist.
    const live = existsSync(`${file}-wal`) && existsSync(`${file}-shm`);
    db = live ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, { readOnly: true });
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
    if (version?.value !== ENGINE_USAGE_SCHEMA_VERSION) return 'unknown engine usage store schema version';
    db.prepare('SELECT COUNT(*) AS n FROM charges').get();
    return undefined;
  } catch {
    return 'the engine usage store is damaged or unreadable';
  } finally {
    db?.close();
  }
}

function printPlan(plan: HybridPlan, log: (line: string) => void): void {
  const core = plan.tasks.filter((task) => (task.set ?? 'core') === 'core').length;
  log(`Hybrid run ${plan.date} (UTC): ${plan.tasks.length} tasks (${core} core held-out without ${HYBRID_EXCLUDED_IDS.join(', ')}, ${plan.tasks.length - core} supplementary held-out), ${HYBRID_PAUSE_MS / 1000} s apart.`);
  log(`  SearXNG ${plan.baseUrl.origin} (engine usage store and pacer, no cache). Exa: one lite request per task, ${EXA_VERIFIED_RESERVATION} µUSD each, at most ${EXA_REQUEST_CAP} ($${(EXA_SPEND_CAP / 1e6).toFixed(3)}). Brave and Tavily: not constructed.`);
  log(`  Meter daily fraction ${plan.dailyFraction}: daily cap ${plan.capacity.dailyCap} µUSD (${plan.capacity.requestsByDailyCap} requests), per-client cap ${plan.capacity.clientCap} µUSD (${plan.capacity.requestsByClientCap} requests).`);
  log(`  Outputs: ${plan.reportJson}, ${plan.reportMd}, ${plan.reviewSheet}, ${plan.snapshotDir}/`);
}

export async function hybridMain(argv: readonly string[], env: NodeJS.ProcessEnv, options: HybridMainOptions = {}): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const now = options.now ?? Date.now;
  let plan: ReturnType<typeof prepareHybrid>;
  try {
    plan = prepareHybrid(argv, env, options);
  } catch (error) {
    log((error as Error).message);
    return 2;
  }

  if ('help' in plan) {
    log(HELP);
    return 0;
  }

  const logger = createLogger('error');
  const ledger = openLedger(options.ledgerPath ? { dbPath: options.ledgerPath } : {});
  let engineUsage: EngineUsageStore | undefined;
  try {
    const meter = buildHybridMeter(plan, ledger, logger);
    try {
      preflight(ledger, meter, now());
    } catch (error) {
      log((error as Error).message);
      return 2;
    }

    // The engine usage store: --check only reads it (opening it for use would commit a write).
    const enginePath = resolveEngineUsagePath(options.engineUsagePath);
    if (plan.mode === 'check') {
      if (!existsSync(enginePath)) {
        log('  Engine usage store: absent; --run creates it.');
      } else {
        const problem = engineUsageReadOnlyProblem(enginePath);
        if (problem) {
          log(`Refusing to start: the SearXNG engine usage store is not usable (${problem}), so engine quotas cannot be honoured.`);
          return 2;
        }
        log('  Engine usage store: present, checked read-only.');
      }
    } else {
      engineUsage = openEngineUsageStore({ dbPath: enginePath });
      const health = engineUsage.health();
      if (!health.ok) {
        log(`Refusing to start: the SearXNG engine usage store is not usable (${health.detail}), so engine quotas cannot be honoured.`);
        return 2;
      }
    }

    printPlan(plan, log);
    if (plan.mode === 'check') {
      log('Check only: every refusal check passed; nothing was contacted and nothing was written.');
      return 0;
    }

    const searxng = createSearxngProvider({
      baseUrl: plan.baseUrl,
      userAgent: `web-fetch-mcp/${plan.config.serverVersion}`,
      outboundSecrets: [...plan.outboundSecrets, plan.exaKey],
      pacer: SEARXNG_PACER,
      ...(engineUsage ? { engineUsage } : {})
    });
    let engines: SnapshotEngineInfo;
    try {
      engines = await describeEngines(searxng);
    } catch {
      log(`SearXNG at ${plan.baseUrl.origin} did not answer GET /config. Start it with: npm run search:up. Nothing was sent to Exa.`);
      return 1;
    }

    const status = git(['status', '--porcelain']);
    const output = await runHybrid(
      {
        searxng,
        meter,
        ledger,
        pricing: plan.pricing,
        documentService: createDocumentService(plan.config, logger),
        search: plan.search,
        documents: { requestTimeoutMs: plan.config.requestTimeoutMs, maxFetchBytes: plan.config.maxFetchBytes },
        logger,
        engines,
        log,
        budgetPropertyTest: runBudgetPropertyTest,
        code: { commit: git(['rev-parse', 'HEAD']), dirty: status === null ? null : status.length > 0 }
      },
      { tasks: plan.tasks, date: plan.date, dailyFraction: plan.dailyFraction, reportJson: plan.reportJson, reportMd: plan.reportMd, reviewSheet: plan.reviewSheet, snapshotDir: plan.snapshotDir }
    );
    log(`Done: Exa dispatches ${output.exa.dispatches}; ${output.complete ? 'complete' : `stopped (${output.stopped})`}; G4-H ${output.verdict.pass ? 'pass' : 'fail'}. Written: ${plan.reportMd}`);
    return 0;
  } finally {
    engineUsage?.close();
    ledger.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  hybridMain(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  );
}
