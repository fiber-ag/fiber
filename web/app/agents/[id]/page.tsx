import Link from "next/link";
import { notFound } from "next/navigation";
import { agentDetail, agentExists, readPrompt } from "@/lib/agents";
import { formatAgo } from "@/lib/format";

export const dynamic = "force-dynamic";

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const n = (x: number) => x.toLocaleString("en-US");
const th = "px-3 py-2 text-left text-[12px] font-semibold whitespace-nowrap text-ink-faint";
const td = "px-3 py-2 align-top";
const num = `${td} text-right tabular-nums whitespace-nowrap`;

/** One agent: what it does, its numbers, every prompt version with the chosen one's full text, recent calls and lessons. */
export default async function AgentPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ v?: string }> }) {
  const id = decodeURIComponent((await params).id);
  if (!(await agentExists(id))) notFound();
  const a = await agentDetail(id);
  const now = Date.now();
  const ago = (iso: string | null) => (iso ? formatAgo(iso, now) : "never");
  // The prompt shown: the one asked for, else the version in use, else the newest file.
  const asked = (await searchParams).v;
  const shown =
    a.versions.find((v) => v.version === asked) ?? a.versions.find((v) => v.version === a.current && v.file) ?? a.versions.find((v) => v.file) ?? null;
  const text = shown?.file ? await readPrompt(id, shown.file) : null;
  const t = a.totals;

  return (
    <div className="space-y-8">
      <div>
        <Link href="/agents" className="text-[13px] text-ink-faint hover:text-ink">
          ← Agents
        </Link>
        <h1 className="mt-1 text-[30px] leading-tight font-light tracking-tight text-ink">{a.info?.name ?? id}</h1>
        {a.info && <p className="mt-1 max-w-2xl text-[14px] text-ink-soft">{a.info.job}</p>}
        <dl className="mt-4 flex flex-wrap divide-x divide-line border-y border-line text-[12px] text-ink-faint">
          {[
            ["Prompt in use", a.current ?? "-"],
            ["Model", (t.models ?? []).join(", ") || "-"],
            ["Calls", n(t.calls)],
            ["Errors", n(t.errors)],
            ["Tokens", compact.format(t.tokens)],
            ["Cost", `$${t.cost.toFixed(2)}`],
            ["Avg time", `${(t.avgMs / 1000).toFixed(1)} s`],
            ["Last call", ago(t.lastAt)],
          ].map(([k, v]) => (
            <div key={k} className="px-4 py-2 first:pl-0">
              <dt>{k}</dt>
              <dd className={`text-[14px] tabular-nums ${k === "Errors" && t.errors ? "text-bear" : "text-ink"}`} suppressHydrationWarning>
                {v}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      <section className="space-y-3">
        <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">Prompt versions</h2>
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full text-[14px]">
            <thead className="border-b border-line">
              <tr>
                <th className={th}>Version</th>
                <th className={th}>Model</th>
                <th className={`${th} text-right`}>Calls</th>
                <th className={`${th} text-right`}>Errors</th>
                <th className={`${th} text-right`}>Review pass</th>
                <th className={`${th} text-right`}>Tokens</th>
                <th className={`${th} text-right`}>Cost</th>
                <th className={`${th} text-right`}>Avg time</th>
                <th className={th}>Last call</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {a.versions.map((v) => (
                <tr key={v.version} className={v.version === shown?.version ? "bg-sunk/60" : ""}>
                  <td className={`${td} whitespace-nowrap`}>
                    {v.file ? (
                      <Link href={`?v=${encodeURIComponent(v.version)}#prompt`} scroll={false} className="font-mono text-[13px] text-accent hover:underline">
                        {v.version}
                      </Link>
                    ) : (
                      <span className="font-mono text-[13px]">{v.version}</span>
                    )}
                    {v.version === a.current && <span className="ml-2 rounded-sm bg-bull/10 px-1.5 text-[11px] text-bull">in use</span>}
                  </td>
                  <td className={`${td} font-mono text-[12px] text-ink-soft`}>{v.models.join(", ") || "-"}</td>
                  <td className={num}>{n(v.calls)}</td>
                  <td className={`${num} ${v.errors ? "text-bear" : ""}`}>{n(v.errors)}</td>
                  <td className={num}>{v.pass === null ? "-" : `${Math.round(v.pass * 100)}% of ${n(v.reviewed)}`}</td>
                  <td className={num}>{compact.format(v.tokens)}</td>
                  <td className={num}>${v.cost.toFixed(2)}</td>
                  <td className={num}>{v.calls ? `${(v.avgMs / 1000).toFixed(1)} s` : "-"}</td>
                  <td className={`${td} whitespace-nowrap`} suppressHydrationWarning>
                    {v.calls ? ago(v.lastAt) : v.evalCalls ? `eval only · ${n(v.evalCalls)} calls` : "never run"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section id="prompt" className="scroll-mt-6 space-y-3">
        <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">
          Prompt {shown?.file ? <span className="font-mono normal-case">prompts/{id}/{shown.file}.md</span> : null}
        </h2>
        {text ? (
          <pre className="max-h-[640px] overflow-auto rounded-xl border border-line bg-surface p-4 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap text-ink">{text}</pre>
        ) : (
          <p className="text-[13px] text-ink-faint">{a.hasPrompts ? "Pick a version above." : "This agent has no prompt file; its prompt is written in code."}</p>
        )}
        <p className="text-[12px] text-ink-faint">Numbers count production calls; eval runs are on the monitor&apos;s Quality tab. Prompts are frozen once a call has used them: a change is a new version file, so every past call keeps the exact prompt it ran with.</p>
      </section>

      <section className="space-y-3">
        <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">Recent calls</h2>
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          {a.calls.length === 0 ? (
            <p className="p-4 text-[14px] text-ink-soft">No calls yet.</p>
          ) : (
            <table className="w-full text-[14px]">
              <thead className="border-b border-line">
                <tr>
                  <th className={th}>When</th>
                  <th className={th}>Version</th>
                  <th className={th}>Subject</th>
                  <th className={`${th} text-right`}>Tokens</th>
                  <th className={`${th} text-right`}>Cost</th>
                  <th className={`${th} text-right`}>Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {a.calls.map((c) => (
                  <tr key={c.id}>
                    <td className={`${td} whitespace-nowrap`} suppressHydrationWarning>
                      {ago(c.at)}
                    </td>
                    <td className={`${td} font-mono text-[12px] whitespace-nowrap`}>{c.version}</td>
                    <td className={td}>
                      <span className="line-clamp-1">{c.title ?? c.subject}</span>
                      {c.error && <span className="block text-[12px] text-bear">{c.error}</span>}
                      {c.dropped?.map((r) => (
                        <span key={r} className="block text-[12px] text-warn">
                          dropped: {r}
                        </span>
                      ))}
                    </td>
                    <td className={num}>{compact.format(c.tokens)}</td>
                    <td className={num}>${c.cost.toFixed(3)}</td>
                    <td className={num}>{c.ms === null ? "-" : `${(c.ms / 1000).toFixed(1)} s`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {a.lessons.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">Lessons · {a.lessons.filter((l) => l.status === "active").length} active</h2>
          <p className="text-[13px] text-ink-faint">Working memory this agent reads: lessons from failed reviews, scoped to an entity, source or everything.</p>
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
            {a.lessons.map((l) => (
              <li key={l.id} className={`flex gap-3 px-4 py-2.5 text-[13px] ${l.status === "active" ? "" : "opacity-50"}`}>
                <span className="w-40 shrink-0 truncate font-mono text-[12px] text-accent">{l.scope}</span>
                <span className="min-w-0 flex-1 text-ink">{l.body}</span>
                <span className="shrink-0 text-[12px] text-ink-faint">
                  {l.origin} · {l.status}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
