import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClaudeRequest, RunClaude } from '../src/llm.ts';
import { ARGUMENTS_PROMPT, argumentsMessage } from '../src/pipeline/arguments.ts';
import { buildArticleEpisodes, MAX_SPANS } from '../src/pipeline/episodes.ts';
import { loadEpisodeInput, pendingEpisodeCount, pipelineOnce } from '../src/pipeline/run.ts';
import { buildXEpisodes } from '../src/x/episodes.ts';
import { meta, withSchema } from './schema.ts';

test('posts become one episode per author with the author on every span', () => withSchema('x_episodes_basic', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2);
    insert into entities (id, type, name) values
      ('p:ann', 'person', 'Ann Lee'),
      ('p:bob', 'person', 'Bob Ray'),
      ('cg:bitcoin', 'asset', 'Bitcoin'),
      ('cg:solana', 'asset', 'Solana');
    insert into entity_aliases (entity_id, alias, mode) values
      ('cg:bitcoin', 'Bitcoin', 'word_ci'),
      ('cg:solana', 'SOL', 'word_ci');
    insert into items (id, source_id, url, title, body, published_at, triage, author_id) values
      ('ann-2', 'x', 'https://x.com/ann/status/2', 'Ann Lee on X', 'SOL fees are tiny today.', '2026-12-10T12:00:00Z', 'in', 'p:ann'),
      ('ann-1', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', 'Bitcoin breakout incoming.', '2026-12-10T10:00:00Z', 'in', 'p:ann'),
      ('ann-3', 'x', 'https://x.com/ann/status/3', 'Ann Lee on X', E'Bitcoin and SOL lead the cycle.\n\n(quoting https://x.com/other/status/9)', '2026-12-10T14:00:00Z', 'in', 'p:ann'),
      ('ann-out', 'x', 'https://x.com/ann/status/4', 'Ann Lee on X', 'Great coffee this morning.', '2026-12-10T15:00:00Z', 'out', 'p:ann'),
      ('bob-1', 'x', 'https://x.com/bob/status/1', 'Bob Ray on X', 'Bitcoin miners are holding.', '2026-12-10T11:00:00Z', 'in', 'p:bob');
  `);

  assert.deepEqual(await buildXEpisodes(db), { episodes: 2, spans: 4 });
  assert.deepEqual(await buildXEpisodes(db), { episodes: 0, spans: 0 }, 'rerun must not create duplicate episodes');

  const episodes = (await db.query(
    `select id::text, source_id, kind, title, url, published_at from episodes order by title`,
  )).rows;
  assert.equal(episodes.length, 2);
  assert.deepEqual(episodes.map((e) => ({ source_id: e.source_id, kind: e.kind, title: e.title, published_at: e.published_at.toISOString() })), [
    { source_id: 'x', kind: 'x', title: 'Ann Lee on X', published_at: '2026-12-10T10:00:00.000Z' },
    { source_id: 'x', kind: 'x', title: 'Bob Ray on X', published_at: '2026-12-10T11:00:00.000Z' },
  ]);

  const annEp = episodes[0];
  const bobEp = episodes[1];

  const annSpans = (await db.query(
    `select ord, text, char_start, char_end, said_at, person_id, person_evidence, person_confidence, item_id
     from spans where episode_id = $1 order by ord`,
    [annEp.id],
  )).rows;
  assert.equal(annSpans.length, 3);
  assert.deepEqual(annSpans.map((s) => s.ord), [0, 1, 2]);
  assert.deepEqual(annSpans.map((s) => s.item_id), ['ann-1', 'ann-2', 'ann-3']);
  assert.deepEqual(annSpans.map((s) => s.text), [
    'Bitcoin breakout incoming.',
    'SOL fees are tiny today.',
    'Bitcoin and SOL lead the cycle.\n\n(quoting https://x.com/other/status/9)',
  ]);
  assert.deepEqual(annSpans.map((s) => s.said_at.toISOString()), [
    '2026-12-10T10:00:00.000Z',
    '2026-12-10T12:00:00.000Z',
    '2026-12-10T14:00:00.000Z',
  ]);
  for (const s of annSpans) {
    assert.equal(s.person_id, 'p:ann');
    assert.equal(s.person_evidence, 'x post author');
    assert.equal(s.person_confidence, 1);
  }
  const annJoined = `${annEp.title}\n\n${annSpans.map((s) => s.text).join('\n\n')}`;
  for (const s of annSpans) {
    assert.equal(annJoined.slice(s.char_start, s.char_end), s.text);
  }

  const bobSpans = (await db.query(
    `select ord, text, char_start, char_end, said_at, person_id, person_evidence, person_confidence
     from spans where episode_id = $1 order by ord`,
    [bobEp.id],
  )).rows;
  assert.equal(bobSpans.length, 1);
  assert.equal(bobSpans[0].text, 'Bitcoin miners are holding.');
  assert.equal(bobSpans[0].said_at.toISOString(), '2026-12-10T11:00:00.000Z');
  assert.equal(bobSpans[0].person_id, 'p:bob');
  assert.equal(bobSpans[0].person_evidence, 'x post author');
  assert.equal(bobSpans[0].person_confidence, 1);
  const bobJoined = `${bobEp.title}\n\n${bobSpans[0].text}`;
  assert.equal(bobJoined.slice(bobSpans[0].char_start, bobSpans[0].char_end), bobSpans[0].text);

  const epItems = (await db.query(
    `select episode_id::text, array_agg(item_id order by item_id) as items from episode_items group by 1 order by 1`,
  )).rows;
  assert.deepEqual(epItems.find((r) => r.episode_id === annEp.id)?.items, ['ann-1', 'ann-2', 'ann-3']);
  assert.deepEqual(epItems.find((r) => r.episode_id === bobEp.id)?.items, ['bob-1']);

  const mentions = (await db.query(
    `select s.ord, array_agg(m.entity_id order by m.entity_id) as ids
     from spans s join span_mentions m on m.span_id = s.id
     where s.episode_id = $1 group by s.ord order by s.ord`,
    [annEp.id],
  )).rows;
  assert.deepEqual(mentions, [
    { ord: 0, ids: ['cg:bitcoin'] },
    { ord: 1, ids: ['cg:solana'] },
    { ord: 2, ids: ['cg:bitcoin', 'cg:solana'] },
  ]);
}));

test('more than 40 posts split into chunks', () => withSchema('x_episodes_chunks', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2);
    insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee'), ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
  `);
  for (let i = 1; i <= MAX_SPANS + 1; i++) {
    const ts = new Date(Date.UTC(2026, 11, 1, 0, i, 0));
    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, triage, author_id)
       values ($1, 'x', $2, 'Ann Lee on X', $3, $4, 'in', 'p:ann')`,
      [`p-${String(i).padStart(2, '0')}`, `https://x.com/ann/status/${i}`, `Bitcoin post #${i}.`, ts],
    );
  }

  assert.deepEqual(await buildXEpisodes(db), { episodes: 2, spans: MAX_SPANS + 1 });

  const chunks = (await db.query(
    `select e.id::text, e.title, e.published_at, count(s.id)::int as spans
     from episodes e join spans s on s.episode_id = e.id
     group by e.id order by e.published_at`,
  )).rows;
  assert.deepEqual(chunks.map((c) => c.spans), [40, 1]);
  assert.equal(chunks[0].published_at.toISOString(), '2026-12-01T00:01:00.000Z');
  assert.equal(chunks[1].published_at.toISOString(), '2026-12-01T00:41:00.000Z');

  for (const chunk of chunks) {
    const spans = (await db.query(`select ord, text, char_start, char_end from spans where episode_id = $1 order by ord`, [chunk.id])).rows;
    const joined = `${chunk.title}\n\n${spans.map((s) => s.text).join('\n\n')}`;
    for (const s of spans) {
      assert.equal(joined.slice(s.char_start, s.char_end), s.text);
    }
  }
}));

