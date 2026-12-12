import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAgent } from '../src/agent.ts';
import type { Db } from '../src/db/pool.ts';
import { undoRevision } from '../src/edits.ts';
import type { ClaudeRequest, RunClaude } from '../src/llm.ts';
import { computeMoves } from '../src/moves.ts';
import { X_PROMPT } from '../src/pipeline/arguments.ts';
import { argumentsAgent, loadEpisodeInput, pipelineOnce } from '../src/pipeline/run.ts';
import { loadAliases } from '../src/registry.ts';
import { discoverOnce } from '../src/topics/discover.ts';
import { listTopics, retractTopic } from '../src/topics/retract.ts';
import { buildMatcher } from '../src/triage.ts';
import { buildXEpisodes } from '../src/x/episodes.ts';
import { draftClaim, meta, withSchema } from './schema.ts';

const DAY = 86_400_000;
const NOW = new Date('2026-12-12T12:00:00Z');
const actor = { actor: 'human:test', reason: 'off-topic noise' };

const DEFAULT_HANDLES: Record<string, string> = {
  'p:alice': 'alicechen',
  'p:bob': 'bobray',
};

async function seedBase(db: Db) {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2);
    insert into entities (id, type, name, meta) values
      ('p:alice', 'person', 'Alice Chen', '{"follow": true, "x_handle": "AliceChen"}'::jsonb),
      ('p:bob', 'person', 'Bob Ray', '{"follow": true, "x_handle": "@bobray"}'::jsonb),
      ('cg:bitcoin', 'asset', 'Bitcoin', '{"coingecko_id": "bitcoin"}'::jsonb),
      ('t:rates', 'topic', 'Interest rates', '{"market": "rates"}'::jsonb);
    insert into x_accounts (handle, name, entity_id, origin) values
      ('alicechen', 'Alice Chen', 'p:alice', 'seed'),
      ('bobray', 'Bob Ray', 'p:bob', 'seed');
    insert into entity_aliases (entity_id, alias, mode) values
      ('cg:bitcoin', 'Bitcoin', 'word_ci'),
      ('t:rates', 'rate cut', 'word_ci');
  `);
}

async function addPost(
  db: Db,
  o: { id: string; authorId: string; body: string; daysAgo: number; triage?: 'in' | 'out'; now?: Date },
) {
  const base = o.now ?? NOW;
  const handle = DEFAULT_HANDLES[o.authorId] ?? o.authorId.replace(/^p:/, '');
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle)
     values ($1, 'x', $2, 'Author on X', $3, $4, $5, $6, $7)`,
    [
      o.id,
      `https://x.com/${handle}/status/${o.id}`,
      o.body,
      new Date(base.getTime() - o.daysAgo * DAY),
      o.triage ?? 'out',
      o.authorId,
      handle,
    ],
  );
}

async function addFillerPosts(db: Db, count = 18, now: Date = NOW) {
  for (let i = 1; i <= count; i++) {
    await addPost(db, {
      id: `filler-${i}`,
      authorId: i % 2 === 0 ? 'p:alice' : 'p:bob',
      body: `Unrelated daily market note number ${i} about lunch and weather.`,
      daysAgo: 1 + (i % 5),
      triage: 'out',
      now,
    });
  }
}

const yenProposalRun: RunClaude = async () => ({
  output: {
    topics: [
      {
        name: 'Yen carry trade',
        phrases: ['yen carry trade', 'carry trade unwinding'],
        posts: [1, 2],
        targets: ['coin:bitcoin', 'rates'],
      },
    ],
  },
  meta: meta(0.02),
});

