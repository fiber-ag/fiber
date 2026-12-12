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

// One video claim S with its own evidence and a passed review; `edges` adds S's evidence and voices edges.
async function oneVideoClaim(db: import('../src/db/pool.ts').Db, schemaEdges: (claimId: string, span1: string, span2: string) => Promise<void>) {
  await db.query(`insert into sources (id, kind, url, tier) values ('yt', 'rss', 'https://example.com/yt', 1)`);
  await db.query(`insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee'), ('p:greg', 'person', 'Greg Osuri')`);
  const sess = (await db.query(`insert into stream_sessions (source_id, video_id, status) values ('yt', 'v1', 'stopped') returning id`)).rows[0].id;
  await db.query(`insert into videos (video_id, source_id, title, status, session_id) values ('v1', 'yt', 'Talk', 'fetched', $1)`, [sess]);
  const ep = (await db.query(`insert into episodes (source_id, kind, url, title, stream_session_id) values ('yt', 'stream', 'u', 't', $1) returning id`, [sess])).rows[0].id;
  const span = async (t0: number) => String((await db.query(
    `insert into spans (episode_id, ord, text, char_start, char_end, said_at, t0) values ($1, $2::int, 'x', 0, 1, now(), $3) returning id`, [ep, t0, t0])).rows[0].id);
  const s1 = await span(10);
  const s2 = await span(20);
  const call = (await db.query(
    `insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id) values ('arguments', 'video-v1', 'm', '', 'window', $1) returning id`, [`${ep}:0`])).rows[0].id;
  const id = String((await db.query(
    `insert into claims (statement, certainty, prediction, first_said_at, call_id, kind, draft_key)
     values ('S', 'likely', $1, now(), $2, 'prediction', 'S') returning id`,
    [JSON.stringify({ type: 'event', resolves_if: 'it happens', threshold: null, target_time: null }), call])).rows[0].id);
  await db.query(`insert into llm_calls (step, prompt_version, model, input, output, subject_kind, subject_id) values ('review', 'v3', 'm', '', $1, 'call', $2)`,
    [JSON.stringify({ reviews: [{ key: 'S', grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true, speaker: true, kind: true, note: '' }] }), String(call)]);
  await schemaEdges(id, s1, s2);
  return id;
}

const ev = (db: import('../src/db/pool.ts').Db, claim: string, span: string, meta: object) =>
  db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values ('claim', $1, 'evidenced_by', 'span', $2, $3)`, [claim, span, JSON.stringify(meta)]);
const voices = (db: import('../src/db/pool.ts').Db, who: string, claim: string, meta: object = {}) =>
  db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values ('entity', $1, 'voices', 'claim', $2, $3)`, [who, claim, JSON.stringify(meta)]);

test('a speaker merged in from another claim does not name or count an unknown-speaker claim', async () => {
  await withSchema('hit_rates_merged', async (db) => {
    const id = await oneVideoClaim(db, async (c, s1, s2) => {
      await ev(db, c, s1, { quote: 'panel words', attribution: 'primary', speaker_id: null, speaker_source: null });
      // What resolve.mergePair copies from claim L (spoken by Greg) onto the survivor S.
      await ev(db, c, s2, { merged_from: '999', quote: 'greg words', attribution: 'primary', speaker_id: 'p:greg', speaker_source: 'title' });
      await voices(db, 'p:greg', c, { merged_from: '999' });
    });
    const row = (await db.query(`select speaker_id, counts, quote from video_predictions where claim_id = $1`, [id])).rows[0];
    assert.deepEqual(row, { speaker_id: null, counts: false, quote: 'panel words' });
    assert.equal((await db.query(`select count(*)::int as n from speaker_hit_rates`)).rows[0].n, 0);
  });
});

test('the quote and t0 come from the same evidence edge as the speaker', async () => {
  await withSchema('hit_rates_same_edge', async (db) => {
    const id = await oneVideoClaim(db, async (c, s1, s2) => {
      // The host restates the claim first; the speaker's own words come second.
      await ev(db, c, s1, { quote: 'host words', attribution: 'reported', speaker_id: null, speaker_source: null });
      await ev(db, c, s2, { quote: 'ann words', attribution: 'primary', speaker_id: 'p:ann', speaker_source: 'title' });
      await voices(db, 'p:ann', c);
    });
    const row = (await db.query(`select speaker_id, counts, quote, t0 from video_predictions where claim_id = $1`, [id])).rows[0];
    assert.deepEqual(row, { speaker_id: 'p:ann', counts: true, quote: 'ann words', t0: 20 });
  });
});

async function nonVideoClaim(
  db: import('../src/db/pool.ts').Db,
  opts: { sourceId: string; sourceKind: 'x' | 'rss'; episodeKind: 'post' | 'article'; verdict?: 'true' | 'false' | 'unresolved' | null },
  addEdges: (claimId: string, span1: string, span2: string) => Promise<void>,
) {
  await db.query(`insert into sources (id, kind, url, tier) values ($1, $2, 'https://example.com/s', 1) on conflict do nothing`, [opts.sourceId, opts.sourceKind]);
  await db.query(`insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee'), ('p:greg', 'person', 'Greg Osuri') on conflict do nothing`);
  const ep = (await db.query(`insert into episodes (source_id, kind, url, title) values ($1, $2, 'https://example.com/p', 'Post') returning id`, [opts.sourceId, opts.episodeKind])).rows[0].id;
  const span = async (ord: number) => String((await db.query(
    `insert into spans (episode_id, ord, text, char_start, char_end, said_at) values ($1, $2, 'x', 0, 1, now()) returning id`, [ep, ord])).rows[0].id);
  const s1 = await span(0);
  const s2 = await span(1);
  const id = String((await db.query(
    `insert into claims (statement, certainty, prediction, first_said_at, kind, draft_key)
     values ('S', 'likely', $1, now(), 'prediction', 'S') returning id`,
    [JSON.stringify({ type: 'event', resolves_if: 'it happens', threshold: null, target_time: null })])).rows[0].id);
  await addEdges(id, s1, s2);
  if (opts.verdict) {
    await db.query(`insert into claim_verdicts (claim_id, verdict, method, reason) values ($1, $2, 'human', 'r')`, [id, opts.verdict]);
  }
  return id;
}