test('a 30-day-old post episode is still pending', () => withSchema('x_episodes_age', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values
      ('x', 'x', 'https://x.com', 2),
      ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee'), ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into items (id, source_id, url, title, body, published_at, triage, author_id) values
      ('x-old', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', 'Bitcoin hits 200k.', now() - interval '30 days', 'in', 'p:ann'),
      ('rss-old', 's-rss', 'https://example.com/old', 'Old news', 'Bitcoin ' || repeat('article body text ', 30), now() - interval '30 days', 'in', null);
  `);

  assert.deepEqual(await buildXEpisodes(db), { episodes: 1, spans: 1 });
  assert.deepEqual(await buildArticleEpisodes(db), { episodes: 1, spans: 2 });

  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, 7), 1, '30-day-old X episode is pending; 30-day-old article episode is cut off');
  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null), 2, 'without cutoff both episodes are pending');
}));

test('buildArticleEpisodes never picks up x items', () => withSchema('x_episodes_no_article', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values
      ('x', 'x', 'https://x.com', 2),
      ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee'), ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into items (id, source_id, url, title, body, published_at, triage, author_id) values
      ('x-long', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', 'Bitcoin ' || repeat('long thread commentary ', 30), now(), 'in', 'p:ann'),
      ('rss-1', 's-rss', 'https://example.com/1', 'News', 'Bitcoin ' || repeat('article body text ', 30), now(), 'in', null);
  `);

  assert.equal((await buildArticleEpisodes(db)).episodes, 1);
  assert.deepEqual((await db.query(`select source_id from episodes`)).rows, [{ source_id: 's-rss' }]);
  assert.deepEqual(await buildXEpisodes(db), { episodes: 1, spans: 1 });
}));

