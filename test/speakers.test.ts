import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import type { ClaudeRequest, ClaudeResult } from '../src/llm.ts';
import { isEvidenced, linkEntity, nameSpeakers, namerDecision, personNames, relabel, speakerFromQuote, stripTitles } from '../src/speakers.ts';
import { buildMatcher } from '../src/triage.ts';

const transcript = [
  "[00:00 S4] Let's discuss now with Moritz Kramer, Chief Economist at LBBW.",
  '[00:05 S11] Well, we are slightly more constructive than the 70K.',
  '[00:20 S11] Absolutely, Stephen. Growth has looked robust.',
].join('\n');

test('evidence copied from the transcript and naming the speaker passes', () => {
  assert.equal(isEvidenced({ name: 'Moritz Kramer', evidence: "Let's discuss now with Moritz Kramer," }, transcript), true);
  assert.equal(isEvidenced({ name: 'Stephen Carroll', evidence: 'Absolutely, Stephen.' }, transcript), false);
  assert.equal(isEvidenced({ name: 'Stephen', evidence: 'Absolutely, Stephen.' }, transcript), true);
});

test('evidence that is not in the transcript fails', () => {
  assert.equal(isEvidenced({ name: 'Moritz Kramer', evidence: 'Joining us is Moritz Kramer' }, transcript), false);
});

test('evidence in the transcript that does not contain the name fails', () => {
  assert.equal(isEvidenced({ name: 'Anna Edwards', evidence: 'Well, we are slightly more constructive' }, transcript), false);
  assert.equal(isEvidenced({ name: 'Kram', evidence: 'with Moritz Kramer' }, transcript), false);
});

const match = buildMatcher([
  { entity_id: 'cg:bitcoin', alias: 'Bitcoin', mode: 'word_ci' },
  { entity_id: 'p:donald-trump', alias: 'Trump', mode: 'word_ci' },
  { entity_id: 'p:michael-saylor', alias: 'Saylor', mode: 'word_ci' },
  { entity_id: 'o:strategy', alias: 'Strategy', mode: 'exact_cs' },
]);
const persons = new Set(['p:donald-trump', 'p:michael-saylor']);

test('a speaker name links to the one registry person it matches', () => {
  assert.equal(linkEntity('Michael Saylor', match, persons), 'p:michael-saylor');
  assert.equal(linkEntity('John', match, persons), null);
  assert.equal(linkEntity('Strategy', match, persons), null);
});

const decide = (text: string, mapped: string[]) => namerDecision(personNames(text, match, persons), mapped);

test('the namer is skipped when new text names nobody, or only people the session already has', () => {
  assert.deepEqual(decide('markets open higher, the dollar is weaker', []), { call: false, reason: 'skip (no names)' });
  assert.deepEqual(decide('Thanks, Katie.', ['Katie Greifeld']), { call: false, reason: 'skip (known: Katie)' });
  assert.deepEqual(decide('Thank you, Mr. Wong.', ['Alice Wong']), { call: false, reason: 'skip (known: Wong)' });
});

test('the namer is called when new text names someone the session does not have', () => {
  assert.deepEqual(decide("I'm Guy Johnson", []), { call: true, reason: 'call (new: Guy Johnson)' });
  assert.deepEqual(decide('joining us now Sundar Pichai', ['Katie Greifeld']), { call: true, reason: 'call (new: Sundar Pichai)' });
  assert.deepEqual(decide('Michael Saylor', []), { call: true, reason: 'call (new: Michael Saylor)' });
  assert.deepEqual(decide('we asked saylor about it', []), { call: true, reason: 'call (new: Saylor)' });
});

test('named turns carry the name and role, unnamed turns are unchanged', () => {
  const body = '[01:02 S2] Rates are on hold.\n[01:10 S3] For now.\n[01:15] Music.';
  const speakers = new Map([['S2', { name: 'Guy Johnson', role: 'Bloomberg anchor' }], ['S5', { name: 'Anna Edwards', role: null }]]);
  assert.equal(relabel(body, speakers), '[01:02 S2 = Guy Johnson, Bloomberg anchor] Rates are on hold.\n[01:10 S3] For now.\n[01:15] Music.');
  assert.equal(relabel('[00:04 S5] Hello.', speakers), '[00:04 S5 = Anna Edwards] Hello.');
});

test('the speaker label is the turn holding the quote, or where a straddling quote starts', () => {
  const body = '[00:00 S1] Michael Saylor joins us now from the Strategy offices in Virginia.\n[00:04 S2] We bought more bitcoin this week.';
  assert.deepEqual(speakerFromQuote(body, 'We bought more bitcoin this week.'), { speaker: 'S2', offset: 4 });
  assert.deepEqual(speakerFromQuote(body, 'joins us now from the Strategy offices in Virginia. We bought more bitcoin'), { speaker: 'S1', offset: 0 });
  assert.equal(speakerFromQuote(body, 'nothing like this'), null);
});

