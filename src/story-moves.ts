import type { Db } from './db/pool.ts';
import { benchmarkFor } from './move-math.ts';
import { benchmarkMove, loadPriceAssets, makeObserved, priceSource, sourceMove, type PriceMove } from './moves.ts';
import { TRADABLE_SQL } from './registry.ts';

const MIN_CLAIMS = 3;
const MAX_TARGETS = 5;

const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function storyTargets(
  entities: { id: string; type: string; meta: Record<string, unknown> }[],
): { target: string; label: string | null }[] {
  const seen = new Set<string>();
  const out: { target: string; label: string | null }[] = [];
  for (const e of entities) {
    const meta = e.meta ?? {};
    let entry: { target: string; label: string | null } | null = null;
    if (e.type === 'asset') {
      const id = nonEmpty(meta.coingecko_id);
      if (id) entry = { target: `coin:${id}`, label: null };
    } else if (e.type === 'org') {
      const stockId = nonEmpty(meta.coingecko_stock_id);
      if (stockId) {
        const ticker = nonEmpty(meta.us_ticker) ?? e.id.replace(/^[^:]+:/, '');
        entry = { target: `coin:${stockId}`, label: `${ticker} via tokenized stock` };
      }
    }
    if (!entry || seen.has(entry.target)) continue;
    seen.add(entry.target);
    out.push(entry);
  }
  return out;
}

export async function computeStoryMoves(db: Db, now = Date.now()): Promise<{ stories: number; moves: number }> {
  const { rows: stories } = await db.query<{ id: string; opened_at: Date }>(
    `select s.id::text, s.opened_at
     from stories s
     join edges m on m.src_kind = 'claim' and m.rel = 'in_story' and m.dst_kind = 'story'
       and m.dst_id = s.id::text and m.retracted_at is null
     join claims c on c.id::text = m.src_id and c.status = 'live'
     where s.status = 'open'
     group by s.id
     having count(distinct c.id) >= $1
     order by s.id`,
    [MIN_CLAIMS],
  );
  if (!stories.length) return { stories: 0, moves: 0 };

  const assets = await loadPriceAssets(db);
  const observed = makeObserved('story-moves');
  const computedAt = new Date(now);
  let moves = 0;

  for (const story of stories) {
    const start = story.opened_at.getTime();
    if (!Number.isFinite(start) || start >= now) continue;

    const { rows: entities } = await db.query<{ id: string; type: string; meta: Record<string, unknown> }>(
      `select e.id, e.type, e.meta
       from edges m
       join claims c on c.id::text = m.src_id and c.status = 'live'
       join edges a on a.src_kind = 'claim' and a.src_id = c.id::text and a.rel = 'about'
         and a.dst_kind = 'entity' and a.retracted_at is null
       join entities e on e.id = a.dst_id
       where m.src_kind = 'claim' and m.rel = 'in_story' and m.dst_kind = 'story'
         and m.dst_id = $1 and m.retracted_at is null and ${TRADABLE_SQL}
       group by e.id
       order by count(distinct c.id) desc, e.id`,
      [story.id],
    );
    const targets = storyTargets(entities).slice(0, MAX_TARGETS);
    await db.query(`delete from story_moves where story_id = $1::bigint and target <> all($2::text[])`, [story.id, targets.map((t) => t.target)]);
    if (!targets.length) continue;

    const benchmarks = new Map<string, PriceMove | null>();
    for (const { target, label } of targets) {
      const source = priceSource(target, assets);
      const move = await observed(target, () => sourceMove(db, source, start, now, now));
      if (!move) continue;

      const benchmarkId = benchmarkFor(target, source.hasSolanaMint);
      if (!benchmarks.has(benchmarkId)) {
        benchmarks.set(benchmarkId, await benchmarkMove(db, benchmarkId, assets, start, now, now, observed));
      }
      const benchmark = benchmarks.get(benchmarkId);
      if (!benchmark) continue;

      await db.query(
        `insert into story_moves (story_id, target, start_price, end_price, pct_move, benchmark, benchmark_pct, data_source, label, computed_at)
         values ($1::bigint, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict (story_id, target) do update set
           start_price = excluded.start_price,
           end_price = excluded.end_price,
           pct_move = excluded.pct_move,
           benchmark = excluded.benchmark,
           benchmark_pct = excluded.benchmark_pct,
           data_source = excluded.data_source,
           label = excluded.label,
           computed_at = excluded.computed_at`,
        [story.id, target, move.startPrice, move.endPrice, move.pct, benchmarkId, benchmark.pct, source.dataSource, label, computedAt],
      );
      moves++;
    }
  }
  return { stories: stories.length, moves };
}
