import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadTasks, type EvalTask } from '../eval/common.js';
import {
  checkBudget,
  checkCitations,
  isPrimarySource,
  navigationalSuccess,
  presented,
  registrableDomain,
  rubricMetrics,
  sourceType
} from '../eval/rubric.js';
import { parseSet, reportName, scoreSnapshot, type Variant } from '../eval/score.js';
import type { WebSearchResult } from '../src/search/contract.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'eval');
const SNAPSHOT = path.join(FIXTURES, 'snapshots', '2026-01-15');
const fixtureTasks = () => loadTasks(path.join(FIXTURES, 'tasks.jsonl'));

function result(parts: { sources: WebSearchResult['sources']; evidence: WebSearchResult['evidence']; estimated?: number; limit?: number }): WebSearchResult {
  return {
    ok: true,
    query: 'q',
    status: 'ok',
    mode: 'balanced',
    contentTrust: 'untrusted_web_content',
    applied: { category: 'general' },
    sources: parts.sources,
    evidence: parts.evidence,
    diagnostics: { ranking: 'lexical', engines: { unresponsive: [] }, counts: { candidates: 0, pagesAttempted: 0, pagesFetched: 0, passages: 0, sourcesWithEvidence: 0 }, notes: [], elapsedMs: 0 },
    budget: { limit: parts.limit ?? 2500, estimated: parts.estimated ?? 300, basis: 'caller', omittedPassages: 0 }
  };
}

const RUBRIC_TASK: EvalTask = {
  id: 'X-T-1',
  category: 'community_opinion',
  query: 'is the thing good',
  args: {},
  expectSources: [],
  answerPatterns: [],
  timeSensitive: true,
  split: 'heldout',
  labelStatus: 'frozen',
  set: 'supplementary',
  facets: [
    { id: 'speed', description: 'speed', patterns: ['\\bfast(er)?\\b'] },
    { id: 'cost', description: 'cost', patterns: ['\\bcheap\\b', 'pric(e|ing)'] },
    { id: 'docs', description: 'docs', patterns: ['documentation'] }
  ],
  sides: [
    { id: 'pro', description: 'pro', patterns: ['love it'] },
    { id: 'con', description: 'con', patterns: ['hate it'] }
  ],
  sourceMix: { types: ['community', 'official'], primaryDomains: ['thing.example.org', 'github.com/thing/thing'] },
  windowDays: 30
};

