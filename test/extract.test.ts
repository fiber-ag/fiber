import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { extractOnce, isGrounded } from '../src/extract.ts';
import type { ClaudeRequest, ClaudeResult } from '../src/llm.ts';
import type { Extracted } from '../src/prompt.ts';

test('curly-quoted quote matches a straight-quoted body', () => {
  assert.equal(isGrounded('Saylor called it “digital capital”', 'Title', 'Saylor called it "digital capital" again.'), true);
});

test('a quote with one changed word is not grounded', () => {
  assert.equal(isGrounded('Saylor called it "digital gold"', 'Title', 'Saylor called it "digital capital" again.'), false);
});

test('an HTML entity in the body still matches', () => {
  assert.equal(isGrounded('Bitcoin & Ether ETFs saw outflows', 'Title', 'Bitcoin &amp; Ether ETFs saw outflows.'), true);
});

test('a quote inside one speaker turn is grounded, one across the turn prefix is not', () => {
  const body = '[00:00 S1] Bitcoin is up three percent today.\n[00:12 S2] That is the ETF flows, really.';
  assert.equal(isGrounded('That is the ETF flows, really.', 'Bloomberg Live 14:00-14:01 UTC', body), true);
  assert.equal(isGrounded('three percent today. That is the ETF flows', 'Bloomberg Live 14:00-14:01 UTC', body), false);
});

test('an empty quote is not grounded', () => {
  assert.equal(isGrounded('  ', 'Title', 'Body'), false);
});

const signal = (s: Partial<Extracted> & Pick<Extracted, 'quote' | 'statement' | 'entities'>): Extracted => ({
  speaker: null, kind: 'fact', polarity: 'neutral', specific: true, novel: true, major: false, ...s,
});

test('extract stores ok, unverified and duplicate signals with their entities', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources values ('ct', 'rss', 'https://example.com/ct', 1), ('cd', 'rss', 'https://example.com/cd', 1)`);
    await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('p:michael-saylor', 'person', 'Michael Saylor')`);
    await db.query(
      `insert into items (id, source_id, url, title, body, triage, ingested_at) values
       ('a', 'ct', 'https://example.com/a', 'Strategy buys 1,000 more Bitcoin', 'Michael Saylor’s Strategy said it bought 1,000 BTC for $90 million.', 'in', '2026-12-01T00:00:00Z'),
       ('b', 'cd', 'https://example.com/b', 'Saylor’s Strategy adds 1,000 BTC', 'Strategy bought 1,000 BTC for $90 million, Michael Saylor said, calling Bitcoin "digital capital".', 'in', '2026-12-01T00:01:00Z'),
       ('c', 'cd', 'https://example.com/c', 'Bitcoin slips', 'Bitcoin fell.', 'in', '2026-12-01T00:02:00Z'),
       ('d', 'cd', 'https://example.com/d', 'Weather', 'Rain.', 'out', '2026-12-01T00:03:00Z')`,
    );
    await db.query(
      `insert into item_mentions values ('a', 'cg:bitcoin', 'Bitcoin'), ('a', 'p:michael-saylor', 'Saylor'),
       ('b', 'cg:bitcoin', 'Bitcoin'), ('b', 'p:michael-saylor', 'Saylor'), ('c', 'cg:bitcoin', 'Bitcoin')`,
    );

    const requests: ClaudeRequest[] = [];
    const meta = { model: 'fake', duration_ms: 100, usage: { input_tokens: 10, output_tokens: 5 }, cost_usd: 0.01, error: null };
    const run = async (req: ClaudeRequest): Promise<ClaudeResult> => {
      requests.push(req);
      if (req.user.includes('Title: Strategy buys')) {
        return { output: { signals: [signal({
          quote: 'Strategy said it bought 1,000 BTC for $90 million',
          statement: 'Strategy bought 1,000 BTC for $90 million.',
          entities: [{ id: 'cg:bitcoin', role: 'mentioned' }],
        })] }, meta };
      }
      if (req.user.includes('Title: Saylor’s Strategy')) {
        return { output: { signals: [
          signal({
            quote: 'calling Bitcoin “digital capital”',
            statement: 'Michael Saylor called Bitcoin digital capital.',
            entities: [{ id: 'cg:bitcoin', role: 'subject' }, { id: 'p:michael-saylor', role: 'mentioned' }, { id: 'cg:bitcoin', role: 'mentioned' }],
            speaker: 'p:michael-saylor',
            kind: 'opinion',
          }),
          signal({
            quote: 'Saylor said Bitcoin will reach $1 million',
            statement: 'Michael Saylor predicts Bitcoin will reach $1 million.',
            entities: [{ id: 'cg:bitcoin', role: 'subject' }],
          }),
          signal({
            quote: 'Strategy bought 1,000 BTC',
            statement: 'Strategy has added 1,000 bitcoin to its treasury.',
            entities: [{ id: 'cg:bitcoin', role: 'subject' }],
            novel: false,
          }),
        ] }, meta };
      }
      return { output: null, meta: { ...meta, duration_ms: null, usage: null, error: 'claude error: overloaded' } };
    };

    const sum = await extractOnce(db, { run, version: 'v1' });
    assert.deepEqual(
      { calls: sum.calls, errors: sum.errors, statuses: sum.statuses },
      { calls: 3, errors: 1, statuses: { ok: 2, unverified: 1, duplicate: 1 } },
    );
    assert.match(requests[1].user, /Already known \(last 7 days\):\n- Strategy bought 1,000 BTC for \$90 million\.$/);
    assert.deepEqual(requests[1].schema.properties.signals.items.properties.speaker.anyOf[0].enum, ['cg:bitcoin', 'p:michael-saylor']);

    const signals = (await db.query(
      `select item_id, status, quote_verified, speaker_entity_id from signals order by id`,
    )).rows;
    assert.deepEqual(signals, [
      { item_id: 'a', status: 'ok', quote_verified: true, speaker_entity_id: null },
      { item_id: 'b', status: 'ok', quote_verified: true, speaker_entity_id: 'p:michael-saylor' },
      { item_id: 'b', status: 'unverified', quote_verified: false, speaker_entity_id: null },
      { item_id: 'b', status: 'duplicate', quote_verified: true, speaker_entity_id: null },
    ]);
    const entities = (await db.query(
      `select s.status, se.entity_id, se.role from signal_entities se join signals s on s.id = se.signal_id
       where s.item_id = 'b' order by s.id, se.entity_id`,
    )).rows;
    assert.deepEqual(entities, [
      { status: 'ok', entity_id: 'cg:bitcoin', role: 'subject' },
      { status: 'ok', entity_id: 'p:michael-saylor', role: 'mentioned' },
      { status: 'unverified', entity_id: 'cg:bitcoin', role: 'subject' },
      { status: 'duplicate', entity_id: 'cg:bitcoin', role: 'subject' },
    ]);
    const calls = (await db.query(`select item_id, prompt_version, error from llm_calls order by id`)).rows;
    assert.deepEqual(calls, [
      { item_id: 'a', prompt_version: 'v1', error: null },
      { item_id: 'b', prompt_version: 'v1', error: null },
      { item_id: 'c', prompt_version: 'v1', error: 'claude error: overloaded' },
    ]);

    // c failed: it is retried until it has failed 3 times, then left alone.
    assert.equal((await extractOnce(db, { run, version: 'v1' })).calls, 1);
    assert.equal((await extractOnce(db, { run, version: 'v1' })).calls, 1);
    assert.equal((await extractOnce(db, { run, version: 'v1' })).calls, 0);
  } finally {
    await db.end();
  }
});