async function seedDiscoveredTopic(db: Db) {
  await seedBase(db);
  await addPost(db, {
    id: 'x-alice-1',
    authorId: 'p:alice',
    body: 'The yen carry trade unwinding is pressuring global liquidity.',
    daysAgo: 2,
    triage: 'in',
  });
  await addPost(db, {
    id: 'x-bob-1',
    authorId: 'p:bob',
    body: 'BOJ hike signals point to more yen carry trade unwinding this week.',
    daysAgo: 1,
    triage: 'out',
  });
  await addFillerPosts(db);
  const discovered = await discoverOnce(db, { run: yenProposalRun, now: NOW });
  assert.deepEqual(discovered.created, ['t:yen-carry-trade']);
}

test('retract removes the topic from matching and claims', () =>
  withSchema('topics_retract_basic', async (db) => {
    await seedDiscoveredTopic(db);
    await db.query(`
      insert into claims (id, statement, certainty, first_said_at) values
        (1, 'Yen carry trade unwinding will pressure Bitcoin', 'likely', '2026-12-11T10:00:00Z'),
        (2, 'Carry trade unwinding accelerates', 'likely', '2026-12-11T11:00:00Z');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
        ('claim', '1', 'about', 'entity', 't:yen-carry-trade'),
        ('claim', '1', 'about', 'entity', 'cg:bitcoin'),
        ('claim', '2', 'about', 'entity', 't:yen-carry-trade');
    `);

    const beforeList = await listTopics(db);
    assert.deepEqual(beforeList, [
      {
        id: 't:yen-carry-trade',
        name: 'Yen carry trade',
        at: NOW.toISOString(),
        authors: 2,
        phrases: ['carry trade unwinding', 'yen carry trade'],
        targets: ['coin:bitcoin', 'rates'],
        status: 'live',
      },
    ]);

    const { revisionId } = await retractTopic(db, 't:yen-carry-trade', actor);
    assert.ok(revisionId);

    const aliases = (
      await db.query(`select alias from entity_aliases where entity_id = 't:yen-carry-trade'`)
    ).rows;
    assert.deepEqual(aliases, [], 'entity aliases are deleted');

    const matcher = buildMatcher(await loadAliases(db));
    assert.deepEqual(matcher('The yen carry trade unwinding continues'), [], 'topic no longer matches');

    const activeTopicEdges = (
      await db.query(
        `select id from edges where rel = 'about' and dst_kind = 'entity' and dst_id = 't:yen-carry-trade' and retracted_at is null`,
      )
    ).rows;
    assert.deepEqual(activeTopicEdges, [], 'all live about edges to the topic are retracted');

    const activeBtcEdges = (
      await db.query(
        `select id from edges where rel = 'about' and dst_kind = 'entity' and dst_id = 'cg:bitcoin' and retracted_at is null`,
      )
    ).rows;
    assert.equal(activeBtcEdges.length, 1, 'other about edges are untouched');

    const entity = (
      await db.query(`select meta from entities where id = 't:yen-carry-trade'`)
    ).rows[0];
    assert.equal(entity.meta.status, 'retracted');
    assert.deepEqual(entity.meta.retracted_phrases, ['carry trade unwinding', 'yen carry trade']);
    assert.equal(entity.meta.market, 'yen-carry-trade');
    assert.deepEqual(entity.meta.targets, ['coin:bitcoin', 'rates']);
    assert.ok(entity.meta.discovered, 'discovered metadata is preserved');

    const rev = (await db.query(`select * from revisions where id = $1`, [revisionId])).rows[0];
    assert.equal(rev.edit, 'retract_topic');
    assert.equal(rev.target_table, 'entities');
    assert.equal(rev.target_id, 't:yen-carry-trade');
    assert.equal(rev.actor, actor.actor);
    assert.equal(rev.reason, actor.reason);
    assert.deepEqual(rev.before.phrases, ['carry trade unwinding', 'yen carry trade']);
    assert.equal(rev.before.edges.length, 2);

    const afterList = await listTopics(db);
    assert.equal(afterList.length, 1);
    assert.equal(afterList[0].status, 'retracted');
    assert.deepEqual(afterList[0].phrases, ['carry trade unwinding', 'yen carry trade']);

    await assert.rejects(
      () => retractTopic(db, 't:yen-carry-trade', actor),
      /already retracted/,
    );
  }));

