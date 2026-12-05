import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import type { RunClaude } from '../src/llm.ts';
import { pipelineOnce } from '../src/pipeline/run.ts';
import { withSchema } from './schema.ts';
import type { ClaudeRequest } from '../src/llm.ts';

const speaker = (entity_id: string | null) => ({ entity_id, name: null, role: null });
const claim = (key: string, about: string, span: number, quote: string, who: string | null) => ({
  key, statement: key, stance: 'neutral', certainty: 'likely', condition: null, target: null, prediction: null, about: [about],
  evidence: [{ span, quote, attribution: 'reported', speaker: speaker(who) }],
});
const run: RunClaude = async () => ({
  output: {
    claims: [claim('c1', 't:rates', 1, 'Powell said rate cut ahead', 'p:powell'), claim('c2', 'cg:solana', 2, 'SOL rallied', null), claim('c3', 'cg:solana', 2, 'SOL crashed', null)],
    links: [{ from: 'c2', rel: 'supports', to: 'c1' }],
  },
  meta: { model: 'test', duration_ms: 1, usage: null, cost_usd: 0.01, error: null },
});

test('pipelineOnce builds episodes, files claims with edges, and is idempotent', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'pipeline_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  const log = console.log;
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
      insert into items (id, source_id, url, title, body, published_at, triage) values
        ('a1', 's-rss', 'https://example.com/a1', 'Markets update', E'Powell said rate cut ahead.\\n\\nSOL rallied.', '2026-12-01T10:00:00Z', 'in');
      insert into entities (id, type, name) values
        ('p:powell', 'person', 'Powell'), ('t:rates', 'topic', 'Rates'), ('cg:solana', 'asset', 'Solana');
      insert into entity_aliases (entity_id, alias, mode) values
        ('p:powell', 'Powell', 'word_ci'), ('t:rates', 'rate cut', 'word_ci'), ('cg:solana', 'SOL', 'word_ci');
    `);
    console.log = () => {};
    assert.equal((await pipelineOnce(db, { run, limit: 0, streams: false })).calls, 0, 'limit 0 makes no model call');
    assert.deepEqual(await pipelineOnce(db, { run, streams: false }), { episodes: 1, calls: 1, errors: 0, filed: 2, dropped: 2, cost_usd: 0.01 });
    assert.deepEqual(await pipelineOnce(db, { run, streams: false }), { episodes: 0, calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 });
    console.log = log;
    const edges = (await db.query(`select rel, src_kind, dst_kind, meta->>'quote' as quote from edges order by rel, dst_id`)).rows;
    assert.deepEqual(edges.map((e) => e.rel), ['about', 'about', 'evidenced_by', 'evidenced_by', 'supports', 'voices']);
    assert.equal(edges.find((e) => e.rel === 'voices').src_kind, 'entity');
    assert.deepEqual((await db.query(`select step, subject_kind, prompt_version, dropped from llm_calls`)).rows,
      [{ step: 'arguments', subject_kind: 'episode', prompt_version: 'v4', dropped: ['quote not in span 2', 'claim c3: no evidence'] }], 'drop reasons are stored on the call');

    console.log = () => {};
    assert.equal((await pipelineOnce(db, { run, streams: false, version: 'v2', prompt: { version: 'v2', body: 'test' } })).filed, 2);
    console.log = log;
    const byVersion = (await db.query(
      `select l.prompt_version, c.status, count(*)::int as n from claims c join llm_calls l on l.id = c.call_id group by 1, 2 order by 1, 2`)).rows;
    assert.deepEqual(byVersion, [
      { prompt_version: 'v2', status: 'live', n: 2 },
      { prompt_version: 'v4', status: 'retracted', n: 2 },
    ], 'a new prompt version retracts the earlier version\'s claims');
    assert.equal((await db.query(`select 1 from edges where rel = 'supports'`)).rowCount, 2, 'edges are kept');
  } finally {
    console.log = log;
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});

const SESSION = '00000000-0000-0000-0000-00000000000a';
const PLAIN = '00000000-0000-0000-0000-00000000000b';

test('a stream session reaches claims: spans, noise, speakers, windows, and is idempotent', () => withSchema('pipeline_stream_test', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into stream_sessions (id, source_id, video_id, started_at, status) values
      ('${SESSION}', 'bb', 'v', '2026-12-01T10:00:00Z', 'stopped'),
      ('${PLAIN}', 'bb', 'v2', '2026-12-01T12:00:00Z', 'stopped');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${SESSION}', 1, 0, 3, 'I''m Guy Johnson.', 'S1'),
      ('${SESSION}', 2, 4, 9, 'Subscribers can watch Bitcoin coverage on the hub.', 'S2'),
      ('${SESSION}', 3, 10, 14, 'Bitcoin will hit a new high this month.', 'S1'),
      ('${PLAIN}', 1, 0, 3, 'Bitcoin is falling today.', null);
  `);
  const calls: ClaudeRequest[] = [];
  const meta = { model: 'test', duration_ms: 1, usage: null, cost_usd: 0.01, error: null };
  const run: RunClaude = async (req) => {
    calls.push(req);
    const props = (req.schema as any).properties;
    if (props.labels) {
      const ords = [...req.user.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
      return { output: { labels: ords.map((ord) => ({ ord, noise: /Subscribers/.test(req.user.split('\n')[ord] ?? '') ? 'promo' : 'conversation' })) }, meta };
    }
    if (props.speakers) return { output: { speakers: [{ label: 'S1', name: 'Guy Johnson', role: null, evidence: "I'm Guy Johnson." }] }, meta };
    if (/falling/.test(req.user)) return { output: { claims: [claim('c1', 'cg:bitcoin', 0, 'Bitcoin is falling today', null)], links: [] }, meta };
    return { output: { claims: [{ ...claim('c1', 'cg:bitcoin', 2, 'Bitcoin will hit a new high this month', 'p:guy-johnson'), evidence: [{ span: 2, quote: 'Bitcoin will hit a new high this month', attribution: 'primary', speaker: speaker('p:guy-johnson') }] }], links: [] }, meta };
  };

  const first = await pipelineOnce(db, { run, streams: 'only' });
  assert.deepEqual([first.calls, first.filed, first.errors], [2, 2, 0]);
  assert.deepEqual([first.streams!.spans, first.streams!.noise.labelled, first.streams!.speaker.calls, first.streams!.assigned], [4, 4, 1, 2]);
  assert.ok(Math.abs(first.cost_usd - 0.05) < 1e-9, 'cost counts every stage: 2 noise, 1 speaker, 2 arguments');

  const argCalls = calls.filter((c) => (c.schema as any).properties.claims);
  assert.ok(argCalls.every((c) => !/Subscribers/.test(c.user)), 'promo turns never reach arguments');
  assert.match(argCalls.find((c) => /new high/.test(c.user))!.user, /\[2\] \(S1 = Guy Johnson; p:guy-johnson\) Bitcoin will hit a new high this month/);
  assert.ok(calls.every((c) => !((c.schema as any).properties.speakers && /falling/.test(c.user))), 'no speaker call for an undiarized session');

  const voices = (await db.query(`select src_id from edges where rel = 'voices'`)).rows;
  assert.deepEqual(voices, [{ src_id: 'p:guy-johnson' }]);
  const said = (await db.query(`
    select to_char(c.first_said_at at time zone 'UTC', 'HH24:MI:SS') as t from claims c order by 1`)).rows.map((r) => r.t);
  assert.deepEqual(said, ['10:00:10', '12:00:00'], 'claims sit on the global clock: session start plus t0');
  assert.deepEqual((await db.query(`select distinct subject_kind, prompt_version from llm_calls where step = 'arguments'`)).rows, [{ subject_kind: 'window', prompt_version: 'stream-v3' }]);

  const again = await pipelineOnce(db, { run, streams: 'only' });
  assert.deepEqual([again.calls, again.filed, again.streams!.spans, again.streams!.noise.calls, again.streams!.speaker.calls], [0, 0, 0, 0, 0]);

  // A speech backlog pulled late lands a new turn in a window already argued: the window is argued again and the
  // new call's claims replace the old ones.
  await db.query(`insert into stream_segments (session_id, seq, t0, t1, text, speaker) values ('${PLAIN}', 2, 20, 22, 'And it keeps falling.', 'S9')`);
  const late = await pipelineOnce(db, { run, streams: 'only' });
  assert.deepEqual([late.streams!.spans, late.calls, late.filed], [1, 1, 1]);
  assert.deepEqual((await db.query(`select status, count(*)::int n from claims group by 1 order by 1`)).rows, [{ status: 'live', n: 2 }, { status: 'retracted', n: 1 }]);
  assert.equal((await pipelineOnce(db, { run, streams: 'only' })).calls, 0);
}));
