import { transaction, type Db } from '../db/pool.ts';
import { loadAliases } from '../registry.ts';
import { buildMatcher } from '../triage.ts';

export type Seg = { id: string; t0: number; t1: number; text: string; speaker: string | null };
export type TurnSpan = { text: string; t0: number; t1: number; voice_label: string | null; segIds: string[] };

const MAX_SPAN_CHARS = 600;

// A session that stopped, or that has sent nothing for 10 minutes while still saying `live`, is final:
// its open turn and its last window are flushed. Over a stream_sessions row aliased `s`.
export const FINAL_SQL = `(s.status in ('stopped', 'error')
  or coalesce((select max(g.created_at) from stream_segments g where g.session_id = s.id) < now() - interval '10 minutes', true))`;

// Speaker turns: consecutive segments of one voice (no voice counts as one voice), cut at a segment boundary
// before the text passes `maxChars`. The last turn may still grow, so it is kept back unless the session is final.
export function streamSpans(segs: Seg[], final: boolean, maxChars = MAX_SPAN_CHARS): TurnSpan[] {
  const spans: TurnSpan[] = [];
  let cur: TurnSpan | null = null;
  for (const g of segs) {
    const text = g.text.trim();
    if (cur && cur.voice_label === g.speaker && cur.text.length + 1 + text.length <= maxChars) {
      cur.text = `${cur.text} ${text}`.trim();
      cur.t1 = g.t1;
      cur.segIds.push(g.id);
      continue;
    }
    if (cur) spans.push(cur);
    cur = { text, t0: g.t0, t1: g.t1, voice_label: g.speaker, segIds: [g.id] };
  }
  if (cur && final) spans.push(cur);
  return spans;
}

const sourceName = (id: string) => id.split('-').map((p) => p[0].toUpperCase() + p.slice(1)).join(' ');

export async function buildStreamEpisodes(db: Db): Promise<{ episodes: number; spans: number }> {
  const match = buildMatcher(await loadAliases(db));
  const sessions = (await db.query(
    `select s.id, s.source_id, s.video_id, s.started_at, ${FINAL_SQL} as final,
            -- a video run is titled with its video; a live session with its source and start
            (select v.title from videos v where v.session_id = s.id and s.kind = 'video' limit 1) as video_title
     from stream_sessions s
     where s.started_at is not null
       -- a GPU-box video session is spanned once its upload is fetched, so a failed attempt never becomes an episode
       and (s.kind = 'live' or exists (select 1 from videos v where v.session_id = s.id))
       and exists (select 1 from stream_segments g where g.session_id = s.id and g.span_id is null)
     order by s.started_at`)).rows;

  // Window items poll writes after a session's last span still belong to its episode.
  await db.query(
    `insert into episode_items (episode_id, item_id)
     select e.id, i.id from items i join episodes e on e.kind = 'stream' and e.stream_session_id = i.stream_session_id::text
     where not exists (select 1 from episode_items ei where ei.item_id = i.id)
     on conflict (item_id) do nothing`);
  let episodes = 0;
  let spanCount = 0;
  for (const s of sessions) {
    try {
      const segs: Seg[] = (await db.query(
        `select id::text, t0, t1, text, speaker from stream_segments
         where session_id = $1 and span_id is null order by t0, seq, id`, [s.id])).rows;
      const turns = streamSpans(segs, s.final);
      const r = await transaction(db, async (tx) => {
        const ins = await tx.query(
          `insert into episodes (source_id, kind, url, title, published_at, stream_session_id)
           values ($1, 'stream', $2, $3, $4, $5)
           on conflict (stream_session_id) where kind = 'stream' do nothing returning id`,
          [s.source_id, `https://www.youtube.com/watch?v=${s.video_id}`,
           s.video_title ?? `${sourceName(s.source_id)} ${s.started_at.toISOString().slice(0, 16).replace('T', ' ')} UTC`, s.started_at, s.id]);
        const episodeId = ins.rows[0]?.id
          ?? (await tx.query(`select id from episodes where kind = 'stream' and stream_session_id = $1`, [s.id])).rows[0].id;
        await tx.query(
          `insert into episode_items (episode_id, item_id)
           select $1, i.id from items i where i.stream_session_id = $2 on conflict (item_id) do nothing`, [episodeId, s.id]);
        let ord: number = (await tx.query('select coalesce(max(ord) + 1, 0)::int as n from spans where episode_id = $1', [episodeId])).rows[0].n;
        for (const t of turns) {
          // ponytail: stream spans are addressed by t0/t1, so char offsets are within the span only.
          const span = await tx.query(
            `insert into spans (episode_id, ord, text, char_start, char_end, t0, t1, said_at, voice_label)
             values ($1, $2, $3, 0, $4, $5, $6, $7::timestamptz + make_interval(secs => $5), $8) returning id`,
            [episodeId, ord++, t.text, t.text.length, t.t0, t.t1, s.started_at, t.voice_label]);
          const spanId = span.rows[0].id;
          await tx.query('update stream_segments set span_id = $1 where id = any($2::bigint[])', [spanId, t.segIds]);
          for (const m of match(t.text)) {
            await tx.query('insert into span_mentions (span_id, entity_id, alias) values ($1, $2, $3)', [spanId, m.entity_id, m.alias]);
          }
        }
        return ins.rowCount ?? 0;
      });
      episodes += r;
      spanCount += turns.length;
    } catch (err) {
      // One bad session must not stop the rest; its segments stay unspanned and the next pass retries them.
      console.error(`streams: ${s.id}: ${(err as Error).message}`);
    }
  }
  return { episodes, spans: spanCount };
}