test('registrable domains, primary domains with a path prefix, and the community/blog table', () => {
  assert.equal(registrableDomain('docs.python.org'), 'python.org');
  assert.equal(registrableDomain('www.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(registrableDomain('news.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(registrableDomain('qwenlm.github.io'), 'qwenlm.github.io');
  assert.equal(registrableDomain('localhost'), 'localhost');

  assert.equal(isPrimarySource('https://github.com/thing/thing/issues/1', ['github.com/thing/thing']), true);
  assert.equal(isPrimarySource('https://github.com/thing/thingamajig', ['github.com/thing/thing']), false);
  assert.equal(isPrimarySource('https://docs.thing.example.org/x', ['thing.example.org']), true);
  assert.equal(isPrimarySource('https://notthing.example.org/x', ['thing.example.org']), false);

  assert.equal(sourceType('https://news.ycombinator.com/item?id=1', []), 'community');
  assert.equal(sourceType('https://old.reddit.com/r/x', []), 'community');
  assert.equal(sourceType('https://unix.stackexchange.com/q/1', []), 'community');
  assert.equal(sourceType('https://stackoverflow.com/q/1', []), 'community');
  assert.equal(sourceType('https://lobste.rs/s/abc', []), 'community');
  assert.equal(sourceType('https://dev.to/a/b', []), 'blog');
  assert.equal(sourceType('https://someone.medium.com/post', []), 'blog');
  assert.equal(sourceType('https://example.com/', []), 'other');
  // A task's primary domains win over the table.
  assert.equal(sourceType('https://news.ycombinator.com/item?id=1', ['news.ycombinator.com']), 'primary');
});

test('rubric metrics: facet coverage, sides, domains, source types, freshness, primary share, tokens per facet', () => {
  const r = result({
    estimated: 600,
    sources: [
      { id: 'S1', title: 'Thing', url: 'https://thing.example.org/docs', retrieval: 'fetched', engines: ['x'], publishedAt: '2026-01-10T00:00:00Z' },
      { id: 'S2', title: 'HN', url: 'https://news.ycombinator.com/item?id=9', retrieval: 'fetched', engines: ['x'], publishedAt: '2025-01-01T00:00:00Z' },
      { id: 'S3', title: 'Blog', url: 'https://blog.example.net/post', retrieval: 'fetched', engines: ['x'] },
      { id: 'S4', title: 'Unused', url: 'https://unused.example.com/', retrieval: 'snippet_only', engines: ['x'], snippet: 'documentation here' }
    ],
    evidence: [
      { source: 'S2', id: 'S2.p0', kind: 'page_passage', text: 'It is fast and I love it', rank: 2 },
      { source: 'S1', id: 'S1.p3', kind: 'page_passage', text: 'Pricing: cheap', rank: 1 },
      { source: 'S3', id: 'S3.p1', kind: 'page_passage', text: 'Nothing relevant', rank: 3 }
    ]
  });
  const asOf = new Date('2026-01-15T23:59:59Z');
  const c = rubricMetrics(RUBRIC_TASK, presented(r, false), r.budget.estimated, asOf);
  assert.ok(c);
  assert.equal(c.facets, 3);
  assert.equal(c.facetsCovered, 2, 'speed and cost; "documentation" is only on an uncited source');
  assert.equal(c.facetCoverage, 2 / 3);
  assert.equal(c.sidesPresent, 1);
  assert.equal(c.domains, 3);
  assert.deepEqual(c.typeCounts, { primary: 1, community: 1, blog: 0, other: 1 });
  assert.equal(c.sourceTypes, 3);
  assert.equal(c.freshness, 0.5, 'two dated sources, one inside 30 days; the undated one is not counted');
  assert.equal(c.primaryShare, 1 / 3);
  assert.equal(c.tokensPerFacet, 300);

  // Variant A: every listed source's title and snippet.
  const a = rubricMetrics(RUBRIC_TASK, presented(r, true), r.budget.estimated, asOf);
  assert.equal(a?.facetsCovered, 1, 'documentation, from the snippet of S4');
  assert.equal(a?.domains, 4);

  const none = rubricMetrics(RUBRIC_TASK, { texts: ['nothing'], sources: [] }, 100, asOf);
  assert.equal(none?.tokensPerFacet, null);
  assert.equal(none?.primaryShare, null);
  assert.equal(none?.freshness, null);
  assert.equal(rubricMetrics({ ...RUBRIC_TASK, facets: undefined }, { texts: [], sources: [] }, 0, asOf), undefined);
});

test('navigational success: the expected source is among the listed sources', () => {
  const task: EvalTask = { ...RUBRIC_TASK, set: 'core', navigational: true, expectSources: ['github.com/thing/thing'], facets: undefined, sides: undefined };
  const listed = (url: string) => result({ sources: [{ id: 'S1', title: 't', url, retrieval: 'snippet_only', engines: ['x'] }], evidence: [] });
  assert.equal(navigationalSuccess(task, listed('https://github.com/thing/thing')), true);
  assert.equal(navigationalSuccess(task, listed('https://github.com/other/thing')), false);
  assert.equal(navigationalSuccess({ ...task, navigational: undefined }, listed('https://github.com/thing/thing')), undefined);
});

test('citation accuracy: verbatim after whitespace normalisation, violations listed by evidence id', () => {
  const page = '# Title\n\nFirst   paragraph\nwraps here.\n\n## Section\n\nSecond paragraph.';
  const r = result({
    sources: [
      { id: 'S1', title: 't', url: 'https://a.example.org/', retrieval: 'fetched', engines: ['x'] },
      { id: 'S2', title: 't', url: 'https://b.example.org/', retrieval: 'provider_excerpt', engines: ['exa'] }
    ],
    evidence: [
      { source: 'S1', id: 'S1.p0', kind: 'page_passage', text: 'First paragraph wraps here.', rank: 1 },
      { source: 'S1', id: 'S1.p1', kind: 'page_passage', text: 'First paragraph wraps here.\n\nSecond paragraph.', rank: 2 },
      { source: 'S1', id: 'S1.p2', kind: 'page_passage', text: 'Invented sentence.', rank: 3 },
      { source: 'S2', id: 'S2.e0', kind: 'provider_excerpt', text: 'excerpt text', rank: 4 }
    ]
  });
  const cited = (source: { url: string }, kind: string) => (kind === 'page_passage' && source.url === 'https://a.example.org/' ? page : kind === 'provider_excerpt' ? 'some excerpt text here' : undefined);
  const check = checkCitations(r, cited);
  assert.equal(check.checked, 4);
  assert.equal(check.verbatim, 2);
  assert.deepEqual(check.violations, [
    { evidence: 'S1.p1', kind: 'page_passage', reason: 'blocks_in_order' },
    { evidence: 'S1.p2', kind: 'page_passage', reason: 'not_verbatim' }
  ]);
  assert.deepEqual(check.byKind.provider_excerpt, { checked: 1, verbatim: 1 });
  assert.equal(checkCitations(r, () => undefined).violations.every((v) => v.reason === 'no_text'), true);
});

test('budget check: the stated estimate and a re-measure must both be within the limit', () => {
  const small = result({ sources: [], evidence: [], estimated: 100, limit: 800 });
  assert.equal(checkBudget(small, 800).ok, true);
  assert.equal(checkBudget({ ...small, budget: { ...small.budget, estimated: 900 } }, 800).ok, false);
  const big = result({ sources: [], evidence: [{ source: 'S1', id: 'S1.p0', kind: 'page_passage', text: 'x'.repeat(5000), rank: 1 }], estimated: 100 });
  assert.equal(checkBudget(big, 800).ok, false, 'the re-measured size counts even when the stated estimate is low');
});

test('eval:score: core and supplementary are reported separately; unsupported tasks are listed, kept in the pre-registered G4 and shown without in a non-gating line', async () => {
  const base = fixtureTasks();
  const byId = new Map(base.map((task) => [task.id, task]));
  const tasks: EvalTask[] = [
    byId.get('FX-1') as EvalTask,
    { ...(byId.get('FX-2') as EvalTask), unsupportedOn: ['searxng'] },
    byId.get('FX-3') as EvalTask,
    { ...(byId.get('FX-4') as EvalTask), answerPatterns: [], navigational: true },
    {
      ...(byId.get('FX-1') as EvalTask),
      id: 'FX-1',
      set: 'supplementary',
      answerPatterns: [],
      facets: [
        { id: 'timeout', description: 'the default', patterns: ['30 seconds'] },
        { id: 'missing', description: 'never present', patterns: ['zzzz-never'] }
      ],
      sourceMix: { types: ['official'], primaryDomains: ['docs.example.org'] }
    }
  ];
  // The supplementary copy reuses FX-1's snapshot file; ids only need to be unique within a set here.
  const { scores, markdown } = await scoreSnapshot({ snapshotDir: SNAPSHOT, tasks });
  const fx2 = scores.find((s) => s.task.id === 'FX-2');
  assert.equal(fx2?.unsupported, true);
  // The pre-registered G4 rule counts tasks with answer patterns that were not engine failures: FX-2
  // stays in (FX-3, the engine failure, does not), exactly as before unsupportedOn existed.
  assert.match(markdown, /## Gate G4 \(budget 2500\)[\s\S]*?\| heldout \| 1 \| 0 \| 1 \| 1 \| 1 \| 0 \| fail \|/);
  // The other pre-registered sections keep it as well.
  assert.match(markdown, /## Engine status\n\n[^\n]+\n[^\n]+\n[^\n]+\n\| heldout \| 2 \| FX-3 \|/);
  assert.match(markdown, /### heldout — budget 2500\n\n[^\n]+\n[^\n]+\n\| A \| 0\/1 \(0%\) \|[^\n]*\n\| B \| 1\/1 \(100%\) \|/);
  // Separately and not gating: the same counts without FX-2.
  assert.match(markdown, /Not gating: the same counts without tasks unsupported on searxng \(FX-2\)\.\n\n[^\n]+\n[^\n]+\n[^\n]+\n\| heldout \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \|/);
  assert.match(markdown, /Unsupported on searxng, included in G4 above \(answer-bearing A\/B\/C at 2500\): FX-2 no\/yes\/yes/);
  assert.match(markdown, /## Core set: unsupported tasks[\s\S]*?\| heldout \| 1 \| FX-2 \|/);
  assert.match(markdown, /\| FX-2 \| software_docs \| ok \(unsupported\) \|/);
  // Navigational FX-4: the expected source is listed by every variant.
  assert.match(markdown, /## Core set: navigational tasks[\s\S]*?\| dev \| 2500 \| 1\/1 \(100%\) \| 1\/1 \(100%\) \| 1\/1 \(100%\)/);
  // Supplementary: its own sections, after the core ones, never pooled into the core tables.
  const supplementaryAt = markdown.indexOf('## Supplementary set');
  assert.ok(supplementaryAt > markdown.indexOf('## Gate G4'));
  assert.match(markdown, /- Core set: 4 task\(s\)/);
  assert.match(markdown, /- Supplementary set: 1 task\(s\)/);
  const supplementary = markdown.slice(supplementaryAt);
  assert.match(supplementary, /\| FX-1 \| software_docs \| ok \| 1\/2 \|/);
  assert.match(supplementary, /### Supplementary set: dev — budget 2500\n\n[^\n]+\n[^\n]+\n\| A \| 1 \| 0\.00 \|[^\n]*\n\| B \| 1 \| 0\.50 \|/);
  // Citation accuracy on recorded pages: every variant that presents page passages is verbatim. C and
  // C0 used to merge adjacent passages across a heading (FX-1, FX-2), which dropped the heading line
  // and was reported as "blocks_in_order"; passages separated by a heading now stay separate (more
  // passages: 6 instead of 5 at dev 2500, every one verbatim).
  const citation = markdown.slice(markdown.indexOf('## Core set: citation accuracy'), markdown.indexOf('## Core set: token budget check'));
  assert.match(citation, /\| dev \| 2500 \| n\/a \| 4\/4 \(100%\) \| 6\/6 \(100%\) \| 6\/6 \(100%\) \| 7\/7 \(100%\) \|/);
  // Heldout here holds only FX-2 (unsupported, so not pooled into this table) and FX-3 (engine
  // failure); FX-2's own citation results are checked per variant below.
  for (const split of ['dev']) {
    for (const budget of [800, 2500, 6000]) {
      const row = citation.match(new RegExp(`\\| ${split} \\| ${budget} \\| n/a \\|([^\\n]*)`));
      assert.ok(row, `${split} ${budget}`);
      const cells = row[1].split('|').map((cell) => cell.trim()).filter(Boolean);
      assert.equal(cells.length, 4, `${split} ${budget}: B, C, C0, E`);
      for (const cell of cells) assert.match(cell, /^(\d+)\/\1 \(100%\)$/, `${split} ${budget}: ${cell}`);
    }
  }
  assert.match(citation, /No citation violations\./);
  assert.doesNotMatch(markdown, /blocks_in_order/);
  assert.match(markdown, /## Core set: token budget check\n\nPacked results checked: 30; over budget \(estimated or re-measured\): 0\./);
  for (const score of scores) {
    for (const variants of score.variants?.values() ?? []) {
      for (const [variant, m] of variants) {
        assert.equal(m.budgetCheck?.ok, true);
        if (variant === 'A') assert.equal(m.citation, undefined);
        else if (variant === 'B' || variant === 'E') assert.equal(m.citation?.violations.length, 0, `${score.task.id} ${variant}`);
        else assert.ok(m.citation?.violations.every((v) => v.reason === 'blocks_in_order'), `${score.task.id} ${variant}`);
        if (variant !== 'A') {
          // Every variant's passages are verbatim spans of the page, C and C0 included.
          assert.deepEqual(m.citation?.violations, [], `${score.task.id} ${variant}`);
          assert.equal(m.citation?.verbatim, m.citation?.checked, `${score.task.id} ${variant}`);
        }
      }
    }
  }
  // FX-1 and FX-2 (the two tasks whose C/C0 passages used to span a heading) were checked.
  for (const id of ['FX-1', 'FX-2']) {
    const checked = scores
      .filter((s) => s.task.id === id && s.task.set !== 'supplementary')
      .flatMap((s) => [...(s.variants?.values() ?? [])])
      .flatMap((variants) => (['C', 'C0'] as Variant[]).map((v) => variants.get(v)?.citation?.checked ?? 0));
    assert.ok(checked.length > 0 && checked.every((n) => n > 0), `${id}: ${checked}`);
  }
});

test('eval:score options: --set parsing and report names', () => {
  assert.equal(parseSet(undefined), 'all');
  assert.equal(parseSet('supplementary'), 'supplementary');
  assert.throws(() => parseSet('both'), /--set/);
  assert.equal(reportName('2026-12-19', 'all', 'all'), '2026-12-19.md');
  assert.equal(reportName('2026-12-20-hybrid-s', 'supplementary', 'heldout'), '2026-12-20-hybrid-s-supplementary-heldout.md');
});
