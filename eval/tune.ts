import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DEFAULT_TUNING, withTuning, type Tuning } from '../src/search/tuning.js';
import { loadTasks, parseFlags, REPORTS_DIR, SNAPSHOTS_DIR, type EvalTask } from './common.js';
import { readSnapshot, scoreTask, type TaskScore, type VariantMetrics } from './score.js';

/**
 * `npm run eval:tune` (M6-T5): offline ablations of the R14 ranking constants on one frozen snapshot.
 * Replays provider responses and recorded pages only (no network). Scores variant C (the default
 * pipeline) per task with each alternative, holding everything else fixed, and applies the M6-T5
 * decision rule in whole tasks.
 *
 * These are **tuning** results: every task scored here is in-sample for the decision. They are not an
 * independent validation and say nothing about other task sets.
 */

const BUDGETS = [800, 2_500] as const;

type Metric = 'answer' | 'expectedRead' | 'rr' | 'ndcg5' | 'duplicateRate' | 'hosts' | 'sourceFound';
const HIGHER_IS_BETTER: Record<Metric, boolean> = { answer: true, expectedRead: true, rr: true, ndcg5: true, duplicateRate: false, hosts: true, sourceFound: true };

interface Alternative {
  readonly label: string;
  readonly overrides: Partial<Tuning>;
  /** The rule's neutral setting: a candidate for "remove". */
  readonly neutral?: boolean;
}

interface Rule {
  readonly name: string;
  readonly current: string;
  readonly alternatives: readonly Alternative[];
  readonly metrics: readonly Metric[];
  /** Restricts the comparison to these tasks (exact-quote tasks, tasks given alternates). */
  readonly only?: (task: EvalTask) => boolean;
  readonly onlyLabel?: string;
}

const RULES: readonly Rule[] = [
  {
    name: 'Host diversity in page selection',
    current: '1.0 / 0.6 / 0.3',
    alternatives: [
      { label: 'off', overrides: { hostFactors: [1, 1, 1] }, neutral: true },
      { label: '1.0 / 0.8 / 0.5', overrides: { hostFactors: [1, 0.8, 0.5] } }
    ],
    metrics: ['expectedRead', 'answer']
  },
  {
    name: 'Redundancy weight in evidence selection',
    current: '0.5',
    alternatives: [
      { label: '0', overrides: { redundancyWeight: 0 }, neutral: true },
      { label: '0.3', overrides: { redundancyWeight: 0.3 } },
      { label: '0.7', overrides: { redundancyWeight: 0.7 } }
    ],
    metrics: ['answer', 'duplicateRate']
  },
  {
    name: 'Per-source decay',
    current: '0.85',
    alternatives: [
      { label: '1.0', overrides: { sourceDecay: 1 }, neutral: true },
      { label: '0.7', overrides: { sourceDecay: 0.7 } }
    ],
    metrics: ['answer', 'hosts']
  },
  {
    name: 'Heading and title boosts',
    current: 'heading 2, title 1',
    alternatives: [
      { label: 'heading 1, title 0', overrides: { headingWeight: 1, titleWeight: 0 } },
      { label: 'heading 3, title 1', overrides: { headingWeight: 3, titleWeight: 1 } }
    ],
    metrics: ['rr', 'ndcg5', 'answer']
  },
  {
    name: 'Phrase bonus',
    current: '1.25',
    alternatives: [{ label: '1.0', overrides: { phraseBonus: 1 }, neutral: true }],
    metrics: ['rr', 'answer'],
    only: (task) => /"[^"]+"/.test(task.query),
    onlyLabel: 'tasks with a quoted phrase'
  },
  {
    name: 'Alternate-query weight',
    current: '0.8',
    alternatives: [
      { label: '1.0', overrides: { alternateWeight: 1 }, neutral: true },
      { label: '0.5', overrides: { alternateWeight: 0.5 } }
    ],
    metrics: ['sourceFound', 'answer'],
    only: (task) => (task.args.alternateQueries?.length ?? 0) > 0,
    onlyLabel: 'tasks given alternate queries'
  },
  {
    name: 'Title-and-snippet overlap factor in page selection',
    current: 'on (0.75–1.25)',
    alternatives: [{ label: 'off', overrides: { overlap: false }, neutral: true }],
    metrics: ['expectedRead', 'answer']
  }
];

