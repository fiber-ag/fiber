import type { Db } from './db/pool.ts';
import { loadAliases } from './registry.ts';
import { fetchFeed, itemId, type FeedItem } from './rss.ts';
import { buildMatcher, type Matcher } from './triage.ts';

export async function ingest(db: Db, sourceId: string, items: FeedItem[], match: Matcher) {
  let inserted = 0;
  let triagedIn = 0;
  for (const item of items) {
    const mentions = match(`${item.title}\n${item.body}`);
    const id = itemId(item.url);
    const client = await db.connect();
    try {
      await client.query('begin');
      const res = await client.query(
        `insert into items (id, source_id, url, title, body, published_at, triage)
         values ($1, $2, $3, $4, $5, $6, $7) on conflict (id) do nothing`,
        [id, sourceId, item.url, item.title, item.body, item.published_at, mentions.length ? 'in' : 'out'],
      );
      if (res.rowCount) {
        await client.query(
          `insert into item_mentions (item_id, entity_id, alias)
           select $1, * from unnest($2::text[], $3::text[])`,
          [id, mentions.map((m) => m.entity_id), mentions.map((m) => m.alias)],
        );
        inserted++;
        if (mentions.length) triagedIn++;
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
  }
  return { fetched: items.length, inserted, triagedIn };
}

export async function pollOnce(db: Db) {
  const match = buildMatcher(await loadAliases(db));
  const sources: { id: string; url: string }[] = (await db.query(`select id, url from sources where kind = 'rss' order by id`)).rows;
  if (sources.length === 0) console.log('no sources: run `fiber seed` first');
  await Promise.all(
    sources.map(async (s) => {
      try {
        const r = await ingest(db, s.id, await fetchFeed(s.url), match);
        console.log(`${s.id}: fetched ${r.fetched}, new ${r.inserted} (${r.triagedIn} in, ${r.inserted - r.triagedIn} out)`);
      } catch (err) {
        console.log(`${s.id}: failed: ${(err as Error).message}`);
      }
    }),
  );
}

export async function pollForever(db: Db, everyMs = 60_000) {
  for (;;) {
    console.log(`poll ${new Date().toISOString()}`);
    await pollOnce(db);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
