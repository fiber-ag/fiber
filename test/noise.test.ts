import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClaudeMeta, RunClaude } from '../src/llm.ts';
import { checkNoise, noiseOnce } from '../src/pipeline/noise.ts';
import { withSchema } from './schema.ts';

const meta = (error: string | null = null): ClaudeMeta => ({ model: 'test', duration_ms: 1, usage: null, cost_usd: 0.001, error });

test('checkNoise keeps good labels and drops broken parts', () => {
  const input = { episodeId: '1', spans: [0, 1, 2, 3].map((o) => ({ id: String(10 + o), ord: o, voice_label: 'S1', text: 't' })) };
  const r = checkNoise({ labels: [{ ord: 0, noise: 'conversation' }, { ord: 1, noise: 'promo' }, { ord: 1, noise: 'other' }, { ord: 9, noise: 'promo' }] }, input);
  assert.deepEqual([...r.labels], [['10', 'conversation']]);
  assert.deepEqual(r.dropped, ['span 9 not in batch', 'span 1 labelled twice', 'span 2: no label', 'span 3: no label']);
});

test('noiseOnce labels spans, stores drops and call id, and caps a span that never gets a label at 3 calls', () => withSchema('noise_test', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 't', 'x');
    insert into episodes (id, source_id, kind, url, title) values (2, 'bb', 'article', 'u', 't');
    insert into spans (episode_id, ord, text, char_start, char_end, said_at, voice_label) values
      (1, 0, 'Rates will fall next year', 0, 1, now(), 'S1'), (1, 1, 'Subscribers can watch on the hub', 0, 1, now(), 'S2'),
      (2, 0, 'article span', 0, 1, now(), null);
  `);
  const seen: string[] = [];
  const run: RunClaude = async (req) => {
    seen.push(req.user);
    return { output: { labels: [{ ord: 0, noise: 'conversation' }] }, meta: meta() };
  };
  const s1 = await noiseOnce(db, { run });
  assert.deepEqual([s1.calls, s1.labelled, s1.dropped, s1.errors], [2, 1, 3, 0], 'a second round runs after progress, and stops when it labels nothing');
  assert.match(seen[0], /\[0\] \(S1\) Rates will fall next year\n\[1\] \(S2\) Subscribers/);
  assert.doesNotMatch(seen[0], /article span/, 'article spans are not stream noise work');
  assert.deepEqual((await db.query(`select ord, noise, noise_call_id is not null as traced from spans where episode_id = 1 order by ord`)).rows,
    [{ ord: 0, noise: 'conversation', traced: true }, { ord: 1, noise: null, traced: false }]);
  assert.deepEqual((await db.query(`select step, subject_kind, dropped from llm_calls order by id`)).rows.map((r) => r.dropped),
    [['span 1: no label'], ['span 0 not in batch', 'span 1: no label']]);

  const failing: RunClaude = async () => ({ output: null, meta: meta('rate limited') });
  assert.equal((await noiseOnce(db, { run: failing })).errors, 1, 'a failed call counts toward the cap');
  assert.equal((await noiseOnce(db, { run })).calls, 1);
  assert.equal((await noiseOnce(db, { run })).calls, 0, 'span 1 gave up after 3 calls');
}));