/** Live-only rules: the snapshot cannot exercise them. */
const LIVE_ONLY = [
  { name: 'Host fetchability memory (×0.3 after 2 failures in 30 min)', why: 'needs a live run of 15 tasks (fetch success, fetch-stage time); no live run in this session' },
  { name: 'Soft stop (60 %, 3 pages)', why: 'needs the same live run (answer-bearing recall versus p90 latency); a replay has no real fetch timing' }
];

const MIN_TASKS = 40;
const CHANGE_MARGIN = 3;
/**
 * An alternative that asks for more than this many pages the snapshot never recorded (beyond the
 * baseline's misses) cannot be judged by replay: its page choices are mostly unobservable.
 */
const MAX_EXTRA_MISSES = 5;

/**
 * Release decisions that differ from the rule's outcome, with the reason (M6-T5 "prefer keep";
 * owner safeguard 3: no ranking change without independent validation in the release session).
 */
const RELEASE_DECISIONS: Readonly<Record<string, string>> = {
  'Redundancy weight in evidence selection':
    'kept for this release: the rule allows removal (no measured effect on 48 tasks), but removing a ranking term without an independent check is deferred; optional follow-up'
};

interface TaskValues {
  readonly id: string;
  readonly values: ReadonlyMap<number, Partial<Record<Metric, number>>>;
  readonly misses: number;
}

function metricValues(score: TaskScore, budget: number): Partial<Record<Metric, number>> {
  const c = score.variants?.get(budget)?.get('C') as VariantMetrics | undefined;
  if (!c) return {};
  return {
    ...(c.hasAnswer !== null ? { answer: c.hasAnswer ? 1 : 0 } : {}),
    ...(score.expectedRead !== undefined ? { expectedRead: score.expectedRead ? 1 : 0 } : {}),
    rr: c.rr,
    ndcg5: c.ndcg5,
    duplicateRate: c.duplicateRate,
    hosts: c.hosts,
    ...(score.sourceRank !== undefined ? { sourceFound: score.sourceRank === null ? 0 : 1 } : {})
  };
}

async function scoreAll(tasks: readonly EvalTask[], snapshots: ReturnType<typeof readSnapshot>['tasks'], asOf: Date): Promise<TaskValues[]> {
  const out: TaskValues[] = [];
  for (const task of tasks) {
    const score = await scoreTask(task, snapshots.get(task.id), BUDGETS, asOf);
    if (score.status !== 'ok') continue;
    out.push({ id: task.id, values: new Map(BUDGETS.map((budget) => [budget, metricValues(score, budget)])), misses: score.replayMisses });
  }
  return out;
}

interface Comparison {
  readonly better: number;
  readonly worse: number;
  readonly changed: number;
}

function compare(base: readonly TaskValues[], alt: readonly TaskValues[], budget: number, metric: Metric, ids: ReadonlySet<string>): Comparison {
  const byId = new Map(alt.map((entry) => [entry.id, entry]));
  let better = 0;
  let worse = 0;
  for (const entry of base) {
    if (!ids.has(entry.id)) continue;
    const a = entry.values.get(budget)?.[metric];
    const b = byId.get(entry.id)?.values.get(budget)?.[metric];
    if (a === undefined || b === undefined || Math.abs(a - b) < 1e-9) continue;
    if (b > a === HIGHER_IS_BETTER[metric]) better += 1;
    else worse += 1;
  }
  return { better, worse, changed: better + worse };
}