test('a stream signal keeps its turn quote and stores no speaker', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate stream_segments, stream_sessions, labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources values ('bloomberg-live', 'stream', 'https://www.youtube.com/watch?v=vid', 2)`);
    await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('p:michael-saylor', 'person', 'Michael Saylor')`);
    await db.query(
      `insert into items (id, source_id, url, title, body, triage) values ('s', 'bloomberg-live', 'https://www.youtube.com/watch?v=vid&t=0',
       'Bloomberg Live 14:00-14:01 UTC', '[00:00 S1] Michael Saylor joins us.\n[00:04 S2] We bought more bitcoin this week.', 'in')`,
    );
    await db.query(`insert into item_mentions values ('s', 'cg:bitcoin', 'bitcoin'), ('s', 'p:michael-saylor', 'Michael Saylor')`);
    const meta = { model: 'fake', duration_ms: 100, usage: null, cost_usd: null, error: null };
    const run = async (): Promise<ClaudeResult> => ({ output: { signals: [signal({
      quote: 'We bought more bitcoin this week.',
      statement: 'Strategy bought more bitcoin this week.',
      entities: [{ id: 'cg:bitcoin', role: 'subject' }],
      speaker: 'p:michael-saylor',
    })] }, meta });

    await extractOnce(db, { run, version: 'v1' });
    assert.deepEqual((await db.query('select status, speaker_entity_id from signals')).rows, [{ status: 'ok', speaker_entity_id: null }]);
  } finally {
    await db.end();
  }
});

