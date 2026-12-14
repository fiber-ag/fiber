import { transaction, type Db } from '../db/pool.ts';
import { MAX_SPANS } from '../pipeline/episodes.ts';
import { loadAliases } from '../registry.ts';
import { buildMatcher } from '../triage.ts';

type XPostRow = {
  id: string;
  source_id: string;
  url: string;
  body: string;
  published_at: Date | null;
  said_at: Date;
  author_id: string;
  author_name: string;
};

export async function buildXEpisodes(db: Db): Promise<{ episodes: number; spans: number }> {
  const rows: XPostRow[] = (await db.query(`
    select i.id, i.source_id, i.url, i.body, i.published_at,
           coalesce(i.published_at, i.ingested_at) as said_at,
           i.author_id, e.name as author_name
    from items i
    join sources s on s.id = i.source_id
    join entities e on e.id = i.author_id
    where i.triage = 'in'
      and i.story_of is null
      and i.stream_session_id is null
      and i.source_id = 'x'
      and s.kind = 'x'
      and not exists (select 1 from episode_items ei where ei.item_id = i.id)
    order by i.author_id asc, coalesce(i.published_at, i.ingested_at) asc, i.id asc`,
  )).rows;
  if (rows.length === 0) return { episodes: 0, spans: 0 };

  const match = buildMatcher(await loadAliases(db));
  const byAuthor = new Map<string, XPostRow[]>();
  for (const row of rows) {
    let list = byAuthor.get(row.author_id);
    if (!list) {
      list = [];
      byAuthor.set(row.author_id, list);
    }
    list.push(row);
  }

  let episodes = 0;
  let spans = 0;
  for (const [authorId, posts] of byAuthor) {
    for (let i = 0; i < posts.length; i += MAX_SPANS) {
      const chunk = posts.slice(i, i + MAX_SPANS);
      const first = chunk[0];
      const title = `${first.author_name} on X`;
      try {
        await transaction(db, async (tx) => {
          const { rows: [ep] } = await tx.query(
            `insert into episodes (source_id, kind, url, title, published_at)
             values ($1, 'x', $2, $3, $4) returning id`,
            [first.source_id, first.url, title, first.published_at ?? first.said_at],
          );
          const episodeId = ep.id;
          // Offsets index `${title}\n\n${posts joined by '\n\n'}`.
          let pos = title.length + 2;
          for (let ord = 0; ord < chunk.length; ord++) {
            const item = chunk[ord];
            const start = pos;
            const end = start + item.body.length;
            pos = end + 2;
            await tx.query('insert into episode_items (episode_id, item_id) values ($1, $2)', [episodeId, item.id]);
            const ins = await tx.query(
              `insert into spans (episode_id, ord, text, char_start, char_end, said_at, person_id, person_evidence, person_confidence, item_id)
               values ($1, $2, $3, $4, $5, $6, $7, 'x post author', 1, $8) returning id`,
              [episodeId, ord, item.body, start, end, item.said_at, item.author_id, item.id],
            );
            for (const m of match(item.body)) {
              await tx.query(
                'insert into span_mentions (span_id, entity_id, alias) values ($1, $2, $3)',
                [ins.rows[0].id, m.entity_id, m.alias],
              );
            }
          }
        });
        episodes++;
        spans += chunk.length;
      } catch (err) {
        // One bad author chunk must not stop the rest; its items stay without an episode so the next pass retries.
        console.error(`x episodes: ${authorId}: ${(err as Error).message}`);
      }
    }
  }
  return { episodes, spans };
}
