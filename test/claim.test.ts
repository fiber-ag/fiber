import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPrediction, type EntityId, type EntityType, type Prediction } from '../src/claim.ts';

const id = (s: string) => s as EntityId;
const types = new Map<EntityId, EntityType>([[id('o:spacex'), 'org'], [id('cg:bitcoin'), 'asset']]);
const saidAt = '2026-12-10T15:00:00Z';

const spacex: Prediction = {
  type: 'event',
  resolves_if: 'SpaceX reported earnings for the period ending by 2027-04-01 are at least 2x the prior period',
  threshold: { direction: 'up', value: 2, unit: 'x' },
  target_time: '2027-04-01',
};

test('checkPrediction accepts the sketch example and rejects each broken field', () => {
  assert.equal(checkPrediction(spacex, saidAt, types), null);
  assert.equal(checkPrediction(null, saidAt, types), null);
  assert.equal(
    checkPrediction({ type: 'price', asset: id('o:spacex'), threshold: { direction: 'up', value: 2, unit: 'x' }, target_time: null }, saidAt, types),
    'price prediction on non-asset o:spacex',
  );
  assert.equal(checkPrediction({ ...spacex, target_time: '2026-01-01' }, saidAt, types), 'target_time not after said_at');
});
