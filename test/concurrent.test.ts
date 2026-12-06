import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eachConcurrent } from '../src/pipeline/concurrent.ts';

test('eachConcurrent runs up to n at once, never two items sharing a key, and every item once', async () => {
  const pairs = [['a', 'b'], ['b', 'c'], ['d', 'e'], ['f', 'g'], ['c', 'h'], ['i', 'j']];
  const busy = new Set<string>();
  const done: string[] = [];
  let inFlight = 0, peak = 0;
  await eachConcurrent(pairs, 3, async (p) => {
    for (const k of p) assert.ok(!busy.has(k), `${k} already in flight`);
    p.forEach((k) => busy.add(k));
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 10));
    inFlight--;
    p.forEach((k) => busy.delete(k));
    done.push(p.join(''));
  }, (p) => p);
  assert.deepEqual(done.sort(), ['ab', 'bc', 'ch', 'de', 'fg', 'ij']);
  assert.equal(peak, 3);
});
