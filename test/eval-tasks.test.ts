import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { SUPPLEMENTARY_TASKS_FILE, loadTasks, mergeTaskSets, parseTasks, type EvalTask } from '../eval/common.js';

const base = {
  id: 'T-1',
  category: 'c',
  query: 'a query',
  args: {},
  expectSources: [],
  answerPatterns: [],
  timeSensitive: false,
  split: 'dev',
  labelStatus: 'frozen'
};
const line = (extra: Record<string, unknown> = {}) => JSON.stringify({ ...base, ...extra });
const facet = (id: string, patterns: string[] = ['x\\d']) => ({ id, description: `facet ${id}`, patterns });

test('parseTasks: set defaults to core; a set mismatch is an error', () => {
  const [task] = parseTasks(line());
  assert.equal(task.set, 'core');
  assert.equal(parseTasks(line({ set: 'supplementary', facets: [facet('a')], sourceMix: { types: ['blog'], primaryDomains: [] } }))[0].set, 'supplementary');
  assert.throws(() => parseTasks(line(), { set: 'supplementary' }), /belongs to set core, expected supplementary/);
  assert.throws(() => parseTasks(line({ set: 'extra' })), /set must be core or supplementary/);
});

test('parseTasks: labelStatus, validOn and windowDays are checked', () => {
  assert.throws(() => parseTasks(line({ labelStatus: 'done' })), /labelStatus/);
  assert.throws(() => parseTasks(line({ validOn: '19/12/2026' })), /validOn/);
  assert.throws(() => parseTasks(line({ windowDays: 0 })), /windowDays/);
  assert.throws(() => parseTasks(line({ windowDays: 1.5 })), /windowDays/);
  assert.equal(parseTasks(line({ validOn: '2026-12-19', windowDays: 30 }))[0].windowDays, 30);
});

test('parseTasks: navigational tasks carry no answer patterns', () => {
  assert.equal(parseTasks(line({ navigational: true }))[0].navigational, true);
  assert.throws(() => parseTasks(line({ navigational: true, answerPatterns: ['x'] })), /navigational/);
  assert.throws(() => parseTasks(line({ navigational: 'yes' })), /navigational must be a boolean/);
});

test('parseTasks: unsupportedOn lists known arms only', () => {
  assert.deepEqual(parseTasks(line({ unsupportedOn: ['searxng'] }))[0].unsupportedOn, ['searxng']);
  assert.throws(() => parseTasks(line({ unsupportedOn: ['brave'] })), /unsupportedOn/);
  assert.throws(() => parseTasks(line({ unsupportedOn: 'searxng' })), /unsupportedOn/);
});

test('parseTasks: facets need 1-6 entries, unique ids, descriptions and compiling patterns', () => {
  assert.equal(parseTasks(line({ facets: [facet('a'), facet('b')] }))[0].facets?.length, 2);
  assert.throws(() => parseTasks(line({ facets: [] })), /1-6/);
  assert.throws(() => parseTasks(line({ facets: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => facet(id)) })), /1-6/);
  assert.throws(() => parseTasks(line({ facets: [facet('a'), facet('a')] })), /duplicate facets id a/);
  assert.throws(() => parseTasks(line({ facets: [{ id: 'a', description: ' ', patterns: ['x'] }] })), /description/);
  assert.throws(() => parseTasks(line({ facets: [facet('a', [])] })), /at least one pattern/);
  assert.throws(() => parseTasks(line({ facets: [facet('a', ['(unclosed'])] })), /invalid pattern/);
  assert.throws(() => parseTasks(line({ facets: 'a' })), /facets must be an array/);
});

test('parseTasks: sides must be exactly two', () => {
  assert.equal(parseTasks(line({ sides: [facet('pro'), facet('con')] }))[0].sides?.length, 2);
  assert.throws(() => parseTasks(line({ sides: [facet('pro')] })), /exactly 2/);
  assert.throws(() => parseTasks(line({ sides: [facet('a'), facet('b'), facet('c')] })), /exactly 2/);
  assert.throws(() => parseTasks(line({ sides: [facet('a'), facet('b', ['['])] })), /invalid pattern/);
});

