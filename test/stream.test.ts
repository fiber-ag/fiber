import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { closedWindows, turnLines, windowStreams } from '../src/poll.ts';
import { buildMatcher } from '../src/triage.ts';
import { withSchema } from './schema.ts';
import { pullStreams, SpeechError, streamStatus, watchStreams, type RemoteSegment, type RemoteSession, type Speech } from '../src/speech.ts';

const seg = (id: string, t0: number, text = id, speaker: string | null = null) => ({ id, t0, t1: t0 + 20, text, speaker });

test('a window closes only once the stream clock passes its end', () => {
  const pending = [seg('a', 0), seg('b', 30), seg('c', 60), seg('d', 95), seg('e', 120)];
  assert.deepEqual(
    closedWindows(pending, 140, false).map((w) => [w.t0, w.t1, w.segments.map((s) => s.id)]),
    [[0, 80, ['a', 'b', 'c']]],
  );
  assert.deepEqual(closedWindows(pending, 89, false), []);
});

test('a window body is one line per speaker turn, timed from the window start', () => {
  const segments = [seg('a', 100, 'Rates are on hold.', 'S1'), seg('b', 104.9, 'For now.', 'S1'),
    seg('c', 112, 'Is that priced?', 'S2'), seg('d', 175, 'Fully.', 'S1')];
  assert.equal(turnLines({ t0: 100, t1: 195, segments }),
    '[00:00 S1] Rates are on hold. For now.\n[00:12 S2] Is that priced?\n[01:15 S1] Fully.');
  assert.equal(turnLines({ t0: 0, t1: 40, segments: [seg('a', 0, 'One.'), seg('b', 20, 'Two.')] }), '[00:00] One. Two.');
});

test('a finished session flushes its open window', () => {
  const pending = [seg('a', 0), seg('d', 95), seg('e', 120)];
  assert.deepEqual(
    closedWindows(pending, 140, true).map((w) => w.segments.map((s) => s.id)),
    [['a'], ['d', 'e']],
  );
});

test('windowing a live session twice creates each window item once', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate stream_segments, stream_sessions, labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources values ('bloomberg-live', 'stream', 'https://www.youtube.com/watch?v=vid', 2)`);
    await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin')`);
    const session = (await db.query(
      `insert into stream_sessions (source_id, video_id, started_at, status) values ('bloomberg-live', 'vid', '2026-12-04T14:00:00Z', 'live') returning id`,
    )).rows[0].id;
    await db.query(
      `insert into stream_segments (session_id, t0, t1, text, speaker) values
       ($1, 0, 20, 'Bitcoin is up', 'S1'), ($1, 20, 50, 'three percent today.', 'S1'), ($1, 61, 70, 'Says who?', 'S2'),
       ($1, 95.5, 120, 'Rates are on hold.', null), ($1, 186, 200, 'Next.', null)`,
      [session],
    );
    const match = buildMatcher([{ entity_id: 'cg:bitcoin', alias: 'Bitcoin', mode: 'word_ci' }]);

    const replay = (await db.query(
      `insert into stream_sessions (source_id, video_id, started_at, status) values ('bloomberg-live', 'vid', '2026-12-05T09:00:00Z', 'stopped') returning id`,
    )).rows[0].id;
    await db.query(`insert into stream_segments (session_id, t0, t1, text) values ($1, 0, 20, 'A later session of the same video.')`, [replay]);

    await windowStreams(db, match);
    await windowStreams(db, match);

    const items = (await db.query(
      `select i.title, i.body, i.url, i.published_at, i.triage, array_agg(m.entity_id) filter (where m.entity_id is not null) as mentions
       from items i left join item_mentions m on m.item_id = i.id group by i.id order by i.published_at`,
    )).rows;
    assert.deepEqual(items, [
      { title: 'Bloomberg Live 14:00-14:01 UTC', body: '[00:00 S1] Bitcoin is up three percent today.\n[01:01 S2] Says who?', url: 'https://www.youtube.com/watch?v=vid&t=0',
        published_at: new Date('2026-12-04T14:00:00Z'), triage: 'in', mentions: ['cg:bitcoin'] },
      { title: 'Bloomberg Live 14:01-14:02 UTC', body: '[00:00] Rates are on hold.', url: 'https://www.youtube.com/watch?v=vid&t=95',
        published_at: new Date('2026-12-04T14:01:35.500Z'), triage: 'out', mentions: null },
      { title: 'Bloomberg Live 09:00-09:00 UTC', body: '[00:00] A later session of the same video.', url: 'https://www.youtube.com/watch?v=vid&t=0',
        published_at: new Date('2026-12-05T09:00:00Z'), triage: 'out', mentions: null },
    ]);
    assert.deepEqual((await db.query('select stream_session_id, count(*)::int from items group by 1 order by 2 desc')).rows,
      [{ stream_session_id: session, count: 2 }, { stream_session_id: replay, count: 1 }]);
    const pending = (await db.query('select text from stream_segments where not windowed')).rows;
    assert.deepEqual(pending, [{ text: 'Next.' }]);
  } finally {
    await db.end();
  }
});

