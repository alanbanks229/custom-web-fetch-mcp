import test from 'node:test';
import assert from 'node:assert/strict';

import { OVERLAP_FACTOR_ENABLED } from '../src/search/candidates.js';
import { REDUNDANCY_WEIGHT, SOURCE_DECAY } from '../src/search/evidence.js';
import { HEADING_WEIGHT, PHRASE_BONUS, TITLE_WEIGHT } from '../src/search/lexical.js';
import { DEFAULT_TUNING, tuning, withTuning } from '../src/search/tuning.js';

test('tuning: production values are the documented defaults and cannot be changed in place', () => {
  assert.deepEqual(DEFAULT_TUNING, {
    hostFactors: [1.0, 0.6, 0.3],
    overlap: true,
    alternateWeight: 0.8,
    headingWeight: 2,
    titleWeight: 1,
    phraseBonus: 1.25,
    sourceDecay: 0.85,
    redundancyWeight: 0.5
  });
  assert.equal(tuning(), DEFAULT_TUNING);
  assert.deepEqual([HEADING_WEIGHT, TITLE_WEIGHT, PHRASE_BONUS, SOURCE_DECAY, REDUNDANCY_WEIGHT, OVERLAP_FACTOR_ENABLED], [2, 1, 1.25, 0.85, 0.5, true]);
  assert.throws(() => {
    (DEFAULT_TUNING as { redundancyWeight: number }).redundancyWeight = 0;
  });
});

test('tuning: withTuning (evaluation only) restores the defaults, even on failure, and is not re-entrant', async () => {
  const seen = await withTuning({ sourceDecay: 1 }, async () => tuning().sourceDecay);
  assert.equal(seen, 1);
  assert.equal(tuning(), DEFAULT_TUNING);
  await assert.rejects(withTuning({ phraseBonus: 1 }, async () => {
    throw new Error('boom');
  }));
  assert.equal(tuning(), DEFAULT_TUNING);
  await assert.rejects(withTuning({}, () => withTuning({}, async () => 1)), /not re-entrant/);
  assert.equal(tuning(), DEFAULT_TUNING);
});