function total(values: readonly TaskValues[], budget: number, metric: Metric, ids: ReadonlySet<string>): string {
  const list = values.filter((entry) => ids.has(entry.id)).map((entry) => entry.values.get(budget)?.[metric]).filter((v): v is number => v !== undefined);
  if (list.length === 0) return '–';
  if (metric === 'answer' || metric === 'expectedRead' || metric === 'sourceFound') return `${list.reduce((a, b) => a + b, 0)}/${list.length}`;
  return (list.reduce((a, b) => a + b, 0) / list.length).toFixed(metric === 'hosts' ? 2 : 3);
}

const METRIC_LABEL: Record<Metric, string> = {
  answer: 'answer-bearing',
  expectedRead: 'expected source read',
  rr: 'MRR',
  ndcg5: 'nDCG@5',
  duplicateRate: 'duplicate rate',
  hosts: 'hosts in evidence',
  sourceFound: 'source recall'
};

export async function tune(options: { snapshotDir: string; tasks: readonly EvalTask[]; date: string }): Promise<string> {
  const { manifest, tasks: snapshots } = readSnapshot(options.snapshotDir);
  const asOf = new Date(`${manifest.date}T23:59:59Z`);
  const base = await scoreAll(options.tasks, snapshots, asOf);
  const baseMisses = base.reduce((sum, entry) => sum + entry.misses, 0);

  const lines: string[] = [];
  const decisions: string[][] = [];
  lines.push(`# Tuning report (M6-T5) — snapshot ${options.date}`, '');
  lines.push(
    '**Tuning, in-sample.** Every task below is used to make the decision, so these numbers are not an independent validation. ' +
      'Offline replay of the frozen snapshot (recorded provider responses and pages; no network), variant C (the default pipeline), ' +
      `budgets ${BUDGETS.join(' and ')}. A page the alternative selects but the snapshot never fetched counts as a failed read ("replay misses"), ` +
      'which biases selection changes against the alternative; misses are reported per alternative.',
    '',
    'Deviation from M6-T5 (owner-approved release plan, 2026-12-20): no fresh snapshot and no live run were taken; the frozen core snapshot predates ' +
      'M6 document dedupe, which accounts for the baseline replay misses (a dropped duplicate asks for a replacement page the snapshot never fetched). ' +
      'The supplementary held-out snapshot was not used here, so it stays independent of these decisions.',
    ''
  );
  lines.push(
    `Scored tasks: ${base.length} (engine failures excluded). Baseline replay misses: ${baseMisses}. ` +
      `Decision rule (M6-T5, in whole tasks): **change** only if the alternative is better on the primary metric in at least ${CHANGE_MARGIN} more tasks than it is worse at both budgets and loses no answer-bearing task; ` +
      '**remove** a rule only if its neutral setting changes the outcome of at most 1 task on every listed metric at both budgets; otherwise **keep**. ' +
      `No decision on fewer than ${MIN_TASKS} tasks: rules limited to a few tasks are "not enough data, default kept".`,
    ''
  );

  for (const rule of RULES) {
    const ids = new Set(base.filter((entry) => !rule.only || rule.only(options.tasks.find((task) => task.id === entry.id) as EvalTask)).map((entry) => entry.id));
    lines.push(`## ${rule.name} (current ${rule.current})`, '');
    if (rule.onlyLabel) lines.push(`Compared on ${rule.onlyLabel}: ${ids.size}.`, '');
    lines.push(`Primary metric: ${METRIC_LABEL[rule.metrics[0]]}.`, '');
    lines.push('| Setting | Budget | Replay misses | ' + rule.metrics.map((m) => `${METRIC_LABEL[m]} (total) | better / worse`).join(' | ') + ' |');
    lines.push('| --- | --- | --- | ' + rule.metrics.map(() => '--- | ---').join(' | ') + ' |');
    for (const budget of BUDGETS) {
      lines.push(`| current | ${budget} | ${baseMisses} | ` + rule.metrics.map((m) => `${total(base, budget, m, ids)} | –`).join(' | ') + ' |');
    }

    const verdicts: string[] = [];
    for (const alternative of rule.alternatives) {
      const alt = await withTuning(alternative.overrides, () => scoreAll(options.tasks, snapshots, asOf));
      const misses = alt.reduce((sum, entry) => sum + entry.misses, 0);
      const perBudget = BUDGETS.map((budget) => ({ budget, results: rule.metrics.map((metric) => compare(base, alt, budget, metric, ids)) }));
      for (const { budget, results } of perBudget) {
        lines.push(
          `| ${alternative.label} | ${budget} | ${misses} | ` +
            rule.metrics.map((metric, i) => `${total(alt, budget, metric, ids)} | ${results[i].better} / ${results[i].worse}`).join(' | ') +
            ' |'
        );
      }

      if (misses > baseMisses + MAX_EXTRA_MISSES) {
        verdicts.push(`inconclusive (${alternative.label}: ${misses} replay misses vs ${baseMisses}; the replay cannot see the pages it would read)`);
        continue;
      }
      const answerIndex = rule.metrics.indexOf('answer');
      const losesAnswer = answerIndex >= 0 && perBudget.some(({ results }) => results[answerIndex].worse > 0);
      const changeWins = perBudget.every(({ results }) => results[0].better - results[0].worse >= CHANGE_MARGIN) && !losesAnswer;
      const removable = Boolean(alternative.neutral) && perBudget.every(({ results }) => results.every((r) => r.changed <= 1));
      verdicts.push(
        changeWins ? `change to ${alternative.label}` : removable ? `remove (neutral ${alternative.label} changes ≤ 1 task)` : `no (${alternative.label})`
      );
    }
    lines.push('');

    let outcome: string;
    if (ids.size < MIN_TASKS) outcome = 'not enough data, default kept';
    else if (verdicts.some((v) => v.startsWith('change'))) outcome = verdicts.find((v) => v.startsWith('change')) as string;
    else if (verdicts.some((v) => v.startsWith('remove'))) outcome = verdicts.find((v) => v.startsWith('remove')) as string;
    else if (verdicts.some((v) => v.startsWith('inconclusive'))) outcome = `${verdicts.find((v) => v.startsWith('inconclusive'))}, default kept`;
    else outcome = 'kept';
    const release = RELEASE_DECISIONS[rule.name] ?? (outcome.startsWith('change') || outcome.startsWith('remove') ? outcome : 'kept');
    lines.push(`**Outcome (rule as applied): ${outcome}.** Release decision: ${release}.`, '');
    decisions.push([rule.name, rule.current, String(ids.size), outcome, release]);
  }

  for (const rule of LIVE_ONLY) {
    decisions.push([rule.name, 'default', '0', `not enough data (${rule.why})`, 'kept']);
  }

  return [
    ...lines.slice(0, 4),
    '## Summary',
    '',
    '| Rule | Current | Tasks compared | Outcome (rule as applied) | Release decision |',
    '| --- | --- | --- | --- | --- |',
    ...decisions.map((row) => `| ${row.join(' | ')} |`),
    '',
    ...lines.slice(4)
  ].join('\n');
}

async function main(): Promise<number> {
  const flags = parseFlags(process.argv.slice(2), { snapshot: 'value', out: 'value' });
  const date = typeof flags.snapshot === 'string' ? flags.snapshot : '2026-12-19';
  const tasks = loadTasks({ set: 'core' });
  const markdown = await tune({ snapshotDir: path.join(SNAPSHOTS_DIR, date), tasks, date });
  const out = typeof flags.out === 'string' ? path.resolve(flags.out) : path.join(REPORTS_DIR, `${new Date().toISOString().slice(0, 10)}-tuning.md`);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${markdown}\n`);
  console.log(`Tuning report written: ${out}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}

export { DEFAULT_TUNING };
