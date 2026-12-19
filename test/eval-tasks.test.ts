import assert from 'node:assert/strict';
import test from 'node:test';

import { loadTasks, mergeTaskSets, parseTasks, type EvalTask } from '../eval/common.js';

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
