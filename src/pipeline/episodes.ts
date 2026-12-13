import { transaction, type Db } from '../db/pool.ts';
import { loadAliases } from '../registry.ts';
import { buildMatcher } from '../triage.ts';

export type SpanText = { ord: number; text: string; char_start: number; char_end: number };

export const MAX_SPANS = 40;
const MAX_SPAN_CHARS = 600;
export const MIN_ARTICLE_CHARS = 300;

// True when episode `ep` was built from a bare rss/coingecko headline: what it holds is measured, not the item's
// text today, because a later full-text fetch never rebuilds an episode.
// case, not and: Postgres may run the span sum first, and a stream episode has hundreds of spans to add up.
export const SHORT_EPISODE_SQL = (ep: string) => `(case
  when exists (select 1 from episode_items ei join items it on it.id = ei.item_id join sources so on so.id = it.source_id
               where ei.episode_id = ${ep} and so.kind in ('rss', 'coingecko'))
  then (select coalesce(sum(length(x.text)), 0) from spans x where x.episode_id = ${ep}) < ${MIN_ARTICLE_CHARS}
  else false end)`;

// Offsets index `${title}\n\n${text}`, the string later stages ground quotes against.
export function articleSpans(title: string, text: string): SpanText[] {
  const spans: SpanText[] = [];
  const push = (t: string, start: number) => {
    if (t) spans.push({ ord: spans.length, text: t, char_start: start, char_end: start + t.length });
  };
  push(title, 0);
  const base = title.length + 2;
  let pos = 0;
  for (const para of text.split(/(\n\s*\n)/)) {
    const start = base + pos;
    pos += para.length;
    let rest = para.trimStart();
    let at = start + (para.length - rest.length);
    rest = rest.trimEnd();
    while (rest.length > MAX_SPAN_CHARS) {
      const window = rest.slice(0, MAX_SPAN_CHARS);
      const cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '));
      const end = cut > 0 ? cut + 1 : MAX_SPAN_CHARS;
      push(rest.slice(0, end), at);
      const next = rest.slice(end).trimStart();
      at += rest.length - next.length;
      rest = next;
    }
    push(rest, at);
  }
  // ponytail: ceiling is MAX_SPANS spans per article, so long reports lose their tail; raise the cap or window the episode if eval shows missed claims.
  return spans.slice(0, MAX_SPANS);
}

export async function buildArticleEpisodes(db: Db, opts: { limit?: number | null; maxAgeDays?: number | null } = {}): Promise<{ episodes: number; spans: number }> {
  const match = buildMatcher(await loadAliases(db));
  const items = (await db.query(`
    select i.id, i.source_id, i.url, i.title, coalesce(i.article_text, i.body) as text,
           i.published_at, coalesce(i.published_at, i.ingested_at) as said_at
    from items i join sources s on s.id = i.source_id
    where i.triage = 'in' and i.story_of is null and i.stream_session_id is null
      and s.kind in ('rss', 'coingecko', 'telegram')
      and not exists (select 1 from videos v where v.source_id = s.id)
      and (s.kind not in ('rss', 'coingecko') or length(coalesce(i.article_text, i.body)) >= $3)
      and not exists (select 1 from episode_items ei where ei.item_id = i.id)
      and ($2::int is null or coalesce(i.published_at, i.ingested_at) > now() - make_interval(days => $2::int))
    order by i.ingested_at desc, i.id desc
    limit $1`, [opts.limit ?? null, opts.maxAgeDays ?? null, MIN_ARTICLE_CHARS])).rows;

  let built = 0;
  let spanCount = 0;
  for (const item of items) {
    try {
      const spans = articleSpans(item.title, item.text);
      await transaction(db, async (tx) => {
        const { rows } = await tx.query(
          `insert into episodes (source_id, kind, url, title, published_at) values ($1, 'article', $2, $3, $4) returning id`,
          [item.source_id, item.url, item.title, item.published_at]);
        const episodeId = rows[0].id;
        await tx.query('insert into episode_items (episode_id, item_id) values ($1, $2)', [episodeId, item.id]);
        for (const s of spans) {
          const ins = await tx.query(
            `insert into spans (episode_id, ord, text, char_start, char_end, said_at) values ($1, $2, $3, $4, $5, $6) returning id`,
            [episodeId, s.ord, s.text, s.char_start, s.char_end, item.said_at]);
          for (const m of match(s.text)) {
            await tx.query('insert into span_mentions (span_id, entity_id, alias) values ($1, $2, $3)', [ins.rows[0].id, m.entity_id, m.alias]);
          }
        }
      });
      spanCount += spans.length;
      built++;
    } catch (err) {
      // One bad article must not stop the rest; it has no episode, so the next pass tries it again.
      console.error(`episodes: ${item.id}: ${(err as Error).message}`);
    }
  }
  return { episodes: built, spans: spanCount };
}
