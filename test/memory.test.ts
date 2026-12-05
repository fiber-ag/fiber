import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addLesson, listLessons, parseScope, setLessonStatus } from '../src/pipeline/memory.ts';
import { withSchema } from './schema.ts';

test('parseScope reads the four kinds and rejects the rest', () => {
  assert.deepEqual(parseScope('global'), { kind: 'global', id: null });
  assert.deepEqual(parseScope('entity:cg:bitcoin'), { kind: 'entity', id: 'cg:bitcoin' });
  assert.deepEqual(parseScope('episode:20'), { kind: 'episode', id: '20' });
  assert.throws(() => parseScope('entity'), /scope must be/);
  assert.throws(() => parseScope('entity:'), /scope must be/);
  assert.throws(() => parseScope('topic:x'), /scope must be/);
});

test('a lesson moves from active to retired or promoted once, with a reason', () => withSchema('memory_status', async (db) => {
  const a = await addLesson(db, { agent: 'arguments', scope: parseScope('global'), body: 'Dormant coins moving are flows.' });
  const b = await addLesson(db, { agent: 'arguments', scope: parseScope('source:theblock'), body: 'x' });
  assert.equal(await setLessonStatus(db, a, 'promoted', 'arguments v5'), true);
  assert.equal(await setLessonStatus(db, a, 'retired', 'late'), false, 'only active lessons change');
  assert.equal(await setLessonStatus(db, '999999', 'retired', 'gone'), false);
  await assert.rejects(setLessonStatus(db, b, 'retired', ''), /reason/);
  assert.deepEqual((await listLessons(db, { status: 'promoted' })).map((l) => [l.id, l.reason, l.origin]), [[a, 'arguments v5', 'human']]);
  assert.deepEqual((await listLessons(db, { agent: 'arguments' })).map((l) => l.id), [b, a], 'newest first');
  await assert.rejects(db.query(`insert into memories (agent_id, scope_kind, scope_id, body, origin) values ('arguments', 'global', 'x', 'b', 'human')`));
}));
