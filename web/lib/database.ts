import "server-only";
import { pool } from "./db";

export type Column = { name: string; type: string; nullable: boolean; pk: boolean; default: string | null };
export type Table = { name: string; rows: number; columns: Column[] };
export type ForeignKey = { from: { table: string; column: string }; to: { table: string; column: string } };
export type Schema = { tables: Table[]; fks: ForeignKey[] };
export type Page = { columns: Column[]; rows: string[][]; total: number };

/** Raw rows of every table are not public data; the viewer serves only in dev or where DB_VIEWER=1 opts in. */
export const viewerEnabled = () => process.env.NODE_ENV !== "production" || process.env.DB_VIEWER === "1";

export async function schema(): Promise<Schema> {
  const [cols, fks] = await Promise.all([
    pool.query<{ table: string; name: string; type: string; nullable: boolean; pk: boolean; default: string | null; rows: string }>(`
      select c.relname as table, a.attname as name, format_type(a.atttypid, a.atttypmod) as type, not a.attnotnull as nullable,
             coalesce(a.attnum = any(i.indkey), false) as pk, pg_get_expr(d.adbin, d.adrelid) as default,
             greatest(c.reltuples, 0)::bigint as rows
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
      join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      left join pg_index i on i.indrelid = c.oid and i.indisprimary
      left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
      where c.relkind in ('r', 'p')
      order by c.relname, a.attnum`),
    pool.query<{ ft: string; fc: string; tt: string; tc: string }>(`
      select c.conrelid::regclass::text as ft, fa.attname as fc, c.confrelid::regclass::text as tt, ta.attname as tc
      from pg_constraint c
      join pg_namespace n on n.oid = c.connamespace and n.nspname = 'public'
      cross join lateral unnest(c.conkey, c.confkey) as k(f, t)
      join pg_attribute fa on fa.attrelid = c.conrelid and fa.attnum = k.f
      join pg_attribute ta on ta.attrelid = c.confrelid and ta.attnum = k.t
      where c.contype = 'f'`),
  ]);
  const tables = new Map<string, Table>();
  for (const { table, rows, ...col } of cols.rows) {
    const t = tables.get(table) ?? tables.set(table, { name: table, rows: Number(rows), columns: [] }).get(table)!;
    t.columns.push(col);
  }
  return {
    tables: [...tables.values()],
    fks: fks.rows.map((r) => ({ from: { table: r.ft, column: r.fc }, to: { table: r.tt, column: r.tc } })),
  };
}

const CELL_MAX = 160;
const cell = (v: unknown): string => {
  if (v === null || v === undefined) return "NULL";
  const s = v instanceof Date ? v.toISOString() : typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.length > CELL_MAX ? s.slice(0, CELL_MAX - 1) + "…" : s;
};
const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;

/** One page of a table, newest-first by primary key when it has one. `table` must be a name `schema()` returned. */
export async function tablePage(table: Table, page: number, size: number): Promise<Page> {
  const pk = table.columns.filter((c) => c.pk).map((c) => `${ident(c.name)} desc`);
  const order = pk.length ? `order by ${pk.join(", ")}` : "";
  const [res, count] = await Promise.all([
    pool.query({ text: `select * from ${ident(table.name)} ${order} limit $1 offset $2`, values: [size, page * size], rowMode: "array" }),
    // ponytail: exact count is fine at Fiber's size (≤10k rows); switch to reltuples past ~1M.
    pool.query<{ n: string }>(`select count(*) as n from ${ident(table.name)}`),
  ]);
  return { columns: table.columns, rows: res.rows.map((r: unknown[]) => r.map(cell)), total: Number(count.rows[0].n) };
}