test('a retracted topic is blocked from discovery', () =>
  withSchema('topics_retract_blocked', async (db) => {
    await seedDiscoveredTopic(db);
    await retractTopic(db, 't:yen-carry-trade', actor);

    const run: RunClaude = async () => ({
      output: {
        topics: [
          {
            name: 'Yen carry trade',
            phrases: ['yen carry trade', 'global liquidity'],
            posts: [1, 2],
            targets: ['rates'],
          },
          {
            name: 'BOJ funding shift',
            phrases: ['yen carry trade', 'global liquidity'],
            posts: [1, 2],
            targets: ['rates'],
          },
        ],
      },
      meta: meta(0.01),
    });

    const res = await discoverOnce(db, { run, now: NOW });
    assert.deepEqual(res.created, []);
    assert.equal(res.refused.length, 2);
    assert.match(res.refused[0].reason, /retracted/i);
    assert.match(res.refused[1].reason, /fewer than 2/i);
  }));

test('undo restores the topic', () =>
  withSchema('topics_retract_undo', async (db) => {
    await seedDiscoveredTopic(db);
    await db.query(`
      insert into episodes (id, source_id, kind, url, title, published_at) values
        (1, 'x', 'article', 'https://x.com/alice/status/1', 'Alice on X', '2026-12-11T10:00:00Z');
      insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values
        (1, 1, 0, 'yen carry trade unwinding', 0, 25, '2026-12-11T10:00:00Z');
      insert into claims (id, statement, certainty, first_said_at) values
        (1, 'Live claim about yen carry', 'likely', '2026-12-11T10:00:00Z'),
        (2, 'Old retracted link claim', 'likely', '2026-12-11T11:00:00Z');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id, retracted_at) values
        ('claim', '1', 'about', 'entity', 't:yen-carry-trade', null),
        ('claim', '1', 'evidenced_by', 'span', '1', null),
        ('claim', '2', 'about', 'entity', 't:yen-carry-trade', '2026-12-11T12:00:00Z');
    `);

    const start = Date.parse('2026-12-11T10:00:00Z');
    const end = Date.parse('2026-12-11T11:00:00Z');
    const moveNow = Date.parse('2026-12-11T11:15:00Z');
    const recentFrom = moveNow / 1000 - 86_400 + 600;
    const cached = async (key: string, payload: unknown, at = new Date()) => {
      await db.query(
        'insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, $3)',
        [key, JSON.stringify(payload), at],
      );
    };
    for (const [coin, price] of [['bitcoin', 100], ['solana', 50], ['ethereum', 200]] as const) {
      await cached(`/coins/${coin}/market_chart/range?vs_currency=usd&from=${recentFrom}&to=${moveNow / 1000}`, {
        prices: [[start, price], [end, 110]],
      });
    }
    for (const [at, cap] of [[start, 1000], [end, 1200]] as const) {
      await cached(
        '/coins/categories:' + at,
        [{ id: 'solana-ecosystem', market_cap: cap, updated_at: new Date(at) }],
        new Date(at),
      );
    }
    await cached('/coins/categories:' + moveNow, [], new Date(moveNow));

    const { revisionId } = await retractTopic(db, 't:yen-carry-trade', actor);
    assert.equal((await computeMoves(db, moveNow)).saved, 0, 'retracted topic produces no moves');

    const undo = await undoRevision(db, revisionId, { actor: 'human:test', reason: 'mistake' });
    assert.ok(undo.revisionId);

    const entity = (
      await db.query(`select meta from entities where id = 't:yen-carry-trade'`)
    ).rows[0];
    assert.equal(entity.meta.status, 'live');
    assert.equal('retracted_phrases' in entity.meta, false, 'retracted_phrases removed on undo');

    const aliases = (
      await db.query(
        `select alias, mode from entity_aliases where entity_id = 't:yen-carry-trade' order by alias`,
      )
    ).rows;
    assert.deepEqual(aliases, [
      { alias: 'carry trade unwinding', mode: 'word_ci' },
      { alias: 'yen carry trade', mode: 'word_ci' },
    ]);

    const activeAbout = (
      await db.query(
        `select src_id from edges where rel = 'about' and dst_kind = 'entity' and dst_id = 't:yen-carry-trade' and retracted_at is null order by src_id`,
      )
    ).rows;
    assert.deepEqual(activeAbout, [{ src_id: '1' }], 'only edges retracted by retract_topic are restored');

    assert.equal((await computeMoves(db, moveNow)).saved, 3, 'undo restores moves on the topic targets');

    const origRev = (await db.query(`select undone_at from revisions where id = $1`, [revisionId])).rows[0];
    assert.ok(origRev.undone_at, 'retract_topic revision is marked undone');
  }));

