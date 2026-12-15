import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settlePrice } from '../src/verdicts/price.ts';

const d = (iso: string) => Date.parse(iso);
const pts = [['2024-01-01', 100], ['2024-06-01', 180], ['2024-12-31', 150]].map(([at, price]) => ({ at: d(at as string), price: price as number }));

test('price up by usd touches the bar before target', () =>
  assert.equal(settlePrice(pts, d('2024-01-01'), d('2024-12-31'), { direction: 'up', value: 170, unit: 'usd' }).verdict, 'true'));
test('price up by pct misses', () =>
  assert.equal(settlePrice(pts, d('2024-01-01'), d('2024-12-31'), { direction: 'up', value: 100, unit: 'pct' }).verdict, 'false'));
test('price down by x', () =>
  assert.equal(settlePrice(pts, d('2024-01-01'), d('2024-12-31'), { direction: 'down', value: 2, unit: 'x' }).verdict, 'false'));
test('null threshold value is unresolved', () =>
  assert.equal(settlePrice(pts, d('2024-01-01'), d('2024-12-31'), { direction: 'up', value: null, unit: 'usd' }).verdict, 'unresolved'));
test('no data near target is unresolved', () =>
  assert.equal(settlePrice(pts.slice(0, 2), d('2024-01-01'), d('2024-12-31'), { direction: 'up', value: 500, unit: 'usd' }).verdict, 'unresolved'));
test('no price at said_at is unresolved', () => {
  const r = settlePrice(pts.slice(1), d('2024-01-01'), d('2024-12-31'), { direction: 'up', value: 170, unit: 'usd' });
  assert.deepEqual([r.verdict, r.reason], ['unresolved', 'no price at said_at']);
});
test('a null unit is usd, and a point after target does not count', () => {
  assert.equal(settlePrice(pts, d('2024-01-01'), d('2024-12-31'), { direction: 'down', value: 90, unit: null }).verdict, 'false');
  assert.equal(settlePrice([...pts, { at: d('2025-01-01'), price: 50 }], d('2024-01-01'), d('2024-12-31'), { direction: 'down', value: 90, unit: 'usd' }).verdict, 'false');
});
test('an open call with no target date is true once the bar is touched, and unresolved until then', () => {
  assert.equal(settlePrice(pts, d('2024-01-01'), null, { direction: 'up', value: 170, unit: 'usd' }).verdict, 'true');
  const r = settlePrice(pts, d('2024-01-01'), null, { direction: 'up', value: 500, unit: 'usd' });
  assert.deepEqual([r.verdict, r.reason], ['unresolved', 'bar not reached yet']);
});
test('a non-positive threshold is unresolved', () => {
  for (const t of [{ direction: 'up', value: -2, unit: 'x' }, { direction: 'down', value: 0, unit: 'x' }, { direction: 'up', value: 0, unit: 'usd' }] as const) {
    const r = settlePrice(pts, d('2024-01-01'), d('2024-12-31'), t);
    assert.deepEqual([r.verdict, r.reason], ['unresolved', 'non-positive threshold']);
  }
});
test('a point on the target day counts when the window ends at the end of that day', () => {
  const endOfTarget = d('2024-12-31') + 86_400_000 - 1;
  const onTargetDay = [...pts, { at: d('2024-12-31T18:00:00Z'), price: 300 }];
  assert.equal(settlePrice(onTargetDay, d('2024-01-01'), endOfTarget, { direction: 'up', value: 250, unit: 'usd' }).verdict, 'true');
});
