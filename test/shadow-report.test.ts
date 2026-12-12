import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agreement, DECISIONS, pairOf } from '../src/shadow-report.ts';

test('resolve agreement is on merge or not: same vs re_report agrees, same vs different does not', () => {
  const r = agreement('resolve', [
    { main: { verdict: 'same' }, shadow: { verdict: 're_report' } },
    { main: { verdict: 'same' }, shadow: { verdict: 'different' } },
    { main: { verdict: 'different' }, shadow: null },
  ]);
  assert.deepEqual(r, { n: 2, agree: 1, rate: 0.5, disagreements: [1] });
});

test('clean agreement ignores edit order', () => {
  const e = (...xs: string[]) => ({ edits: xs.map((edit) => ({ edit })) });
  assert.equal(agreement('clean', [{ main: e('retract_edge', 'add_alias'), shadow: e('add_alias', 'retract_edge') }]).rate, 1);
});

test('review agreement compares which claims fail, not the notes', () => {
  const rv = (...xs: [string, boolean][]) => ({ reviews: xs.map(([key, grounded]) => ({ key, grounded, faithful: true, note: key })) });
  assert.equal(DECISIONS.review(rv(['a', true], ['b', false])), 'b');
  const r = agreement('review', [
    { main: rv(['a', true], ['b', false]), shadow: rv(['b', false], ['a', true]) },
    { main: rv(['a', true]), shadow: rv(['a', false]) },
  ]);
  assert.deepEqual(r, { n: 2, agree: 1, rate: 0.5, disagreements: [1] });
});

test('a step with no decision field has no agreement rate', () => {
  assert.equal(DECISIONS['story-brief'], undefined);
  assert.throws(() => agreement('story-brief', []), /no decision field for story-brief/);
});

test('a shadow answer that failed parsing counts as a shadow error, not a disagreement', () => {
  const rows = [
    { main: { verdict: 'same' }, shadow: { nope: 1 }, shadow_error: 'bad answer: no verdict' },
    { main: { reviews: [] }, shadow: { reviews: 'oops' }, shadow_error: 'bad answer: no reviews' },
  ];
  assert.deepEqual(rows.map(pairOf), [{ main: { verdict: 'same' }, shadow: null }, { main: { reviews: [] }, shadow: null }]);
  assert.equal(agreement('review', [rows[1]].map(pairOf)).n, 0);
});

test('no pairs means no rate, not 0%', () => {
  assert.equal(agreement('resolve', []).rate, null);
});
