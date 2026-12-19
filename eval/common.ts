import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { WebSearchInput } from '../src/search/contract.js';
import type { ProviderInfo, SearchCandidate } from '../src/search/types.js';

/**
 * Shared types and helpers of the evaluation harness (M4-T5): the task file and the snapshot
 * format. Nothing here touches the network.
 */

export const EVAL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const TASKS_FILE = path.join(EVAL_DIR, 'tasks.jsonl');
export const SNAPSHOTS_DIR = path.join(EVAL_DIR, 'snapshots');
export const REPORTS_DIR = path.join(EVAL_DIR, 'reports');

export type Split = 'dev' | 'heldout';
export type SplitOption = Split | 'all';

export type TaskArgs = Partial<
  Pick<WebSearchInput, 'mode' | 'category' | 'freshness' | 'includeDomains' | 'excludeDomains' | 'alternateQueries' | 'language'>
>;

export interface EvalTask {
  readonly id: string;
  readonly category: string;
  readonly query: string;
  readonly args: TaskArgs;
  /** Substrings of acceptable source URLs; empty = any source. */
  readonly expectSources: readonly string[];
  /** Case-insensitive regex sources; a passage matching any is answer-bearing. */
  readonly answerPatterns: readonly string[];
  /** "all": the evidence as a whole must match every pattern (each by some passage). Default "any". */
  readonly answerMode?: 'any' | 'all';
  /** Patterns are filled in, with `validOn`, when the snapshot is hand-checked. */
  readonly answerAtSnapshot?: boolean;
  readonly validOn?: string;
  readonly timeSensitive: boolean;
  /** Only the source is judged (no answer pattern). */
  readonly sourceTask?: boolean;
  /** Distinct hosts required among evidence sources. */
  readonly minHosts?: number;
  /** Ambiguous queries: sense name → case-insensitive regex, matched against what the caller sees. */
  readonly senses?: Readonly<Record<string, string>>;
  readonly minSenses?: number;
  readonly expectNoAnswer?: boolean;
  /** Prose criterion for what cannot be a regex (judged by hand). */
  readonly criteria?: string;
  readonly split: Split;
  readonly labelStatus: 'draft' | 'reviewed' | 'frozen';
  readonly notes?: string;
}

const MODES = new Set(['discovery', 'balanced', 'deep']);

export function parseTasks(text: string): EvalTask[] {
  const tasks: EvalTask[] = [];
  const ids = new Set<string>();
  text.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    let task: EvalTask;
    try {
      task = JSON.parse(line) as EvalTask;
    } catch {
      throw new Error(`tasks.jsonl line ${index + 1}: not valid JSON`);
    }

    const where = `tasks.jsonl line ${index + 1} (${String(task.id)})`;
    if (typeof task.id !== 'string' || !task.id) throw new Error(`${where}: missing id`);
    if (ids.has(task.id)) throw new Error(`${where}: duplicate id`);
    ids.add(task.id);
    if (typeof task.query !== 'string' || !task.query.trim()) throw new Error(`${where}: missing query`);
    if (typeof task.category !== 'string' || !task.category) throw new Error(`${where}: missing category`);
    if (!task.args || typeof task.args !== 'object') throw new Error(`${where}: args must be an object`);
    if (task.args.mode !== undefined && !MODES.has(task.args.mode)) throw new Error(`${where}: unknown mode`);
    if (!Array.isArray(task.expectSources)) throw new Error(`${where}: expectSources must be an array`);
    if (!Array.isArray(task.answerPatterns)) throw new Error(`${where}: answerPatterns must be an array`);
    if (task.split !== 'dev' && task.split !== 'heldout') throw new Error(`${where}: split must be dev or heldout`);
    for (const pattern of [...task.answerPatterns, ...Object.values(task.senses ?? {})]) {
      try {
        new RegExp(pattern, 'i');
      } catch {
        throw new Error(`${where}: invalid pattern ${JSON.stringify(pattern)}`);
      }
    }

    tasks.push(task);
  });
  return tasks;
}

export function loadTasks(file = TASKS_FILE): EvalTask[] {
  return parseTasks(readFileSync(file, 'utf8'));
}

/** `--split` and `--only` selection. Unknown ids are an error (a typo must not silently run nothing). */
export function selectTasks(tasks: readonly EvalTask[], options: { split?: SplitOption; only?: readonly string[] }): EvalTask[] {
  const split = options.split ?? 'all';
  if (options.only && options.only.length > 0) {
    const known = new Set(tasks.map((task) => task.id));
    const unknown = options.only.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new Error(`Unknown task id(s): ${unknown.join(', ')}`);
  }

  return tasks.filter(
    (task) => (split === 'all' || task.split === split) && (!options.only || options.only.length === 0 || options.only.includes(task.id))
  );
}

/** Local calendar date, YYYY-MM-DD. */
export function localDate(at = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** Minimal `--flag value` / `--flag=value` parser. Unknown flags are an error. */
export function parseFlags(argv: readonly string[], known: Readonly<Record<string, 'value' | 'boolean'>>): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
    const kind = known[name];
    if (!kind) throw new Error(`Unknown option: --${name}`);
    if (kind === 'boolean') {
      out[name] = true;
      continue;
    }

    const value = inline ?? argv[(i += 1)];
    if (value === undefined || value.startsWith('--')) throw new Error(`Option --${name} needs a value`);
    out[name] = value;
  }

  return out;
}