test('parseTasks: sourceMix types are from the fixed list; supplementary tasks need facets and sourceMix', () => {
  const mix = { types: ['official', 'community'], primaryDomains: ['example.org'] };
  assert.deepEqual(parseTasks(line({ sourceMix: mix }))[0].sourceMix, mix);
  assert.throws(() => parseTasks(line({ sourceMix: { types: ['forum'], primaryDomains: [] } })), /sourceMix types/);
  assert.throws(() => parseTasks(line({ sourceMix: { types: [], primaryDomains: [] } })), /sourceMix types/);
  assert.throws(() => parseTasks(line({ sourceMix: { types: ['blog'] } })), /primaryDomains/);
  assert.throws(() => parseTasks(line({ set: 'supplementary', facets: [facet('a')] })), /needs facets and sourceMix/);
  assert.throws(() => parseTasks(line({ set: 'supplementary', sourceMix: mix })), /needs facets and sourceMix/);
});

test('parseTasks: error messages name the source file', () => {
  assert.throws(() => parseTasks('{', { source: 'tasks-supplementary.jsonl' }), /^Error: tasks-supplementary\.jsonl line 1: not valid JSON/);
  assert.throws(() => parseTasks('{'), /^Error: tasks\.jsonl line 1: not valid JSON/);
});

test('mergeTaskSets: an id in both lists is an error', () => {
  const a = parseTasks(line({ id: 'A-1' }));
  const b = parseTasks(line({ id: 'B-1' }));
  assert.deepEqual(
    mergeTaskSets(a, b).map((task) => task.id),
    ['A-1', 'B-1']
  );
  assert.throws(() => mergeTaskSets(a, parseTasks(line({ id: 'A-1' }))), /A-1 appears in more than one task file/);
});

test('core task file: frozen, owner-approved label changes present', () => {
  const tasks = loadTasks({ set: 'core' });
  assert.deepEqual(
    tasks.map((task) => task.id),
    loadTasks().map((task) => task.id)
  );
  assert.equal(tasks.length, 48);
  assert.ok(tasks.every((task) => task.set === 'core' && task.labelStatus === 'frozen'));
  const byId = new Map<string, EvalTask>(tasks.map((task) => [task.id, task]));
  const get = (id: string) => byId.get(id) as EvalTask;

  assert.equal(get('GH-3').navigational, true);
  assert.deepEqual(get('GH-3').answerPatterns, []);

  for (const id of ['RN-1', 'RN-2', 'RN-3']) assert.deepEqual(get(id).unsupportedOn, ['searxng'], id);
  assert.equal(tasks.filter((task) => task.unsupportedOn).length, 3);

  const rn1 = get('RN-1');
  assert.equal(rn1.validOn, '2026-12-19');
  assert.equal(rn1.answerAtSnapshot, false);
  assert.equal(rn1.category, 'recent_news');
  const matchesAll = (text: string) => rn1.answerPatterns.every((pattern) => new RegExp(pattern, 'i').test(text));
  assert.ok(matchesAll('Starship Flight 15: S42 was caught by the launch tower about 22 hours after liftoff.'));
  assert.ok(!matchesAll(rn1.query));

  const rn3 = get('RN-3');
  assert.deepEqual(rn3.answerPatterns, []);
  assert.equal(rn3.windowDays, 7);
  assert.ok((rn3.facets?.length ?? 0) >= 2);
  assert.ok((rn3.sourceMix?.primaryDomains.length ?? 0) > 0);

  const sr3 = get('SR-3');
  for (const host of ['10.1145/1571941.1572114', 'cormack.uwaterloo.ca', 'plg.uwaterloo.ca/~gvcormac']) assert.ok(sr3.expectSources.includes(host), host);
  assert.equal(sr3.answerPatterns.length, 2);

  assert.ok(get('NF-2').expectSources.includes('github.com/valkey-io/valkey'));
  assert.ok(get('NF-2').answerPatterns.some((pattern) => new RegExp(pattern, 'i').test('# Accept connections on the specified port, default is 6379 (IANA #815344).')));
});

test('supplementary task file: 24 frozen tasks, 6 categories x 4, X-*-1 dev, ids unique across both sets', () => {
  const supplementary = loadTasks({ set: 'supplementary' });
  assert.equal(supplementary.length, 24);
  assert.ok(supplementary.every((task) => task.set === 'supplementary' && task.labelStatus === 'frozen'));
  const prefixes = ['X-EX', 'X-CO', 'X-AD', 'X-CP', 'X-CU', 'X-CM'];
  for (const prefix of prefixes) {
    const group = supplementary.filter((task) => task.id.startsWith(`${prefix}-`));
    assert.deepEqual(
      group.map((task) => task.id),
      [1, 2, 3, 4].map((n) => `${prefix}-${n}`),
      prefix
    );
    assert.equal(new Set(group.map((task) => task.category)).size, 1, prefix);
    assert.deepEqual(
      group.map((task) => task.split),
      ['dev', 'heldout', 'heldout', 'heldout'],
      prefix
    );
  }

  const all = loadTasks({ set: 'all' });
  assert.equal(all.length, 72);
  assert.equal(new Set(all.map((task) => task.id)).size, 72);
  assert.throws(() => parseTasks(readFileSync(SUPPLEMENTARY_TASKS_FILE, 'utf8'), { set: 'core' }), /expected core/);
});

