import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withSchema } from './schema.ts';

test('hit rate counts only reviewed, attributed, settled video predictions', async () => {
  await withSchema('hit_rates', async (db) => {
    await db.query(`insert into sources (id, kind, url, tier) values ('yt', 'rss', 'https://example.com/yt', 1)`);
    await db.query(`insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee')`);
    const sess = (await db.query(`insert into stream_sessions (source_id, video_id, status) values ('yt', 'v1', 'stopped') returning id`)).rows[0].id;
    await db.query(`insert into videos (video_id, source_id, title, status, session_id) values ('v1', 'yt', 'Talk', 'fetched', $1)`, [sess]);
    const vep = (await db.query(`insert into episodes (source_id, kind, url, title, stream_session_id) values ('yt', 'stream', 'u', 't', $1) returning id`, [sess])).rows[0].id;
    const aep = (await db.query(`insert into episodes (source_id, kind, url, title) values ('yt', 'article', 'u2', 't2') returning id`)).rows[0].id;
    const span = async (ep: string, t0: number | null) => (await db.query(
      `insert into spans (episode_id, ord, text, char_start, char_end, said_at, t0) values ($1, 0, 'x', 0, 1, now(), $2) returning id`, [ep, t0])).rows[0].id;
    const vspan = await span(vep, 125.7);
    const aspan = await span(aep, null);
    const call = async (ep: string) => (await db.query(
      `insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id) values ('arguments', 'v', 'm', '', 'window', $1) returning id`, [`${ep}:0`])).rows[0].id;
    const vcall = await call(vep);
    const acall = await call(aep);
    const keys: string[] = [];
    const add = async (key: string, o: { call?: string; src?: string | null; attribution?: string; verdict?: string | null; kind?: string | null; passed?: boolean; span?: string }) => {
      const kind = o.kind === undefined ? 'prediction' : o.kind;
      const id = (await db.query(
        `insert into claims (statement, certainty, prediction, first_said_at, call_id, kind, draft_key)
         values ($1, 'likely', $2, now(), $3, $4, $1) returning id`,
        [key, kind === 'prediction' ? JSON.stringify({ type: 'event', resolves_if: 'it happens', threshold: null, target_time: null }) : null, o.call ?? vcall, kind])).rows[0].id;
      await db.query(
        `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values ('claim', $1, 'evidenced_by', 'span', $2, $3)`,
        [id, o.span ?? vspan, JSON.stringify({ quote: `q ${key}`, attribution: o.attribution ?? 'primary', speaker_id: 'p:ann', speaker_source: o.src === undefined ? 'title' : o.src })]);
      await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('entity', 'p:ann', 'voices', 'claim', $1)`, [id]);
      if (o.verdict) await db.query(`insert into claim_verdicts (claim_id, verdict, method, reason) values ($1, $2, 'human', 'r')`, [id, o.verdict]);
      keys.push(key);
      return { id, passed: o.passed ?? true, key, call: o.call ?? vcall };
    };
    const made = [
      await add('t1', { verdict: 'true' }), await add('t2', { verdict: 'true' }), await add('t3', { verdict: 'true' }),
      await add('f1', { verdict: 'false' }), await add('f2', { verdict: 'false' }),
      await add('bad', { verdict: 'true', passed: false }),
      await add('anon', { verdict: 'true', src: null }),
      await add('rep', { verdict: 'true', attribution: 'reported' }),
      await add('art', { verdict: 'true', call: acall, span: aspan, kind: null }),
    ];
    for (const c of [vcall, acall]) {
      const reviews = made.filter((m) => m.call === c).map((m) => ({ key: m.key, grounded: true, faithful: m.passed, entities: true, target: true, no_outlet: true, note: '' }));
      await db.query(`insert into llm_calls (step, prompt_version, model, input, output, subject_kind, subject_id) values ('review', 'v1', 'm', '', $1, 'call', $2)`, [JSON.stringify({ reviews }), String(c)]);
    }
    const preds = (await db.query(`select claim_id, statement, speaker_id, speaker_name, t0, counts, verdict from video_predictions`)).rows;
    assert.equal(preds.length, 8);
    assert.equal(preds.filter((p) => p.counts).length, 5);
    assert.equal(preds[0].t0, 125);
    assert.deepEqual(preds.filter((p) => p.statement === 'rep').map((p) => [p.speaker_id, p.counts]), [[null, false]]);
    assert.equal(preds.find((p) => p.verdict === 'true' && p.speaker_id === null) !== undefined, true);
    await db.query(`insert into entities (id, type, name) values ('cg:solana', 'asset', 'Solana')`);
    await db.query(`update claims set prediction = $1, target_time = '2027-01-01' where draft_key = 't1'`, [JSON.stringify({ type: 'price', asset: 'cg:solana', threshold: { direction: 'up', value: 500, unit: 'usd' }, target_time: '2027-01-01' })]);
    assert.equal((await db.query(`select resolves_if from video_predictions where statement = 't1'`)).rows[0].resolves_if, 'Solana above 500 usd by 2027-01-01');
    const { rows } = await db.query(`select speaker_id, settled, hits, unresolved, open from speaker_hit_rates`);
    assert.deepEqual(rows, [{ speaker_id: 'p:ann', settled: 5, hits: 3, unresolved: 0, open: 0 }]);
  });
});