test('retract refuses a hand-written topic', () =>
  withSchema('topics_retract_refuses_handwritten', async (db) => {
    await seedBase(db);
    await assert.rejects(
      () => retractTopic(db, 't:rates', actor),
      /retract: t:rates is not a discovered topic/,
    );
    await assert.rejects(
      () => retractTopic(db, 't:missing', actor),
      /retract: t:missing is not a discovered topic/,
    );
    await assert.rejects(
      () => retractTopic(db, 'cg:bitcoin', actor),
      /retract: cg:bitcoin is not a discovered topic/,
    );
    const revCount = (await db.query(`select count(*)::int as n from revisions`)).rows[0].n;
    assert.equal(revCount, 0);
  }));

test('discovery runs at most once a day from the pipeline', () =>
  withSchema('topics_pipeline_throttle', async (db) => {
    const now = new Date();
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 2,
      triage: 'out',
      now,
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'BOJ hike signals point to more yen carry trade unwinding this week.',
      daysAgo: 1,
      triage: 'out',
      now,
    });
    await addFillerPosts(db, 18, now);

    let topicCalls = 0;
    const run: RunClaude = async (req: ClaudeRequest) => {
      const props = (req.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ('topics' in props) {
        topicCalls++;
        return {
          output: {
            topics: [
              {
                name: 'Yen carry trade',
                phrases: ['yen carry trade', 'carry trade unwinding'],
                posts: [1, 2],
                targets: ['coin:bitcoin', 'rates'],
              },
            ],
          },
          meta: meta(0.02),
        };
      }
      if ('extract' in props) {
        return { output: { extract: false, reason: 'no' }, meta: meta(0.001) };
      }
      return { output: { claims: [], links: [], new_entities: [] }, meta: meta(0.01) };
    };

    const first = await pipelineOnce(db, { run, streams: false, context: false });
    const second = await pipelineOnce(db, { run, streams: false, context: false });

    assert.equal(topicCalls, 1, 'second pipelineOnce within 24h skips discovery');
    const calls = (
      await db.query(`select id, error from llm_calls where step = 'topics'`)
    ).rows;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].error, null);

    // Discovery ran before buildXEpisodes, so the two re-read X posts became episodes in the first pass.
    assert.equal(first.episodes, 2);
    assert.equal(second.episodes, 0);
    assert.ok(first.cost_usd >= 0.02, 'pipeline cost includes discovery cost');

    // Backdating the topics call past 24 hours allows discovery to run again.
    await db.query(`update llm_calls set created_at = now() - interval '25 hours' where step = 'topics'`);
    await pipelineOnce(db, { run, streams: false, context: false });
    assert.equal(topicCalls, 2);
  }));