export function parseSplit(value: string | true | undefined): SplitOption {
  if (value === undefined) return 'all';
  if (value === 'dev' || value === 'heldout' || value === 'all') return value;
  throw new Error('--split must be dev, heldout or all');
}

// ── Snapshot format ───────────────────────────────────────────────────────────────────────────

export const SNAPSHOT_FORMAT = 1;

/** Only these /config facts are kept: never the whole object (it carries e.g. brand.CONTACT_URL). */
export interface SnapshotEngineInfo {
  readonly version: string | null;
  readonly engines: readonly { readonly name: string; readonly categories: readonly string[]; readonly enabled: boolean }[];
}

export function pickEngineInfo(info: ProviderInfo): SnapshotEngineInfo {
  return {
    version: typeof info.version === 'string' ? info.version : null,
    // describe() lists enabled engines only.
    engines: info.engines.map((engine) => ({
      name: String(engine.name),
      categories: engine.categories.map(String),
      enabled: true
    }))
  };
}

export interface ProviderRecord {
  readonly queryIndex: number;
  /** As sent (site: filters included). */
  readonly query: string;
  readonly category: string;
  readonly freshness?: string;
  readonly language?: string;
  readonly startedAt: string;
  readonly ms: number;
  readonly ok: boolean;
  /** SearchProviderError kind (or "error") when not ok. */
  readonly error?: string;
  /** Results SearXNG returned (after the adapter's parsing), before the Brave exclusion. */
  readonly received: number;
  /** Results dropped because every engine that returned them is Brave-derived (never fetched). */
  readonly droppedBrave: number;
  readonly enginesResponded: readonly string[];
  readonly enginesUnresponsive: readonly { readonly engine: string; readonly reason: string }[];
  /** Engines left out of the request by the per-engine quotas or spacing (absent when none). */
  readonly enginesSkipped?: readonly { readonly engine: string; readonly reason: string }[];
  readonly timeRangeApplied: boolean;
  /** What the pipeline saw. */
  readonly candidates: readonly SearchCandidate[];
}

export interface StoredDocument {
  readonly requestedUrl: string;
  readonly finalUrl: string;
  readonly title?: string;
  readonly markdown: string;
  readonly contentType: string;
  readonly contentKind: string;
  readonly statusCode: number;
  readonly fetchedAt: string;
  readonly contentBytes: number;
  readonly metadata?: { readonly publishedAt?: string; readonly modifiedAt?: string; readonly canonicalUrl?: string; readonly dateSource?: string };
  readonly truncated: boolean;
  readonly quality: { readonly chars: number; readonly thin: boolean };
  readonly timings: { readonly fetchMs: number; readonly convertMs: number };
}

export type DocumentRecord =
  | { readonly url: string; readonly order: number; readonly startedAt: string; readonly ms: number; readonly ok: true; readonly document: StoredDocument }
  | { readonly url: string; readonly order: number; readonly startedAt: string; readonly ms: number; readonly ok: false; readonly failure: string };

export type TaskStatus = 'ok' | 'engine_failure';

export interface AttemptRecord {
  readonly startedAt: string;
  readonly ms: number;
  readonly candidates: number;
  readonly unresponsive: number;
  /** Tool error type when the search itself failed. */
  readonly error?: string;
}

export interface TaskSnapshot {
  readonly format: number;
  readonly id: string;
  readonly category: string;
  readonly split: Split;
  readonly query: string;
  readonly args: TaskArgs;
  /** The exact web_search input used (task args + maxPages 8). */
  readonly input: Record<string, unknown>;
  readonly status: TaskStatus;
  readonly attempts: readonly AttemptRecord[];
  /** Of the final attempt. */
  readonly provider: readonly ProviderRecord[];
  readonly documents: readonly DocumentRecord[];
  readonly droppedBrave: number;
  readonly enginesAnswered: readonly string[];
  readonly enginesUnresponsive: readonly { readonly engine: string; readonly reason: string }[];
  /** Summary of the live pipeline's own result (no page text). */
  readonly live?: {
    readonly status: string;
    readonly diagnostics: unknown;
    readonly budget: unknown;
    readonly sources: readonly { readonly url: string; readonly retrieval: string; readonly failure?: string }[];
  };
  readonly error?: { readonly type: string; readonly kind?: string };
  readonly timings: { readonly totalMs: number };
}

export interface SnapshotManifest {
  readonly format: number;
  readonly date: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly code: { readonly commit: string | null; readonly dirty: boolean | null };
  readonly tasksFileSha256: string | null;
  readonly options: { readonly split: SplitOption; readonly only: readonly string[]; readonly maxPages: number; readonly pauseMs: number; readonly retryDelayMs: number };
  readonly provider: 'searxng';
  readonly meteredProviders: 'excluded';
  readonly braveResults: 'excluded';
  readonly searxng: SnapshotEngineInfo;
  readonly tasks: readonly { readonly id: string; readonly split: Split; readonly status?: TaskStatus }[];
}
