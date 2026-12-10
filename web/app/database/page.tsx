import Link from "next/link";
import { notFound } from "next/navigation";
import { SchemaGraph } from "@/components/SchemaGraph";
import { schema, tablePage, viewerEnabled } from "@/lib/database";

export const dynamic = "force-dynamic";

const SIZE = 50;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** A read-only look at Fiber's Postgres, laid out like Supabase: a table list, a row grid, and a schema diagram. */
export default async function DatabasePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!viewerEnabled()) notFound();
  const params = await searchParams;
  const db = await schema();
  const erd = one(params.view) === "schema";
  const table = db.tables.find((t) => t.name === one(params.table)) ?? db.tables[0];
  const page = Math.max(0, Number(one(params.page)) || 0);
  const data = !erd && table ? await tablePage(table, page, SIZE) : null;
  const fkTo = new Map(db.fks.filter((f) => f.from.table === table?.name).map((f) => [f.from.column, f.to.table]));
  const pages = data ? Math.max(1, Math.ceil(data.total / SIZE)) : 1;
  const href = (p: number) => `/database?table=${encodeURIComponent(table.name)}${p ? `&page=${p}` : ""}`;

  return (
    <div data-full className="flex h-[calc(100dvh-6rem)] min-h-[560px] flex-col gap-4 lg:h-[calc(100dvh-3rem)]">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Database</h1>
          <p className="mt-1 text-[13px] text-ink-faint">
            {db.tables.length} tables, {db.fks.length} foreign keys in <span className="font-mono">public</span>. Read only.
          </p>
        </div>
        <nav className="flex gap-1 border-b border-line" aria-label="View">
          {[
            { on: !erd, href: table ? `/database?table=${encodeURIComponent(table.name)}` : "/database", label: "Table editor" },
            { on: erd, href: "/database?view=schema", label: "Schema" },
          ].map((t) => (
            <Link
              key={t.label}
              href={t.href}
              aria-current={t.on ? "page" : undefined}
              className={`-mb-px border-b-2 px-3 py-2 text-[13px] font-medium ${t.on ? "border-accent text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}
            >
              {t.label}
            </Link>
          ))}
        </nav>
      </div>

      {erd ? (
        <SchemaGraph schema={db} />
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden rounded-md border border-line bg-bg">
          <aside className="w-[220px] shrink-0 overflow-y-auto border-r border-line bg-surface py-2">
            {db.tables.map((t) => (
              <Link
                key={t.name}
                href={`/database?table=${encodeURIComponent(t.name)}`}
                aria-current={t.name === table?.name ? "page" : undefined}
                className={`flex items-center justify-between gap-2 px-3 py-[5px] font-mono text-[12.5px] ${
                  t.name === table?.name ? "bg-sunk text-ink" : "text-ink-soft hover:bg-sunk/60 hover:text-ink"
                }`}
              >
                <span className="truncate">{t.name}</span>
                <span className="text-[11px] text-ink-faint">{t.rows.toLocaleString("en-US")}</span>
              </Link>
            ))}
          </aside>

          {data && (
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="min-h-0 flex-1 overflow-auto">
                <table className="border-separate border-spacing-0 font-mono text-[12px]">
                  <thead className="sticky top-0 z-10 bg-surface">
                    <tr>
                      <th className="sticky left-0 z-10 w-12 border-r border-b border-line bg-surface px-2 py-1.5 text-right font-normal text-ink-faint">#</th>
                      {data.columns.map((c) => (
                        <th key={c.name} className="border-r border-b border-line px-3 py-1.5 text-left font-normal whitespace-nowrap">
                          <span className="text-ink">
                            {c.pk && <span className="mr-1 text-ink-faint" title="Primary key">⚿</span>}
                            {c.name}
                          </span>
                          <span className="ml-2 text-[11px] text-ink-faint">{c.type}</span>
                          {fkTo.has(c.name) && (
                            <Link href={`/database?table=${encodeURIComponent(fkTo.get(c.name)!)}`} className="ml-2 text-[11px] text-accent hover:underline">
                              → {fkTo.get(c.name)}
                            </Link>
                          )}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((r, i) => (
                      <tr key={i} className="hover:bg-surface">
                        <td className="sticky left-0 border-r border-b border-line bg-bg px-2 py-1 text-right text-ink-faint">{page * SIZE + i + 1}</td>
                        {r.map((v, j) => (
                          <td key={j} title={v} className={`max-w-[320px] truncate border-r border-b border-line px-3 py-1 whitespace-nowrap ${v === "NULL" ? "text-ink-faint italic" : "text-ink-soft"}`}>
                            {v}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {data.rows.length === 0 && <p className="p-6 text-[13px] text-ink-faint">No rows.</p>}
              </div>
              <div className="flex items-center justify-between border-t border-line bg-surface px-3 py-1.5 text-[12px] text-ink-soft">
                <span>
                  {data.total.toLocaleString("en-US")} rows · page {page + 1} of {pages}
                </span>
                <span className="flex gap-1">
                  {page > 0 ? <Link href={href(page - 1)} className="rounded-md border border-line bg-bg px-2 py-0.5 hover:text-ink">Prev</Link> : null}
                  {page + 1 < pages ? <Link href={href(page + 1)} className="rounded-md border border-line bg-bg px-2 py-0.5 hover:text-ink">Next</Link> : null}
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