test('supplementary tasks: rubric fields complete; no facet or side pattern matches the task query', () => {
  for (const task of loadTasks({ set: 'supplementary' })) {
    const facets = task.facets ?? [];
    assert.ok(facets.length >= 2 && facets.length <= 4, task.id);
    assert.ok(task.sourceMix && task.sourceMix.types.length > 0, task.id);
    assert.deepEqual(task.answerPatterns, [], task.id);
    if (task.sides) assert.equal(task.sides.length, 2, task.id);
    if (task.timeSensitive) assert.ok(task.windowDays, task.id);
    for (const facet of [...facets, ...(task.sides ?? [])]) {
      for (const pattern of facet.patterns) assert.doesNotMatch(task.query, new RegExp(pattern, 'i'), `${task.id}/${facet.id}`);
    }
  }
});

test('supplementary tasks: consensus and disagreement tasks have sides; company tasks keep official sources separable', () => {
  const byId = new Map<string, EvalTask>(loadTasks({ set: 'supplementary' }).map((task) => [task.id, task]));
  for (const id of ['X-CO-1', 'X-CO-2', 'X-CO-3', 'X-CO-4', 'X-AD-4', 'X-CP-2']) assert.equal(byId.get(id)?.sides?.length, 2, id);
  for (const id of ['X-CM-1', 'X-CM-2', 'X-CM-3', 'X-CM-4']) {
    const mix = byId.get(id)?.sourceMix;
    assert.ok(mix?.types.includes('company'), id);
    assert.ok((mix?.primaryDomains.length ?? 0) > 0, id);
  }
  assert.deepEqual(byId.get('X-CM-2')?.sourceMix?.primaryDomains, ['anthropic.com']);
});

test('supplementary current-information tasks: recorded values match their primary-source wording', () => {
  const byId = new Map<string, EvalTask>(loadTasks({ set: 'supplementary' }).map((task) => [task.id, task]));
  const covers = (id: string, facetId: string, text: string) => {
    const facet = byId.get(id)?.facets?.find((candidate) => candidate.id === facetId);
    assert.ok(facet, `${id}/${facetId}`);
    return facet.patterns.some((pattern) => new RegExp(pattern, 'i').test(text));
  };

  for (const id of ['X-CU-1', 'X-CU-2', 'X-CU-3']) assert.equal(byId.get(id)?.validOn, '2026-12-19', id);
  assert.equal(byId.get('X-CU-4')?.validOn, undefined);

  assert.ok(covers('X-CU-1', 'version', 'Kubernetes v1.38: The Lotus of the Heart'));
  assert.ok(!covers('X-CU-1', 'version', 'Kubernetes v1.37 is the previous release'));
  assert.ok(covers('X-CU-1', 'release-date', 'Released December 16, 2026'));
  assert.ok(covers('X-CU-1', 'notable-changes', 'Pod-level resources graduate to stable'));

  assert.ok(covers('X-CU-2', 'headline', 'Over the last 12 months, the all items index increased 3.7 percent before seasonal adjustment.'));
  assert.ok(!covers('X-CU-2', 'headline', 'Over the last 12 months, the all items index increased 2.7 percent before seasonal adjustment.'));
  assert.ok(covers('X-CU-2', 'month', 'CONSUMER PRICE INDEX - NOVEMBER 2026'));
  assert.ok(covers('X-CU-2', 'monthly', 'The CPI-U decreased 0.1 percent on a seasonally adjusted basis in November'));

  assert.ok(covers('X-CU-3', 'name', 'The Fusaka upgrade activated on mainnet'));
  assert.ok(covers('X-CU-3', 'activation-date', 'Fusaka went live on December 3, 2025'));
  assert.ok(covers('X-CU-3', 'changes', 'PeerDAS (EIP-7594) lets nodes sample blob data'));

  assert.ok(covers('X-CU-4', 'dated', 'OpenAI released a new model on December 11, 2026.'));
  assert.ok(!covers('X-CU-4', 'dated', 'Published December 18, 2026. Share on social media'));
});
