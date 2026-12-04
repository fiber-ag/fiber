// Copies the most recent triaged-in items (at most PER per source) from the live database into fiber_test, with
// their entities and sources, so the full extract pipeline can run end to end without writing to fiber.
// Usage: node eval/seed-test.ts [N] [PER]   (reads DATABASE_URL, writes TEST_DATABASE_URL)
import { readFile } from 'node:fs/promises';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';

const n = Number(process.argv[2] ?? 40);
const per = Number(process.argv[3] ?? 6);
const live = makePool();
const test = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber_test');
try {
  await migrate(test);
  await test.query(`truncate stream_speakers, stream_segments, stream_sessions, labels, signal_entities, signals, llm_calls,
                    item_mentions, items, entity_aliases, entities, sources cascade`);
  const items = (await live.query(
    `select id, source_id, url, title, body, published_at, ingested_at, triage from (
       select i.*, row_number() over (partition by i.source_id order by i.ingested_at desc) as k
       from items i join sources s on s.id = i.source_id where i.triage = 'in' and s.kind in ('rss', 'stream')) x
     where k <= $2 order by ingested_at desc limit $1`,
    [n, per],
  )).rows;
  const ids = items.map((i) => i.id);
  const mentions = (await live.query('select item_id, entity_id, alias from item_mentions where item_id = any($1)', [ids])).rows;
  const entities = (await live.query(
    `select id, type, name, meta from entities where id = any($1) or id in (select about from sources where about is not null)`,
    [[...new Set(mentions.map((m) => m.entity_id))]],
  )).rows;
  const policy = new Map((JSON.parse(await readFile(new URL('../registry/sources.json', import.meta.url), 'utf8')) as { id: string; extract?: string }[])
    .map((s) => [s.id, s.extract ?? 'always']));
  const sources = (await live.query(`select id, kind, url, tier, about from sources where kind in ('rss', 'stream')`)).rows;
  for (const e of entities) await test.query('insert into entities (id, type, name, meta) values ($1, $2, $3, $4)', [e.id, e.type, e.name, e.meta]);
  for (const s of sources) {
    await test.query('insert into sources (id, kind, url, tier, about, extract) values ($1, $2, $3, $4, $5, $6)',
      [s.id, s.kind, s.url, s.tier, s.about, policy.get(s.id) ?? 'always']);
  }
  for (const i of items) {
    await test.query(
      'insert into items (id, source_id, url, title, body, published_at, ingested_at, triage) values ($1, $2, $3, $4, $5, $6, $7, $8)',
      [i.id, i.source_id, i.url, i.title, i.body, i.published_at, i.ingested_at, i.triage],
    );
  }
  for (const m of mentions) await test.query('insert into item_mentions values ($1, $2, $3)', [m.item_id, m.entity_id, m.alias]);
  const by = Object.entries(Object.groupBy(items, (i) => i.source_id)).map(([s, v]) => `${s} ${v!.length}`).join(', ');
  console.log(`fiber_test: ${items.length} items (${by}), ${entities.length} entities, ${sources.length} sources`);
} finally {
  await live.end();
  await test.end();
}