// Same cases as web/lib/format.test.ts, so the two speakerFromQuote copies cannot drift.
test('speakerFromQuote matches the web helper on its cases', () => {
  const body = [
    '[00:00 S1] did, and Putin wants to take advantage there.',
    '[00:02 S2] Compared to the start of the war, Russia has   significantly increased missile attacks.',
    '[01:05 S3] We’re raising the target to $150,000 by year end.',
    '[02:10] Untagged line about ETF flows reaching $1 billion.',
  ].join('\n');
  assert.deepEqual(speakerFromQuote(body, 'russia has significantly INCREASED missile attacks'), { speaker: 'S2', offset: 2 });
  assert.deepEqual(speakerFromQuote(body, "we're raising the target to $150,000"), { speaker: 'S3', offset: 65 });
  assert.deepEqual(
    speakerFromQuote(body, "Compared to the start of the war, Russia has significantly increased missile attacks. We're raising"),
    { speaker: 'S2', offset: 2 },
  );
  assert.deepEqual(speakerFromQuote(body, 'ETF flows reaching $1 billion'), { speaker: null, offset: 130 });
  assert.equal(speakerFromQuote('plain body without tags', 'plain body'), null);
});

const meta = { model: 'fake', duration_ms: 100, usage: null, cost_usd: null, error: null };

async function freshDb() {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  await migrate(db);
  await db.query('truncate stream_speakers, stream_segments, stream_sessions, labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
  await db.query(`insert into sources values ('bloomberg-live', 'stream', 'https://www.youtube.com/watch?v=vid', 2)`);
  await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('p:michael-saylor', 'person', 'Michael Saylor')`);
  await db.query(`insert into entity_aliases values ('cg:bitcoin', 'Bitcoin', 'word_ci'), ('p:michael-saylor', 'Saylor', 'word_ci')`);
  const session: string = (await db.query(
    `insert into stream_sessions (source_id, video_id, started_at, status) values ('bloomberg-live', 'vid', '2026-12-04T14:00:00Z', 'live') returning id`,
  )).rows[0].id;
  return { db, session };
}

test('naming upserts grounded speakers, advances named_seq, and keeps a name an evidence-free rename would replace', async () => {
  const { db, session } = await freshDb();
  try {
    await db.query(
      `insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
       ($1, 1, 0, 5, 'Joining us now is Michael Saylor of Strategy.', 'S1'), ($1, 2, 5, 9, 'Thanks for having me.', 'S2'),
       ($1, 3, 9, 12, 'Glad you are here.', 'S1')`,
      [session],
    );
    const requests: ClaudeRequest[] = [];
    let reply: unknown = { speakers: [
      { label: 'S2', name: 'Michael Saylor', role: null, evidence: 'Joining us now is Michael Saylor' },
      { label: 'S1', name: 'Guy Johnson', role: 'Bloomberg anchor', evidence: 'Glad you are here.' },
    ] };
    const run = async (req: ClaudeRequest): Promise<ClaudeResult> => {
      requests.push(req);
      return { output: reply, meta };
    };

    const first = await nameSpeakers(db, session, run);
    assert.deepEqual(first.named.map((s) => [s.label, s.name, s.entity_id]), [['S2', 'Michael Saylor', 'p:michael-saylor']]);
    assert.deepEqual(first.dropped.map((s) => s.label), ['S1']);
    assert.equal(requests[0].user, [
      'Names already given:', '- none', '', 'Transcript:',
      '[00:00 S1] Joining us now is Michael Saylor of Strategy.', '[00:05 S2] Thanks for having me.', '[00:09 S1] Glad you are here.',
    ].join('\n'));
    assert.deepEqual((requests[0].schema as any).properties.speakers.items.properties.label.enum, ['S1', 'S2']);

    assert.equal((await nameSpeakers(db, session, run)).called, false);

    await db.query(`insert into stream_segments (session_id, seq, t0, t1, text, speaker) values ($1, 4, 12, 15, 'Jack Dorsey joins us later.', 'S2')`, [session]);
    reply = { speakers: [{ label: 'S2', name: 'Jack Dorsey', role: null, evidence: 'I am Jack Dorsey' }] };
    const second = await nameSpeakers(db, session, run);
    assert.deepEqual([second.called, second.named, second.dropped.length], [true, [], 1]);
    assert.match(requests[1].user, /^Names already given:\n- S2 = Michael Saylor\n/);

    assert.deepEqual(
      (await db.query('select label, name, role, entity_id, evidence from stream_speakers')).rows,
      [{ label: 'S2', name: 'Michael Saylor', role: null, entity_id: 'p:michael-saylor', evidence: 'Joining us now is Michael Saylor' }],
    );
    assert.deepEqual((await db.query('select named_seq::int from stream_sessions')).rows, [{ named_seq: 4 }]);
    assert.deepEqual(
      (await db.query(`select step, prompt_version, item_id from llm_calls order by id`)).rows,
      [{ step: 'speakers', prompt_version: 'speakers-v1', item_id: null }, { step: 'speakers', prompt_version: 'speakers-v1', item_id: null }],
    );
  } finally {
    await db.end();
  }
});

test('stripTitles drops leading titles but never the last word', () => {
  assert.equal(stripTitles('Dr. Lisa Cook'), 'Lisa Cook');
  assert.equal(stripTitles('Vice President Kamala Harris'), 'Kamala Harris');
  assert.equal(stripTitles('  Mr  Wong '), 'Wong');
  assert.equal(stripTitles('Prime'), 'Prime');
  assert.equal(stripTitles('Lisa Cook'), 'Lisa Cook');
});
