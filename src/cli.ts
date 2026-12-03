import { makePool, type Db } from './db/pool.ts';
import { migrate } from './db/migrate.ts';
import { seed } from './registry.ts';
import { pollForever, pollOnce } from './poll.ts';
import { extractForever, extractOnce, type Summary } from './extract.ts';

const C: Record<string, string> = { reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', asset: '\x1b[33m', person: '\x1b[35m', org: '\x1b[36m' };

type Row = {
  id: string;
  source_id: string;
  title: string;
  triage: 'in' | 'out';
  at: Date;
  ingested_at: string;
  mentions: { name: string; type: 'asset' | 'person' | 'org' }[];
};

const ROW_SQL = `
  select i.id, i.source_id, i.title, i.triage, coalesce(i.published_at, i.ingested_at) as at, i.ingested_at::text,
         coalesce(json_agg(json_build_object('name', e.name, 'type', e.type) order by e.type, e.name)
                  filter (where e.id is not null), '[]') as mentions
  from items i
  left join item_mentions m on m.item_id = i.id
  left join entities e on e.id = m.entity_id`;

function line(r: Row): string {
  const time = r.at.toTimeString().slice(0, 5);
  const source = r.source_id.padEnd(13);
  if (r.triage === 'out') return `${C.dim}${time} ${source} ${r.title}${C.reset}`;
  const names = r.mentions.map((m) => `${C[m.type]}${m.name}${C.reset}`).join(' ');
  return `${time} ${source} ${r.title}  ${names}`;
}

async function tail(db: Db, all: boolean) {
  const filter = all ? '' : `where i.triage = 'in'`;
  const latest: Row[] = (await db.query(`${ROW_SQL} ${filter} group by i.id order by at desc limit 30`)).rows;
  for (const r of latest.reverse()) console.log(line(r));
  // Cursor stays text: a JS Date would drop Postgres microseconds and re-print the last batch.
  let cursor: { at: string; id: string } = (await db.query(
    'select ingested_at::text as at, id from items order by ingested_at desc, id desc limit 1',
  )).rows[0] ?? { at: 'epoch', id: '' };
  for (;;) {
    await new Promise((r) => setTimeout(r, 5_000));
    const fresh: Row[] = (await db.query(
      `${ROW_SQL} where (i.ingested_at, i.id) > ($1::timestamptz, $2) ${all ? '' : `and i.triage = 'in'`}
       group by i.id order by i.ingested_at, i.id`,
      [cursor.at, cursor.id],
    )).rows;
    for (const r of fresh) console.log(line(r));
    if (fresh.length) cursor = { at: fresh.at(-1)!.ingested_at, id: fresh.at(-1)!.id };
  }
}

async function stats(db: Db) {
  const sources = (await db.query(
    `select source_id, count(*)::int as items,
            count(*) filter (where triage = 'in')::int as "in", count(*) filter (where triage = 'out')::int as "out"
     from items group by 1 order by 1`,
  )).rows;
  console.log(`${C.bold}items per source${C.reset}`);
  for (const s of sources) {
    const pct = s.items ? Math.round((100 * s.in) / s.items) : 0;
    console.log(`  ${s.source_id.padEnd(14)} ${String(s.items).padStart(5)}  in ${String(s.in).padStart(4)}  out ${String(s.out).padStart(4)}  (${pct}% in)`);
  }
  const total = sources.reduce((a, s) => ({ in: a.in + s.in, out: a.out + s.out }), { in: 0, out: 0 });
  console.log(`  ${'total'.padEnd(14)} ${String(total.in + total.out).padStart(5)}  in ${String(total.in).padStart(4)}  out ${String(total.out).padStart(4)}`);

  const top = (await db.query(
    `select e.name, e.type, count(*)::int as n
     from item_mentions m join items i on i.id = m.item_id join entities e on e.id = m.entity_id
     where coalesce(i.published_at, i.ingested_at) > now() - interval '24 hours'
     group by e.id order by n desc, e.name limit 15`,
  )).rows;
  console.log(`${C.bold}top entities, last 24h${C.reset}`);
  for (const t of top) console.log(`  ${String(t.n).padStart(4)}  ${C[t.type]}${t.name}${C.reset}`);
}

function report(s: Summary) {
  const mean = s.calls - s.errors ? Math.round(s.duration_ms / (s.calls - s.errors)) : 0;
  console.log(`${C.bold}extract ${s.version}${C.reset}: ${s.calls} calls, ${s.errors} errors, mean ${mean} ms`);
  console.log(`  signals: ${s.statuses.ok} ok, ${s.statuses.unverified} unverified, ${s.statuses.duplicate} duplicate`);
  console.log(`  usage: ${Object.entries(s.usage).map(([k, v]) => `${k} ${k === 'cost_usd' ? v.toFixed(4) : v}`).join(', ')}`);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const [cmd, ...args] = process.argv.slice(2);
const db = makePool();
try {
  switch (cmd) {
    case 'migrate': {
      const applied = await migrate(db);
      console.log(applied.length ? `applied ${applied.join(', ')}` : 'up to date');
      break;
    }
    case 'seed': {
      const n = await seed(db);
      console.log(`registry: ${n.entities} entities, ${n.aliases} aliases`);
      break;
    }
    case 'poll':
      await (args.includes('--once') ? pollOnce(db) : pollForever(db));
      break;
    case 'extract': {
      const limit = flag(args, '--limit') ? Number(flag(args, '--limit')) : null;
      const version = flag(args, '--prompt');
      if (args.includes('--once')) report(await extractOnce(db, { limit, version }));
      else await extractForever(db, { limit, version });
      break;
    }
    case 'tail':
      await tail(db, args.includes('--all'));
      break;
    case 'stats':
      await stats(db);
      break;
    default:
      console.log('usage: fiber <migrate | seed | poll [--once] | extract [--once] [--limit N] [--prompt vN] | tail [--all] | stats>');
      process.exitCode = cmd ? 1 : 0;
  }
} finally {
  await db.end();
}
