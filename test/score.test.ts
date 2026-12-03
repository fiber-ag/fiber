import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pct, score, type Labelled } from '../src/score.ts';

const row = (major: boolean, show: boolean, label_major: boolean, duplicate = false): Labelled => ({ major, show, label_major, duplicate });

test('score ratios over a fixed label set', () => {
  const s = score([
    row(true, true, true),
    row(true, true, false),
    row(true, false, false),
    row(false, true, true),
    row(false, true, false),
    row(false, false, false, true),
    row(false, true, false),
    row(false, false, false),
  ]);
  assert.deepEqual(
    { precision: pct(s.precision), majorPrecision: pct(s.majorPrecision), majorRecall: pct(s.majorRecall), duplicateRate: pct(s.duplicateRate) },
    { precision: '62.5% (5/8)', majorPrecision: '33.3% (1/3)', majorRecall: '50.0% (1/2)', duplicateRate: '12.5% (1/8)' },
  );
});

test('a ratio with nothing to divide by prints a dash', () => {
  assert.equal(pct(score([]).majorRecall), '- (0/0)');
});
