// Pipeline performance metrics as Markdown tables: LLM call latency per step, claim latency through the
// pipeline, and pass phases from logs/pipeline.log. These are the numbers in the README's Performance section.
// Usage: node --env-file=.env scripts/metrics.ts [days=7]      on prod: pnpm ssh node --env-file=.env scripts/metrics.ts
import { existsSync, readFileSync } from 'node:fs';
import { makePool } from '../src/db/pool.ts';

const days = Number(process.argv[2] ?? 7);
const db = makePool();

const pct = (col: string) =>
  ['0.5', '0.9', '0.95', '0.99'].map((p) => `round((percentile_cont(${p}) within group (order by ${col}))::numeric, 1)`).join(', ');

function table(title: string, head: string[], rows: unknown[][]) {
  console.log(`\n${title}\n\n| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|`);
  for (const r of rows) console.log(`| ${r.map((v) => v ?? '').join(' | ')} |`);
}

const llm = await db.query({ rowMode: 'array', text:
  `select step, count(*), ${pct('duration_ms / 1000.0')}, round(max(duration_ms) / 1000.0, 1),
          round(100.0 * count(error) / count(*), 1), round(sum((usage->>'cost_usd')::numeric), 2)
   from llm_calls where created_at > now() - make_interval(days => $1) and model <> 'none'
   group by step order by count(*) desc`, values: [days] });
table(`LLM calls, last ${days} days (seconds per call)`,
  ['step', 'calls', 'p50', 'p90', 'p95', 'p99', 'max', 'error %', 'cost $'], llm.rows);

// One row per claim: when its source was published, when Fiber saw it, when the claim was written,
// and when resolve and events first looked at it. Resolve subjects are "older:newer" claim id pairs.
const stages = await db.query({ rowMode: 'array', text:
  `with c as (
     select c.id, c.created_at, e.published_at, min(i.ingested_at) as seen_at
     from claims c join llm_calls a on a.id = c.call_id and a.step = 'arguments'
     join episodes e on e.id::text = a.subject_id
     join episode_items ei on ei.episode_id = e.id join items i on i.id = ei.item_id
     where c.created_at > now() - make_interval(days => $1) group by c.id, e.id),
   r as (
     select split_part(subject_id, ':', 2)::bigint as id, min(created_at) as at from llm_calls
     where step = 'resolve' and subject_id ~ '^[0-9]+:[0-9]+$' and created_at > now() - make_interval(days => $1) group by 1),
   ev as (
     select subject_id::bigint as id, min(created_at) as at from llm_calls
     where step = 'events' and subject_id ~ '^[0-9]+$' and created_at > now() - make_interval(days => $1) group by 1),
   d as (
     select extract(epoch from c.seen_at - c.published_at) / 60 as publish_to_seen,
            extract(epoch from c.created_at - c.seen_at) / 60 as seen_to_claim,
            extract(epoch from r.at - c.created_at) / 60 as claim_to_resolve,
            extract(epoch from ev.at - c.created_at) / 60 as claim_to_events
     from c left join r using (id) left join ev using (id))
   select 'published → ingested' as stage, count(publish_to_seen), ${pct('publish_to_seen')} from d where publish_to_seen >= 0
   union all select 'ingested → claim written', count(seen_to_claim), ${pct('seen_to_claim')} from d
   union all select 'claim → first resolve call', count(claim_to_resolve), ${pct('claim_to_resolve')} from d
   union all select 'claim → events call', count(claim_to_events), ${pct('claim_to_events')} from d`, values: [days] });
table(`Claim latency, last ${days} days (minutes)`, ['stage', 'claims', 'p50', 'p90', 'p95', 'p99'], stages.rows);
await db.end();

// Pipeline passes. A pass ends at its "resolve:" summary line. Inside it: arguing ends at the "streams:"
// line, then pendingPairs runs until the first resolve or events line, then the resolve LLM calls.
const log = new URL('../logs/pipeline.log', import.meta.url);
if (!existsSync(log)) process.exit(0);
const lines = readFileSync(log, 'utf8').replace(/\x1b\[[0-9;]*m/g, '').split('\n')
  .map((l) => ({ t: Date.parse(l.slice(0, 24)), text: l.slice(25) })).filter((l) => l.t);
const phases: Record<'argue' | 'pendingPairs' | 'resolve LLM' | 'whole pass', number[]> =
  { argue: [], pendingPairs: [], 'resolve LLM': [], 'whole pass': [] };
let start = NaN, streams = NaN, first = NaN, prevEnd = NaN;
for (const { t, text } of lines) {
  if (Number.isNaN(start)) start = t;
  if (text.startsWith('  streams:')) streams = t;
  else if (/^(resolve \d|events claim)/.test(text) && Number.isNaN(first)) first = t;
  else if (text.startsWith('resolve:')) {
    if (!Number.isNaN(streams)) {
      phases.argue.push(streams - start);
      phases.pendingPairs.push((Number.isNaN(first) ? t : first) - streams);
      phases['resolve LLM'].push(Number.isNaN(first) ? 0 : t - first);
      if (!Number.isNaN(prevEnd)) phases['whole pass'].push(t - prevEnd);
    }
    prevEnd = t;
    start = streams = first = NaN;
  }
}
const q = (xs: number[], p: number) => {
  if (!xs.length) return '';
  const s = xs.toSorted((a, b) => a - b);
  return (s[Math.min(s.length - 1, Math.floor(p * s.length))] / 1000).toFixed(1);
};
table(`Pipeline passes in logs/pipeline.log since ${new Date(lines[0].t).toISOString().slice(0, 16)}Z (seconds)`,
  ['phase', 'passes', 'p50', 'p90', 'p95', 'p99', 'max'],
  Object.entries(phases).map(([k, xs]) => [k, xs.length, ...[0.5, 0.9, 0.95, 0.99, 1].map((p) => q(xs, p))]));