test('an X prediction counts for its author', async () => {
  await withSchema('hit_rates_x_author', async (db) => {
    const id = await nonVideoClaim(db, { sourceId: 'x', sourceKind: 'x', episodeKind: 'article', verdict: 'true' }, async (c, s1) => {
      await ev(db, c, s1, { quote: 'ann post', attribution: 'primary', speaker_id: 'p:ann', speaker_source: 'author' });
      await voices(db, 'p:ann', c);
    });
    const row = (await db.query(`select source_kind, video_id, speaker_id, speaker_name, counts, quote from speaker_predictions where claim_id = $1`, [id])).rows[0];
    assert.deepEqual(row, { source_kind: 'x', video_id: null, speaker_id: 'p:ann', speaker_name: 'Ann Lee', counts: true, quote: 'ann post' });
    const { rows } = await db.query(`select speaker_id, settled, hits, unresolved, open from speaker_hit_rates where speaker_id = 'p:ann'`);
    assert.deepEqual(rows, [{ speaker_id: 'p:ann', settled: 1, hits: 1, unresolved: 0, open: 0 }]);
  });
});

test('a reported article claim does not count', async () => {
  await withSchema('hit_rates_reported_article', async (db) => {
    const id = await nonVideoClaim(db, { sourceId: 'news', sourceKind: 'rss', episodeKind: 'article', verdict: 'true' }, async (c, s1) => {
      await ev(db, c, s1, { quote: 'outlet says ann said', attribution: 'reported', speaker_id: 'p:ann', speaker_source: null });
      await voices(db, 'p:ann', c);
    });
    const row = (await db.query(`select source_kind, video_id, speaker_id, counts from speaker_predictions where claim_id = $1`, [id])).rows[0];
    assert.deepEqual(row, { source_kind: 'article', video_id: null, speaker_id: null, counts: false });
    const { rows } = await db.query(`select speaker_id, settled, hits from speaker_hit_rates`);
    assert.deepEqual(rows, []);
  });
});

test('a merged-in claim does not count for the merged speaker', async () => {
  await withSchema('hit_rates_merged_non_video', async (db) => {
    const id = await nonVideoClaim(db, { sourceId: 'x', sourceKind: 'x', episodeKind: 'article', verdict: 'true' }, async (c, s1, s2) => {
      await ev(db, c, s1, { quote: 'own words', attribution: 'primary', speaker_id: null, speaker_source: null });
      await ev(db, c, s2, { merged_from: '999', quote: 'greg post', attribution: 'primary', speaker_id: 'p:greg', speaker_source: 'author' });
      await voices(db, 'p:greg', c, { merged_from: '999' });
    });
    const row = (await db.query(`select source_kind, speaker_id, counts, quote from speaker_predictions where claim_id = $1`, [id])).rows[0];
    assert.deepEqual(row, { source_kind: 'article', speaker_id: null, counts: false, quote: 'own words' });
    assert.equal((await db.query(`select count(*)::int as n from speaker_hit_rates`)).rows[0].n, 0);
  });
});

test('a primary article prediction counts and a video claim classifies once as video', async () => {
  await withSchema('hit_rates_article_and_video', async (db) => {
    const vid = await oneVideoClaim(db, async (c, s1) => {
      await ev(db, c, s1, { quote: 'video words', attribution: 'primary', speaker_id: 'p:ann', speaker_source: 'title' });
      await voices(db, 'p:ann', c);
      await db.query(`insert into claim_verdicts (claim_id, verdict, method, reason) values ($1, 'true', 'human', 'r')`, [c]);
    });
    const aid = await nonVideoClaim(db, { sourceId: 'news', sourceKind: 'rss', episodeKind: 'article', verdict: 'false' }, async (c, s1) => {
      await ev(db, c, s1, { quote: 'article words', attribution: 'primary', speaker_id: 'p:ann', speaker_source: null });
      await voices(db, 'p:ann', c);
    });
    const vrows = (await db.query(`select source_kind, video_id, speaker_id, counts from speaker_predictions where claim_id = $1`, [vid])).rows;
    assert.deepEqual(vrows, [{ source_kind: 'video', video_id: 'v1', speaker_id: 'p:ann', counts: true }]);
    const arows = (await db.query(`select source_kind, video_id, speaker_id, counts from speaker_predictions where claim_id = $1`, [aid])).rows;
    assert.deepEqual(arows, [{ source_kind: 'article', video_id: null, speaker_id: 'p:ann', counts: true }]);
    const { rows } = await db.query(`select speaker_id, settled, hits, unresolved, open from speaker_hit_rates where speaker_id = 'p:ann'`);
    assert.deepEqual(rows, [{ speaker_id: 'p:ann', settled: 2, hits: 1, unresolved: 0, open: 0 }]);
  });
});
