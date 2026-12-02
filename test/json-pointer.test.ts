import test from 'node:test';
import assert from 'node:assert/strict';

import { WebFetchError } from '../src/services/errors.js';
import { selectJsonPointer } from '../src/services/json-pointer.js';

const document = JSON.stringify({
  models: { anthropic: [{ id: 'opus' }, { id: 'sonnet' }] },
  'a/b': 'slash',
  'c~d': 'tilde',
  '~01': 'tricky'
});

test('selectJsonPointer resolves nested objects and arrays', () => {
  assert.deepEqual(JSON.parse(selectJsonPointer(document, '/models/anthropic/1')), { id: 'sonnet' });
});

test('selectJsonPointer resolves the whole document for an empty pointer', () => {
  assert.deepEqual(JSON.parse(selectJsonPointer(document, '')), JSON.parse(document));
});

test('selectJsonPointer unescapes ~1 before ~0', () => {
  assert.equal(JSON.parse(selectJsonPointer(document, '/a~1b')), 'slash');
  assert.equal(JSON.parse(selectJsonPointer(document, '/c~0d')), 'tilde');
  // "~01" must decode to "~1", not to "/".
  assert.equal(JSON.parse(selectJsonPointer(document, '/~001')), 'tricky');
});

test('selectJsonPointer reports a miss rather than returning undefined', () => {
  assert.throws(
    () => selectJsonPointer(document, '/models/openai'),
    (error) => error instanceof WebFetchError && error.type === 'POINTER_NOT_FOUND'
  );
});

test('selectJsonPointer rejects a non-numeric array index', () => {
  assert.throws(
    () => selectJsonPointer(document, '/models/anthropic/first'),
    (error) => error instanceof WebFetchError && error.type === 'POINTER_NOT_FOUND'
  );
});

test('selectJsonPointer rejects a pointer that does not start with a slash', () => {
  assert.throws(
    () => selectJsonPointer(document, 'models'),
    (error) => error instanceof WebFetchError && error.type === 'PARSE_ERROR'
  );
});

test('selectJsonPointer reports unparseable JSON distinctly from a miss', () => {
  assert.throws(
    () => selectJsonPointer('not json{', '/a'),
    (error) => error instanceof WebFetchError && error.type === 'PARSE_ERROR'
  );
});
