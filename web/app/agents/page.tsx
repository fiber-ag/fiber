import Link from "next/link";
import { AGENT_INFO, listAgents, type AgentRow } from "@/lib/agents";
import { formatAgo } from "@/lib/format";

export const dynamic = "force-dynamic";

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const GROUPS = ["Pipeline", "Quality", "Profiles", "Legacy", "Other"] as const;
const ORDER = Object.keys(AGENT_INFO);

/** Every model-backed agent, grouped by the job it does, with its current prompt and what it has cost. */
export default async function AgentsPage() {
  const agents = await listAgents();
  const now = Date.now();
  const group = (a: AgentRow) => AGENT_INFO[a.id]?.group ?? "Other";
  const rank = (a: AgentRow) => (ORDER.includes(a.id) ? ORDER.indexOf(a.id) : ORDER.length);

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Agents</h1>
        <p className="mt-1 text-[13px] text-ink-faint">
          Each step that calls a model, its prompt in use and what it has spent. Open one for its prompt versions, recent calls and lessons.
        </p>
      </div>
      {GROUPS.map((g) => {
        const rows = agents.filter((a) => group(a) === g).sort((a, b) => rank(a) - rank(b));
        if (!rows.length) return null;
        return (
          <section key={g} className="space-y-2">
            <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">{g}</h2>
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
              {rows.map((a) => {
                const info = AGENT_INFO[a.id];
                return (
                  <li key={a.id}>
                    <Link href={`/agents/${encodeURIComponent(a.id)}`} className="grid gap-x-6 gap-y-1 px-4 py-3 hover:bg-sunk/60 sm:grid-cols-[minmax(0,1fr)_auto]">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-baseline gap-2">
                          <span className="text-[15px] font-medium text-ink">{info?.name ?? a.id}</span>
                          <span className="rounded-sm bg-accent-chip px-1.5 font-mono text-[11.5px] text-accent">{a.current}</span>
                          <span className="font-mono text-[11.5px] text-ink-faint">{a.models.join(", ")}</span>
                        </div>
                        {info && <p className="mt-0.5 line-clamp-1 text-[13px] text-ink-soft">{info.job}</p>}
                      </div>
                      <div className="flex gap-5 text-[12px] text-ink-faint tabular-nums sm:justify-end sm:text-right">
                        <span>
                          <span className="block text-[14px] text-ink">{a.calls.toLocaleString("en-US")}</span>calls
                        </span>
                        <span>
                          <span className={`block text-[14px] ${a.errors ? "text-bear" : "text-ink"}`}>{a.errors}</span>errors
                        </span>
                        <span>
                          <span className="block text-[14px] text-ink">{compact.format(a.tokens)}</span>tokens
                        </span>
                        <span>
                          <span className="block text-[14px] text-ink">${a.cost.toFixed(2)}</span>cost
                        </span>
                        <span className="w-20">
                          <span className="block text-[14px] text-ink" suppressHydrationWarning>
                            {a.lastAt ? formatAgo(a.lastAt, now) : "never"}
                          </span>
                          last call
                        </span>
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