test('loadEpisodeInput, argumentsMessage, and pipelineOnce wire X posts with author as verified speaker', () => withSchema('x_episodes_pipeline', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2);
    insert into entities (id, type, name) values
      ('p:ann', 'person', 'Ann Lee'),
      ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into items (id, source_id, url, title, body, published_at, triage, author_id) values
      ('x1', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', 'Bitcoin will reach $200k by 2027.', now() - interval '30 days', 'in', 'p:ann');
  `);

  const seen: ClaudeRequest[] = [];
  const run: RunClaude = async (req) => {
    seen.push(req);
    return {
      output: {
        claims: [{
          key: 'c1',
          statement: 'Bitcoin will reach $200k by 2027',
          stance: { value: 'bullish', entity_id: 'cg:bitcoin' },
          certainty: 'likely',
          condition: null,
          target: 'price',
          prediction: {
            type: 'price',
            asset: 'cg:bitcoin',
            threshold: { direction: 'up', value: 200000, unit: 'usd' },
            target_time: '2027-12-31',
          },
          kind: 'prediction',
          about: ['cg:bitcoin'],
          evidence: [{
            span: 0,
            quote: 'Bitcoin will reach $200k by 2027.',
            attribution: 'primary',
            speaker: { entity_id: 'p:ann', name: 'Ann Lee', role: null },
          }],
        }],
        links: [],
        new_entities: [],
      },
      meta: meta(),
    };
  };

  const sum = await pipelineOnce(db, { run, streams: false, context: false, maxAgeDays: 7 });
  assert.equal(sum.episodes, 1);
  assert.equal(sum.calls, 1);
  assert.equal(sum.filed, 1);
  assert.equal(sum.dropped, 0);

  const epId = (await db.query(`select id::text from episodes`)).rows[0].id;
  const input = await loadEpisodeInput(db, epId);
  assert.deepEqual(input.episode.author, { id: 'p:ann', name: 'Ann Lee' });
  assert.equal(input.spans[0].person_id, 'p:ann');
  assert.ok(input.candidates.some((c) => c.id === 'p:ann'), 'author is included in candidates via span person_id');

  const msg = argumentsMessage(input);
  assert.ok(msg.includes('Author (X post): Ann Lee [p:ann]'));
  assert.equal(seen.length, 1);
  assert.ok(seen[0].user.includes('Author (X post): Ann Lee [p:ann]'));
  assert.ok(seen[0].user.includes('- p:ann | Ann Lee | person'));

  const plainMsg = argumentsMessage({ ...input, episode: { ...input.episode, author: null } });
  assert.ok(!plainMsg.includes('Author (X post):'));

  const edge = (await db.query(`select meta from edges where rel = 'evidenced_by'`)).rows[0].meta;
  assert.equal(edge.speaker_id, 'p:ann');
  assert.equal(edge.speaker_source, 'author');

  const pred = (await db.query(`select speaker_id, source_kind, counts from speaker_predictions`)).rows;
  assert.deepEqual(pred, [{ speaker_id: 'p:ann', source_kind: 'x', counts: true }]);
}));