test('a stream item is extracted with named turns and its signal takes the label and the named person', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate stream_speakers, stream_segments, stream_sessions, labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources values ('bloomberg-live', 'stream', 'https://www.youtube.com/watch?v=vid', 2)`);
    await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('p:michael-saylor', 'person', 'Michael Saylor')`);
    await db.query(`insert into entity_aliases values ('p:michael-saylor', 'Saylor', 'word_ci')`);
    const session: string = (await db.query(
      `insert into stream_sessions (source_id, video_id, started_at, status) values ('bloomberg-live', 'vid', '2026-12-04T14:00:00Z', 'live') returning id`,
    )).rows[0].id;
    await db.query(
      `insert into stream_segments (session_id, seq, t0, t1, text, speaker, windowed) values
       ($1, 1, 0, 4, 'Michael Saylor joins us.', 'S1', true), ($1, 2, 4, 9, 'We bought more bitcoin this week.', 'S2', true)`,
      [session],
    );
    await db.query(
      `insert into items (id, source_id, url, title, body, triage, stream_session_id) values ('s', 'bloomberg-live', 'https://www.youtube.com/watch?v=vid&t=0',
       'Bloomberg Live 14:00-14:00 UTC', '[00:00 S1] Michael Saylor joins us.\n[00:04 S2] We bought more bitcoin this week.', 'in', $1)`,
      [session],
    );
    await db.query(`insert into item_mentions values ('s', 'cg:bitcoin', 'bitcoin')`);
    // The box named the voice and Fiber linked it to the person before the item is extracted.
    await db.query(
      `insert into stream_speakers (session_id, label, name, role, entity_id, evidence, method) values
       ($1, 'S2', 'Michael Saylor', 'Strategy chairman', 'p:michael-saylor', 'Michael Saylor joins us.', 'transcript')`,
      [session],
    );
    const meta = { model: 'fake', duration_ms: 100, usage: null, cost_usd: null, error: null };
    const requests: ClaudeRequest[] = [];
    const run = async (req: ClaudeRequest): Promise<ClaudeResult> => {
      requests.push(req);
      return { output: { signals: [{
        quote: 'We bought more bitcoin this week.', statement: 'Michael Saylor says Strategy bought more bitcoin this week.',
        entities: [{ id: 'cg:bitcoin', role: 'subject' }], speaker: null, kind: 'fact', polarity: 'neutral',
        specific: true, novel: true, major: false,
      }] }, meta };
    };

    await extractOnce(db, { run, version: 'v1' });
    assert.equal(requests.length, 1);
    assert.match(requests[0].user, /Body: \[00:00 S1\] Michael Saylor joins us\.\n\[00:04 S2 = Michael Saylor, Strategy chairman\] We bought more bitcoin this week\./);
    assert.deepEqual((requests[0].schema as any).properties.signals.items.properties.speaker.anyOf[0].enum, ['cg:bitcoin', 'p:michael-saylor']);
    assert.deepEqual(
      (await db.query('select status, speaker_label, speaker_entity_id from signals')).rows,
      [{ status: 'ok', speaker_label: 'S2', speaker_entity_id: 'p:michael-saylor' }],
    );
  } finally {
    await db.end();
  }
});

test('v6 asks for attribution and stores it; an item v5 already extracted is not redone', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources values ('cd', 'rss', 'https://example.com/cd', 1)`);
    await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin')`);
    await db.query(
      `insert into items (id, source_id, url, title, body, triage, ingested_at) values
       ('a', 'cd', 'https://example.com/a', 'Bitcoin slips', 'Bitcoin fell 5% on Monday.', 'in', '2026-12-01T00:00:00Z'),
       ('b', 'cd', 'https://example.com/b', 'Ether jumps', 'Bitcoin rose 4% on Tuesday.', 'in', '2026-12-01T00:01:00Z')`,
    );
    await db.query(`insert into item_mentions values ('a', 'cg:bitcoin', 'Bitcoin'), ('b', 'cg:bitcoin', 'Bitcoin')`);
    const meta = { model: 'fake', duration_ms: 100, usage: null, cost_usd: null, error: null };
    const run = async (req: ClaudeRequest): Promise<ClaudeResult> => {
      const asks = 'attribution' in (req.schema as any).properties.signals.items.properties;
      const quote = req.user.includes('fell') ? 'Bitcoin fell 5% on Monday.' : 'Bitcoin rose 4% on Tuesday.';
      const s = signal({ quote, statement: quote, entities: [{ id: 'cg:bitcoin', role: 'subject' }] });
      return { output: { signals: [asks ? { ...s, attribution: 'reported' } : s] }, meta };
    };

    await extractOnce(db, { run, version: 'v5', limit: 1 });
    assert.equal((await extractOnce(db, { run, version: 'v6' })).calls, 1);
    assert.deepEqual(
      (await db.query(`select s.item_id, c.prompt_version, s.attribution from signals s join llm_calls c on c.id = s.call_id order by s.id`)).rows,
      [{ item_id: 'a', prompt_version: 'v5', attribution: null }, { item_id: 'b', prompt_version: 'v6', attribution: 'reported' }],
    );
  } finally {
    await db.end();
  }
});
