import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStreamEpisodes, streamSpans } from '../src/pipeline/streams.ts';
import { withSchema } from './schema.ts';

const seg = (id: string, t0: number, speaker: string | null, text = `w${id}`) => ({ id, t0, t1: t0 + 2, text, speaker });

test('streamSpans groups turns, keeps the open turn, cuts long turns', () => {
  const segs = [seg('1', 0, 'S1'), seg('2', 2, 'S1'), seg('3', 4, 'S2'), seg('4', 6, 'S2')];
  assert.deepEqual(streamSpans(segs, false).map((s) => [s.voice_label, s.segIds]), [['S1', ['1', '2']]]);
  assert.deepEqual(streamSpans(segs, true).map((s) => [s.voice_label, s.text, s.t0, s.t1]), [['S1', 'w1 w2', 0, 4], ['S2', 'w3 w4', 4, 8]]);
  const long = Array.from({ length: 20 }, (_, i) => seg(String(i), i * 2, null, 'x'.repeat(50)));
  const cut = streamSpans(long, false);
  assert.ok(cut.length >= 1, 'a turn longer than the cap closes even while live');
  assert.ok(cut.every((s) => s.text.length <= 600 && s.voice_label === null));
  assert.equal(streamSpans(long, true).flatMap((s) => s.segIds).length, 20, 'final flushes every segment');
  assert.deepEqual(streamSpans([], true), []);
});

test('buildStreamEpisodes makes one episode per session, spans on the global clock, and is idempotent', () => withSchema('streams_test', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bloomberg-live', 'stream', 'https://youtube.com/x', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into stream_sessions (id, source_id, video_id, started_at, status) values
      ('00000000-0000-0000-0000-00000000000a', 'bloomberg-live', 'vid', '2026-12-01T10:00:00Z', 'stopped'),
      ('00000000-0000-0000-0000-00000000000b', 'bloomberg-live', 'vid2', '2026-12-01T12:00:00Z', 'live');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('00000000-0000-0000-0000-00000000000a', 1, 0, 4, 'Bitcoin is going higher', 'S1'),
      ('00000000-0000-0000-0000-00000000000a', 2, 5, 7, 'I disagree', 'S2');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker, created_at) values
      ('00000000-0000-0000-0000-00000000000b', 1, 0, 3, 'Stale live turn', null, now() - interval '11 minutes');
    insert into items (id, source_id, url, title, body, published_at, triage, stream_session_id) values
      ('w1', 'bloomberg-live', 'u', 't', 'b', now(), 'in', '00000000-0000-0000-0000-00000000000a');
  `);
  assert.deepEqual(await buildStreamEpisodes(db), { episodes: 2, spans: 3 });
  const spans = (await db.query(`
    select e.stream_session_id as session, s.ord, s.voice_label, s.t0, s.said_at, s.text
    from spans s join episodes e on e.id = s.episode_id order by 1, 2`)).rows;
  assert.deepEqual(spans.map((s) => [s.session.slice(-1), s.ord, s.voice_label, s.t0]), [['a', 0, 'S1', 0], ['a', 1, 'S2', 5], ['b', 0, null, 0]]);
  assert.equal(spans[1].said_at.toISOString(), '2026-12-01T10:00:05.000Z');
  const ep = (await db.query(`select kind, url, published_at from episodes where stream_session_id like '%a'`)).rows[0];
  assert.deepEqual([ep.kind, ep.url, ep.published_at.toISOString()], ['stream', 'https://www.youtube.com/watch?v=vid', '2026-12-01T10:00:00.000Z']);
  assert.equal((await db.query(`select count(*)::int n from span_mentions where entity_id = 'cg:bitcoin'`)).rows[0].n, 1);
  assert.equal((await db.query(`select count(*)::int n from episode_items`)).rows[0].n, 1);
  assert.equal((await db.query(`select count(*)::int n from stream_segments where span_id is null`)).rows[0].n, 0);
  assert.deepEqual(await buildStreamEpisodes(db), { episodes: 0, spans: 0 });

  await db.query(`insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
    ('00000000-0000-0000-0000-00000000000a', 3, 8, 9, 'Later turn', 'S1')`);
  assert.deepEqual(await buildStreamEpisodes(db), { episodes: 0, spans: 1 });
  assert.equal((await db.query(`select max(ord)::int n from spans s join episodes e on e.id = s.episode_id where e.stream_session_id like '%a'`)).rows[0].n, 2, 'ord continues');
}));

test('a video run becomes an episode titled with the video, only once its video points at the session', () => withSchema('streams_video', async (db) => {
  const S = '00000000-0000-0000-0000-0000000000c1';
  await db.query(`
    insert into stream_sessions (id, source_id, video_id, kind, started_at, status) values ('${S}', 'youtube-links', 'vid', 'video', '2026-11-20T15:00:00Z', 'stopped');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker, windowed) values ('${S}', 1, 0, 4, 'Rates stay high', 'S1', true);
    insert into videos (video_id, source_id, title, origin, channel) values ('vid', 'youtube-links', 'Fed chair interview', 'link', 'Bloomberg Television');`);
  assert.deepEqual(await buildStreamEpisodes(db), { episodes: 0, spans: 0 });
  await db.query(`update videos set status = 'fetched', session_id = '${S}'`);
  assert.deepEqual(await buildStreamEpisodes(db), { episodes: 1, spans: 1 });
  const e = (await db.query('select title, source_id, url from episodes')).rows[0];
  assert.deepEqual([e.title, e.source_id, e.url], ['Fed chair interview', 'youtube-links', 'https://www.youtube.com/watch?v=vid']);
}));