test('pulling a remote session pages by cursor, skips seqs it has, and syncs status', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate stream_segments, stream_sessions, labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources values ('bloomberg-live', 'stream', 'https://www.youtube.com/watch?v=vid', 2)`);
    const local = (await db.query(
      `insert into stream_sessions (source_id, video_id, status, remote_id) values ('bloomberg-live', 'vid', 'starting', 'r1') returning id`,
    )).rows[0].id;

    const remote: RemoteSession = { id: 'r1', url: 'u', video_id: 'vid', status: 'live', error: null,
      started_at: '2026-12-04T14:00:00+00:00', last_seq: 0, model: 'faster-whisper small int8', diarization: true };
    const segments: RemoteSegment[] = [1, 2, 3].map((seq) => ({ seq, t0: seq * 10, t1: seq * 10 + 5, text: `line ${seq}`, speaker: `S${seq % 2 + 1}` }));
    const paths: string[] = [];
    const fake: Speech = async <T,>(_method: string, path: string): Promise<T> => {
      paths.push(path);
      const m = path.match(/segments\?after=(\d+)/);
      if (path.endsWith('/voices')) return [] as T;
      return (m ? segments.filter((g) => g.seq > Number(m[1])).slice(0, 2) : remote) as T;
    };

    await pullStreams(db, () => fake);
    assert.deepEqual(paths, ['/sessions/r1', '/sessions/r1/segments?after=0&limit=500', '/sessions/r1/segments?after=2&limit=500',
      '/sessions/r1/segments?after=3&limit=500', '/sessions/r1/voices']);

    await db.query('update stream_sessions set last_seq = 1');
    segments.push({ seq: 4, t0: 40, t1: 45, text: 'line 4', speaker: null });
    remote.status = 'stopped';
    await pullStreams(db, () => fake);
    await pullStreams(db, () => { throw new Error('a stopped session is not pulled again'); });

    const rows = (await db.query('select seq::int, t0, text, speaker from stream_segments order by seq')).rows;
    assert.deepEqual(rows.map((r) => [r.seq, r.t0, r.text, r.speaker]), [
      [1, 10, 'line 1', 'S2'], [2, 20, 'line 2', 'S1'], [3, 30, 'line 3', 'S2'], [4, 40, 'line 4', null],
    ]);
    const session = (await db.query('select status, started_at, last_seq::int, asr_model from stream_sessions where id = $1', [local])).rows[0];
    assert.deepEqual(session, { status: 'stopped', started_at: new Date('2026-12-04T14:00:00Z'), last_seq: 4, asr_model: 'faster-whisper small int8' });
  } finally {
    await db.end();
  }
});

test('an unreachable speech service fails one session and the cycle carries on', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const logs: string[] = [];
  const log = console.log;
  try {
    await migrate(db);
    await db.query('truncate stream_segments, stream_sessions, sources cascade');
    await db.query(`insert into sources values ('bloomberg-live', 'stream', 'https://www.youtube.com/watch?v=vid', 2)`);
    await db.query(`insert into stream_sessions (source_id, video_id, status, remote_id) values ('bloomberg-live', 'vid', 'live', 'r1')`);
    console.log = (line: string) => logs.push(line);
    await pullStreams(db, () => async () => { throw new Error('speech service unreachable at http://127.0.0.1:8100: connect ECONNREFUSED'); });
  } finally {
    console.log = log;
    await db.end();
  }
  assert.deepEqual(logs, ['bloomberg-live: speech pull failed: speech service unreachable at http://127.0.0.1:8100: connect ECONNREFUSED']);
});

test('watching stream sources starts one session per live broadcast in tier order and skips channels that are not live', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const logs: string[] = [];
  const log = console.log;
  try {
    await migrate(db);
    await db.query('truncate stream_segments, stream_sessions, sources cascade');
    await db.query(`insert into sources values
      ('quiet', 'stream', 'https://www.youtube.com/@quiet/live', 2),
      ('yahoo-finance', 'stream', 'https://www.youtube.com/@YahooFinance/live', 1),
      ('another-live', 'stream', 'https://www.youtube.com/@another/live', 3),
      ('broken', 'stream', 'https://www.youtube.com/@broken/live', 2),
      ('blocked', 'stream', 'https://www.youtube.com/@blocked/live', 2)`);
    const remote: RemoteSession = { id: 'r1', url: 'https://www.youtube.com/watch?v=vid', video_id: 'vid', status: 'starting', error: null,
      started_at: null, last_seq: 0, model: 'faster-whisper large-v3 float16', diarization: true };
    const fake: Speech = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (method === 'GET') return remote as T;
      const { url } = body as { url: string };
      if (url.includes('@quiet')) throw new SpeechError(400, `speech POST /sessions: 400 ${url} is not live: not_live`);
      if (url.includes('@blocked')) throw new SpeechError(400, `speech POST /sessions: 400 ${url} is blocked in this region`);
      if (url.includes('@another')) throw new SpeechError(503, 'speech POST /sessions: 503 1 sessions use the GPU; measured capacity is 1');
      if (url.includes('@broken')) throw new SpeechError(500, 'speech POST /sessions: 500 Internal Server Error');
      return { id: 'r1' } as T;
    };
    console.log = (line: string) => logs.push(line);
    await watchStreams(db, () => fake);
    await watchStreams(db, () => fake);
  } finally {
    console.log = log;
  }
  try {
    const rows = (await db.query('select source_id, video_id, status, remote_id from stream_sessions')).rows;
    assert.deepEqual(rows, [{ source_id: 'yahoo-finance', video_id: 'vid', status: 'starting', remote_id: 'r1' }]);
    const id = (await db.query('select id from stream_sessions')).rows[0].id;
    const blocked = 'blocked: speech start failed: speech POST /sessions: 400 https://www.youtube.com/@blocked/live is blocked in this region';
    const full = 'another-live: live, but the speech GPU is full: speech POST /sessions: 503 1 sessions use the GPU; measured capacity is 1';
    const broken = 'broken: speech start failed: speech POST /sessions: 500 Internal Server Error';
    assert.deepEqual(logs, [
      `session ${id}: yahoo-finance vid starting, faster-whisper large-v3 float16, diarization on (remote r1)`,
      blocked, broken, full,
      blocked, broken, full,
    ]);
  } finally {
    await db.end();
  }
});

test('stream status reports what the speech GPU can carry, or why it cannot be asked', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const logs: string[] = [];
  const log = console.log;
  try {
    await migrate(db);
    await db.query('truncate stream_segments, stream_sessions cascade');
    console.log = (line: string) => logs.push(line);
    const health = { profile: 'balanced', device: 'cuda', cuda: true, models: { asr: 'faster-whisper large-v3-turbo int8_float16',
      diarization: 'pyannote/speaker-diarization-3.1' }, active_sessions: 2, rtf: 0.31, capacity: 2 };
    await streamStatus(db, () => async <T,>() => health as T);
    await streamStatus(db, () => async <T,>() => ({ ...health, active_sessions: 0, rtf: null, capacity: null }) as T);
    await streamStatus(db, () => { throw new Error('SPEECH_TOKEN is not set'); });
  } finally {
    console.log = log;
    await db.end();
  }
  assert.deepEqual(logs, [
    'speech: profile balanced, faster-whisper large-v3-turbo int8_float16 on cuda, diarization on; 2 live of 2 it can carry (rtf 0.31)',
    'speech: profile balanced, faster-whisper large-v3-turbo int8_float16 on cuda, diarization on; 0 live of ? it can carry (rtf not measured yet)',
    'speech: SPEECH_TOKEN is not set',
  ]);
});

test('pulling stores each voice embedding, and a speech service without /voices still pulls segments', async () => {
  await withSchema('pull_voices', async (db) => {
    await db.query(`insert into sources values ('bloomberg-live', 'stream', 'https://www.youtube.com/watch?v=vid', 2)`);
    await db.query(`insert into stream_sessions (source_id, video_id, status, remote_id) values
      ('bloomberg-live', 'vid', 'live', 'r1'), ('bloomberg-live', 'vid', 'live', 'r2')`);
    const remote = (id: string): RemoteSession => ({ id, url: 'u', video_id: 'vid', status: 'live', error: null,
      started_at: '2026-12-04T14:00:00+00:00', last_seq: 1, model: 'm', diarization: true });
    let voices: { speaker: string; n: number; embedding: number[] }[] = [{ speaker: 'S1', n: 4, embedding: [1, 0, 0] }];
    const fake: Speech = async <T,>(_method: string, path: string): Promise<T> => {
      const [, id, rest] = path.match(/^\/sessions\/(r\d)(.*)$/)!;
      if (rest === '/voices') {
        if (id === 'r2') throw new SpeechError(404, 'speech GET /voices: 404 Not Found');
        return voices as T;
      }
      if (rest.startsWith('/segments')) return (rest.includes('after=0') ? [{ seq: 1, t0: 0, t1: 5, text: `hi ${id}`, speaker: 'S1' }] : []) as T;
      return remote(id) as T;
    };
    await pullStreams(db, () => fake);
    voices = [{ speaker: 'S1', n: 6, embedding: [0.5, 0.5, 0] }, { speaker: 'S2', n: 1, embedding: [0, 0, 1] }];
    await pullStreams(db, () => fake);
    const rows = (await db.query(
      `select s.remote_id, v.label, v.embedding, v.n from session_voices v join stream_sessions s on s.id = v.session_id order by v.label`)).rows;
    assert.deepEqual(rows, [
      { remote_id: 'r1', label: 'S1', embedding: [0.5, 0.5, 0], n: 6 },
      { remote_id: 'r1', label: 'S2', embedding: [0, 0, 1], n: 1 },
    ]);
    assert.deepEqual((await db.query('select text from stream_segments order by text')).rows.map((r) => r.text), ['hi r1', 'hi r2']);
    assert.deepEqual((await db.query(`select status from stream_sessions where remote_id = 'r2'`)).rows, [{ status: 'live' }]);
  });
});