test('a discovery failure is logged and does not stop the pipeline', () =>
  withSchema('topics_pipeline_failure', async (db) => {
    const now = new Date();
    await seedBase(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
      insert into items (id, source_id, url, title, body, published_at, triage) values
        ('rss-1', 's-rss', 'https://example.com/1', 'Bitcoin update', 'Bitcoin ' || repeat('institutional flows rose sharply across desks. ', 8), now() - interval '1 hour', 'in');
    `);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 1,
      triage: 'out',
      now,
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'BOJ hike signals point to more yen carry trade unwinding this week.',
      daysAgo: 1,
      triage: 'out',
      now,
    });

    const run: RunClaude = async (req: ClaudeRequest) => {
      const props = (req.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ('topics' in props) {
        throw new Error('simulated discovery outage');
      }
      if ('extract' in props) {
        return { output: { extract: false, reason: 'no' }, meta: meta(0.001) };
      }
      return { output: { claims: [], links: [], new_entities: [] }, meta: meta(0.01) };
    };

    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    try {
      const sum = await pipelineOnce(db, { run, streams: false, context: false });
      assert.equal(sum.episodes, 1, 'article episode still built');
      assert.equal(sum.calls, 1, 'article episode still argued');
      assert.equal(sum.errors, 0, 'arguments step succeeded');
    } finally {
      console.error = origError;
    }
    assert.ok(
      errors.some((line) => line.includes('simulated discovery outage')),
      `expected discovery error to be logged, got: ${JSON.stringify(errors)}`,
    );
  }));

test('a failing discovery call waits an hour before retrying', () =>
  withSchema('topics_pipeline_failure_backoff', async (db) => {
    const now = new Date();
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 1,
      triage: 'out',
      now,
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'BOJ hike signals point to more yen carry trade unwinding this week.',
      daysAgo: 1,
      triage: 'out',
      now,
    });

    let topicCalls = 0;
    const run: RunClaude = async (req: ClaudeRequest) => {
      const props = (req.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ('topics' in props) {
        topicCalls++;
        return { output: null, meta: { ...meta(0.01), error: 'rate limit' } };
      }
      if ('extract' in props) return { output: { extract: false, reason: 'no' }, meta: meta(0.001) };
      return { output: { claims: [], links: [], new_entities: [] }, meta: meta(0.01) };
    };

    await pipelineOnce(db, { run, streams: false, context: false });
    await pipelineOnce(db, { run, streams: false, context: false });
    assert.equal(topicCalls, 1, 'second pipelineOnce within 1h skips after a failing discovery call');

    await db.query(`update llm_calls set created_at = now() - interval '2 hours' where step = 'topics'`);
    await pipelineOnce(db, { run, streams: false, context: false });
    assert.equal(topicCalls, 2, 'discovery retries once the failed call is older than 1h');
  }));

test('a retracted topic is never an arguments candidate again (I1)', () =>
  withSchema('topics_retract_not_candidate', async (db) => {
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 2,
      triage: 'in',
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'Bitcoin drops as yen carry trade unwinding accelerates across funding markets this week.',
      daysAgo: 1,
      triage: 'out',
    });
    await addFillerPosts(db);

    const discovered = await discoverOnce(db, { run: yenProposalRun, now: NOW });
    assert.deepEqual(discovered.created, ['t:yen-carry-trade']);

    // Build episodes while the topic is still live so both item_mentions and span_mentions reference it.
    await buildXEpisodes(db);
    await retractTopic(db, 't:yen-carry-trade', actor);

    const bobEp = (
      await db.query<{ episode_id: string }>(
        `select episode_id::text from episode_items where item_id = 'x-bob-1'`,
      )
    ).rows[0];
    assert.ok(bobEp, 'episode for x-bob-1 exists');

    // Historical mentions still exist on the item and span, which is what candidatesSql must filter out.
    const itemMention = (
      await db.query(
        `select 1 from item_mentions where item_id = 'x-bob-1' and entity_id = 't:yen-carry-trade'`,
      )
    ).rowCount;
    assert.equal(itemMention, 1);

    const input = await loadEpisodeInput(db, bobEp.episode_id);
    assert.equal(
      input.candidates.some((c) => c.id === 't:yen-carry-trade'),
      false,
      'retracted topic must not be in episode candidates',
    );
    assert.equal(
      input.candidates.some((c) => c.id === 'cg:bitcoin'),
      true,
      'live mentioned entity stays in candidates',
    );

    let seenUser = '';
    const run: RunClaude = async (req) => {
      seenUser = req.user;
      return {
        output: {
          claims: [
            {
              ...draftClaim(
                'c1',
                'cg:bitcoin',
                0,
                'Bitcoin drops as yen carry trade unwinding accelerates',
                'p:bob',
              ),
              about: ['t:yen-carry-trade', 'cg:bitcoin'],
              kind: 'fact',
            },
            {
              ...draftClaim(
                'c2',
                't:yen-carry-trade',
                0,
                'yen carry trade unwinding accelerates',
                'p:bob',
              ),
              kind: 'fact',
            },
          ],
          links: [],
          new_entities: [],
        },
        meta: meta(0.01),
      };
    };

    const agent = await argumentsAgent(X_PROMPT);
    const res = await runAgent(db, agent, { kind: 'episode', id: bobEp.episode_id }, input, run);
    assert.equal(res.error, null);
    assert.ok(!seenUser.includes('t:yen-carry-trade'), 'retracted topic is absent from agent message');

    const liveTopicEdges = (
      await db.query(
        `select id from edges where rel = 'about' and dst_kind = 'entity' and dst_id = 't:yen-carry-trade' and retracted_at is null`,
      )
    ).rows;
    assert.deepEqual(liveTopicEdges, [], 'no live about edge to the retracted topic appears');

    const liveBtcEdges = (
      await db.query(
        `select id from edges where rel = 'about' and dst_kind = 'entity' and dst_id = 'cg:bitcoin' and retracted_at is null`,
      )
    ).rows;
    assert.equal(liveBtcEdges.length, 1, 'live about edge to cg:bitcoin is still created');
  }));

test('pipeline skips discovery after 3 topics calls in the last 24 hours', () =>
  withSchema('topics_pipeline_failure_cap', async (db) => {
    const now = new Date();
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 1,
      triage: 'out',
      now,
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'BOJ hike signals point to more yen carry trade unwinding this week.',
      daysAgo: 1,
      triage: 'out',
      now,
    });

    let topicCalls = 0;
    const run: RunClaude = async (req: ClaudeRequest) => {
      const props = (req.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ('topics' in props) {
        topicCalls++;
        return { output: null, meta: { ...meta(0.01), error: 'rate limit' } };
      }
      if ('extract' in props) return { output: { extract: false, reason: 'no' }, meta: meta(0.001) };
      return { output: { claims: [], links: [], new_entities: [] }, meta: meta(0.01) };
    };

    for (const hoursAgo of [6, 4, 2]) {
      await pipelineOnce(db, { run, streams: false, context: false });
      await db.query(
        `update llm_calls
         set created_at = now() - make_interval(hours => $1)
         where id = (select max(id) from llm_calls where step = 'topics')`,
        [hoursAgo],
      );
    }
    assert.equal(topicCalls, 3);

    // All 3 failed calls are older than 1h, but 3 calls in the last 24h hits the cap.
    await pipelineOnce(db, { run, streams: false, context: false });
    assert.equal(topicCalls, 3, '4th pipelineOnce within 24h is skipped after 3 calls');

    // Once the oldest call falls outside the 24h window, only 2 remain so discovery can run again.
    await db.query(
      `update llm_calls
       set created_at = now() - interval '25 hours'
       where id = (select min(id) from llm_calls where step = 'topics')`,
    );
    await pipelineOnce(db, { run, streams: false, context: false });
    assert.equal(topicCalls, 4, 'discovery resumes once fewer than 3 calls remain in the last 24h');
  }));
