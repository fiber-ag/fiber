import { formatAgo } from "@/lib/format";
import Link from "next/link";
import { AutoRefresh } from "@/components/AutoRefresh";
import { Tabs } from "@/components/Column";
import { PipelineFlow } from "@/components/PipelineFlow";
import { TokenUsage } from "@/components/TokenUsage";
import { MAX_AGE_DAYS, monitor, queues } from "@/lib/monitor";
import { pipelineNow } from "@/lib/pipeline-now";

export const dynamic = "force-dynamic";

const n = (x: number) => x.toLocaleString("en-US");
const usd = (x: number) => `$${x.toFixed(3)}`;
const th = "px-3 py-2 text-left text-[12px] font-semibold whitespace-nowrap text-ink-faint";
const td = "px-3 py-2 align-top";
const num = `${td} text-right tabular-nums whitespace-nowrap`;
const CRITERIA = ["grounded", "faithful", "entities", "target", "no_outlet", "prediction"] as const;
const LABEL: Record<(typeof CRITERIA)[number], string> = { grounded: "Grounded", faithful: "Faithful", entities: "Entities", target: "Target", no_outlet: "No outlet", prediction: "Prediction" };

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "queue", label: "Queue" },
  { id: "usage", label: "Usage" },
  { id: "quality", label: "Quality" },
  { id: "calls", label: "Latest calls" },
] as const;

// What the pipeline's other steps are doing, named by the first word of their log line.
const STEP: Record<string, string> = {
  resolve: "Resolving: checking pairs of claims for repeats",
  events: "Resolving: linking claims to the events they refer to",
  reextract: "Re-reading claims flagged for a fresh extraction",
  streams: "Working on live stream transcripts",
};

/** A 0..1 rate as a percent; below 80% it is flagged. */
function Rate({ x }: { x: number | null | undefined }) {
  if (x === undefined || x === null) return <td className={num}>-</td>;
  return <td className={`${num} ${x < 0.8 ? "text-warn" : ""}`}>{Math.round(x * 100)}%</td>;
}

function Ago({ iso }: { iso: string | null }) {
  if (!iso) return <span className="text-ink-faint">never</span>;
  return (
    <time dateTime={iso} title={new Date(iso).toUTCString()} suppressHydrationWarning>
      {formatAgo(iso, Date.now())}
    </time>
  );
}

function Section({ title, note, children }: { title: string; note?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">{title}</h2>
        {note && <p className="mt-1 text-[13px] text-ink-faint">{note}</p>}
      </div>
      <div className="overflow-x-auto rounded-xl border border-line bg-bg">{children}</div>
    </section>
  );
}

/** The agent pipeline end to end: each stage's throughput, every agent's calls, and the latest calls with their outcome. */
export default async function MonitorPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const asked = (await searchParams).tab;
  const tab = TABS.find((t) => t.id === asked)?.id ?? "overview";
  const [{ totals, agents, calls, drops, reviews, evals, pending, pendingList, tokens }, now_] = await Promise.all([monitor(), pipelineNow()]);
  const backlog = tab === "queue" ? await queues(pending) : [];
  const working = now_.state === "arguing" ? now_.working : [];
  const tokenTotal = tokens.totals.input + tokens.totals.cacheWrite + tokens.totals.cacheRead + tokens.totals.output;
  const stale = totals.stale ?? 0;
  const failed = agents.reduce((a, r) => a + r.errors, 0);
  const now = Date.now();
  const dropped = totals.drops ?? 0;
  const tiles = [
    { label: "Articles to argue", value: n(pending), tone: "", tab: "queue" },
    { label: "Agent calls ok", value: n(agents.reduce((a, r) => a + r.ok, 0)), tone: "text-bull", tab: "calls" },
    { label: "Failed calls", value: n(failed), tone: failed ? "text-bear" : "", tab: "calls" },
    { label: "Parts dropped", value: n(dropped), tone: dropped ? "text-warn" : "", tab: "quality" },
    { label: "Agent cost", value: usd(agents.reduce((a, r) => a + r.cost, 0)), tone: "", tab: "usage" },
    { label: "Tokens used", value: new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(tokenTotal), tone: "", tab: "usage" },
  ];
  return (
    <div className="space-y-6" data-monitor-page>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Pipeline monitor</h1>
          <p className="mt-1 text-[13px] text-ink-faint">
            From source to published claim, refreshed every 3 seconds. Each agent&apos;s prompts and calls are on <Link href="/agents" className="text-accent hover:underline">Agents</Link>.
          </p>
        </div>
        <AutoRefresh at={now} />
      </div>

      <div className="grid grid-cols-2 divide-line overflow-hidden rounded-xl border border-line bg-bg sm:grid-cols-3 lg:grid-cols-6 lg:divide-x">
        {tiles.map((t) => (
          <Link key={t.label} href={`?tab=${t.tab}`} scroll={false} className={`px-4 py-2.5 hover:bg-sunk/60 ${tab === t.tab ? "bg-sunk/60" : ""}`}>
            <div className={`text-lg font-semibold tabular-nums ${t.tone}`}>{t.value}</div>
            <div className="text-[12px] text-ink-faint">{t.label}</div>
          </Link>
        ))}
      </div>

      <Tabs label="Monitor views" tabs={TABS.map((t) => ({ label: t.label, href: `?tab=${t.id}`, on: tab === t.id }))} />

      {tab === "overview" && (
        <section className="space-y-2">
          <p className="text-[13px] text-ink-faint">Hover a stage for its live log; click to pin it. A moving dot means the stage wrote something in the last 2 minutes; dashed lines are planned.</p>
          <PipelineFlow totals={totals} failedCalls={agents.filter((a) => a.step === "arguments").reduce((x, r) => x + r.errors, 0)} now={now} />
        </section>
      )}

      {tab === "queue" && (
        <Section title="Backlog by stage" note="What each stage still has to do, in pipeline order. Items that failed 3 times are dropped and not counted.">
          <table className="w-full text-[14px]" data-backlog>
            <thead className="border-b border-line">
              <tr>
                <th className={th}>Stage</th>
                <th className={`${th} text-right`}>Waiting</th>
                <th className={th}>Drained by</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {backlog.map((q) => (
                <tr key={q.id} data-queue={q.id}>
                  <td className={`${td} font-medium text-ink`}>{q.stage}</td>
                  <td className={`${num} ${q.waiting ? "text-ink" : "text-ink-faint"}`}>{n(q.waiting)}</td>
                  <td className={`${td} text-ink-soft`}>{q.drains}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      {tab === "queue" && (
        <div id="pending" className="scroll-mt-6">
          <Section
            title="Episodes pending"
            note={
              <>
                Articles waiting for the arguments agent, in the order it takes them: newest first, {n(pending)} in all
                {pendingList.length < pending ? `, the next ${pendingList.length} shown` : ""}. Articles older than {MAX_AGE_DAYS} days are skipped
                {stale ? ` (${n(stale)} so far)` : ""}. An article that failed 3 times is dropped from the queue.
              </>
            }
          >
            <div className="border-b border-line px-3 py-2.5 text-[13px]" data-working={working.map((w) => w.id).join(",")}>
              {working.length ? (
                <>
                  <div className="mb-1.5 flex items-center gap-2">
                    <span className="relative flex size-2">
                      <span className="absolute inline-flex size-full animate-ping rounded-full bg-bull opacity-60" />
                      <span className="relative inline-flex size-2 rounded-full bg-bull" />
                    </span>
                    <span className="font-medium text-ink">Processing now · {working.length}</span>
                  </div>
                  <ul className="space-y-1">
                    {working.map((w) => (
                      <li key={`${w.kind}-${w.id}`} className="flex items-center gap-2">
                        <span className="rounded-sm bg-accent-chip px-1.5 font-mono text-[12px] text-accent">{w.source}</span>
                        <span className="min-w-0 flex-1 truncate text-ink">{w.title}</span>
                        <span className="shrink-0 text-ink-faint">
                          {w.kind} {w.id} · started <Ago iso={w.since} />
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              ) : now_.state === "step" ? (
                <div className="flex items-center gap-2">
                  <span className="relative flex size-2">
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-warn opacity-60" />
                    <span className="relative inline-flex size-2 rounded-full bg-warn" />
                  </span>
                  <span className="font-medium text-ink">{STEP[now_.step] ?? `Running ${now_.step}`}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-faint">{now_.line}</span>
                  <span className="shrink-0 text-ink-faint">
                    <Ago iso={now_.at} />
                  </span>
                </div>
              ) : now_.state === "waiting" ? (
                <span className="text-ink-soft">
                  Pass finished <Ago iso={now_.at} />; the next pass starts within 30 seconds.
                </span>
              ) : (
                <span className="text-ink-faint">The pipeline is not running. Start it with <code>pnpm start</code>.</span>
              )}
            </div>
            {pendingList.length === 0 ? (
              <p className="p-4 text-[14px] text-ink-soft">Nothing waiting.</p>
            ) : (
              <table className="w-full text-[14px]">
                <thead className="border-b border-line">
                  <tr>
                    <th className={`${th} text-right`}>#</th>
                    <th className={th}>Published</th>
                    <th className={th}>Source</th>
                    <th className={th}>Article</th>
                    <th className={`${th} text-right`}>Spans</th>
                    <th className={`${th} text-right`}>Entities</th>
                    <th className={`${th} text-right`}>Tries</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {pendingList.map((p, i) => (
                    <tr key={p.id} data-pending={p.id} className={working.some((w) => w.kind === "episode" && w.id === p.id) ? "bg-accent-chip/60" : ""}>
                      <td className={`${num} text-ink-faint`}>{i + 1}</td>
                      <td className={`${td} whitespace-nowrap`}>
                        <Ago iso={p.at} />
                      </td>
                      <td className={`${td} whitespace-nowrap`}>
                        <span className="rounded-sm bg-accent-chip px-1.5 font-mono text-[12px] text-accent">{p.source}</span>
                      </td>
                      <td className={td}>
                        {p.url ? (
                          <a href={p.url} target="_blank" rel="noreferrer" className="line-clamp-1 hover:underline">
                            {p.title ?? p.url}
                          </a>
                        ) : (
                          <span className="line-clamp-1">{p.title ?? `episode ${p.id}`}</span>
                        )}
                        {p.error && <span className="block text-[12px] text-bear">last try failed: {p.error}</span>}
                      </td>
                      <td className={num}>{n(p.spans)}</td>
                      <td className={num}>{n(p.mentions)}</td>
                      <td className={`${num} ${p.attempts ? "text-warn" : "text-ink-faint"}`}>{p.attempts}/3</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Section>
        </div>
      )}

      {tab === "usage" && (
        <div id="tokens" className="scroll-mt-6">
          <Section title="Token usage" note="Every model call the agents made, from the usage the model reported. Cache reads bill at a tenth of fresh input.">
            <TokenUsage usage={tokens} />
          </Section>
        </div>
      )}

      {tab === "quality" && (
        <div className="space-y-8">
        <Section
          title="Why drafts were dropped"
          note="Each part of an answer the code checks rejected, grouped by rule. A claim can lose one bad quote and still be filed. Calls from before drops were stored have no reasons."
        >
          {drops.length === 0 ? (
            <p className="p-4 text-[14px] text-ink-soft">Nothing dropped yet.</p>
          ) : (
            <table className="w-full text-[14px]">
              <thead className="border-b border-line">
                <tr>
                  <th className={th}>Agent</th>
                  <th className={th}>Reason</th>
                  <th className={`${th} text-right`}>Count</th>
                  <th className={th}>Last seen</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {drops.map((d) => (
                  <tr key={`${d.step}-${d.reason}`} data-drop={d.reason}>
                    <td className={`${td} font-medium`}>{d.step}</td>
                    <td className={td}>{d.reason}</td>
                    <td className={num}>{n(d.count)}</td>
                    <td className={`${td} whitespace-nowrap`}>
                      <Ago iso={d.lastAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>
        <Section
          title="Review scores"
          note={
            <>
              Production claims the review agent checked, by the prompt that filed them and the review prompt that judged them. Run <code>fiber review</code> to sample more.
            </>
          }
        >
          {reviews.length === 0 ? (
            <p className="p-4 text-[14px] text-ink-soft">No claims reviewed yet.</p>
          ) : (
            <table className="w-full text-[14px]">
              <thead className="border-b border-line">
                <tr>
                  <th className={th}>Stage</th>
                  <th className={th}>Prompt</th>
                  <th className={th}>Judge</th>
                  <th className={`${th} text-right`}>Claims</th>
                  <th className={`${th} text-right`}>Pass</th>
                  {CRITERIA.map((c) => (
                    <th key={c} className={`${th} text-right`}>
                      {LABEL[c]}
                    </th>
                  ))}
                  <th className={th}>Last review</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {reviews.map((r) => (
                  <tr key={`${r.stage}-${r.version}-${r.judge}`} data-review={`${r.stage}-${r.version}`}>
                    <td className={`${td} font-medium`}>{r.stage}</td>
                    <td className={td}>{r.version}</td>
                    <td className={`${td} whitespace-nowrap`}>review {r.judge}</td>
                    <td className={num}>{n(r.reviewed)}</td>
                    <Rate x={r.pass} />
                    {CRITERIA.map((c) => (
                      <Rate key={c} x={r[c]} />
                    ))}
                    <td className={`${td} whitespace-nowrap`}>
                      <Ago iso={r.lastAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>
        <Section
          title="Eval runs"
          note={
            <>
              Each prompt version scored on a frozen eval set (<code>fiber review-eval &lt;stage&gt; --prompt vN</code>). Compare runs only with the same set and judge. For the review stage, the rates are agreement with labels a person checked. Spend is what that run paid; cached calls are free.
            </>
          }
        >
          {evals.length === 0 ? (
            <p className="p-4 text-[14px] text-ink-soft">No eval runs yet.</p>
          ) : (
            <table className="w-full text-[14px]">
              <thead className="border-b border-line">
                <tr>
                  <th className={th}>When</th>
                  <th className={th}>Stage</th>
                  <th className={th}>Prompt</th>
                  <th className={th}>Judge</th>
                  <th className={th}>Set</th>
                  <th className={`${th} text-right`}>Examples</th>
                  <th className={`${th} text-right`}>Claims</th>
                  <th className={`${th} text-right`}>Pass / agree</th>
                  {CRITERIA.map((c) => (
                    <th key={c} className={`${th} text-right`}>
                      {LABEL[c]}
                    </th>
                  ))}
                  <th className={`${th} text-right`}>Spend</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {evals.map((e) => (
                  <tr key={e.id} data-eval-run={e.id}>
                    <td className={`${td} whitespace-nowrap`}>
                      <Ago iso={e.at} />
                    </td>
                    <td className={`${td} font-medium`}>{e.stage}</td>
                    <td className={td}>{e.version}</td>
                    <td className={`${td} whitespace-nowrap`}>{e.judge ? `review ${e.judge}` : "people"}</td>
                    <td className={`${td} font-mono text-[12px]`}>{e.set.slice(0, 8)}</td>
                    <td className={num}>{n(e.n)}</td>
                    <td className={num}>{n(e.scores.reviewed ?? e.scores.labeled ?? 0)}</td>
                    {/* A review run with no labels checked by a person has nothing to agree with yet. */}
                    <Rate x={e.scores.labeled === 0 ? undefined : (e.scores.pass ?? e.scores.agree)} />
                    {CRITERIA.map((c) => (
                      <Rate key={c} x={e.scores.labeled === 0 ? undefined : e.scores[c]} />
                    ))}
                    <td className={num}>{usd(e.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>
        </div>
      )}

      {tab === "calls" && (
        <Section title="Latest calls" note="Drafted: claims the agent wrote. Filed: claims that passed the checks. Dropped parts are listed under the title.">
          {calls.length === 0 ? (
            <p className="p-4 text-[14px] text-ink-soft">No agent calls yet.</p>
          ) : (
            <table className="w-full text-[14px]">
              <thead className="border-b border-line">
                <tr>
                  <th className={th}>When</th>
                  <th className={th}>Agent</th>
                  <th className={th}>Subject</th>
                  <th className={`${th} text-right`}>Drafted</th>
                  <th className={`${th} text-right`}>Filed</th>
                  <th className={`${th} text-right`}>Cost</th>
                  <th className={`${th} text-right`}>Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {calls.map((c) => (
                  <tr key={c.id} data-call={c.id}>
                    <td className={`${td} whitespace-nowrap`}>
                      <Ago iso={c.at} />
                    </td>
                    <td className={`${td} whitespace-nowrap`}>
                      {c.step} <span className="text-ink-faint">{c.version}</span>
                    </td>
                    <td className={td}>
                      <span className="line-clamp-1">{c.title ?? c.subject}</span>
                      {c.error && <span className="block text-[12px] text-bear">{c.error}</span>}
                      {c.dropped?.map((r) => (
                        <span key={r} className="block text-[12px] text-bear">
                          dropped: {r}
                        </span>
                      ))}
                    </td>
                    <td className={num}>{c.drafted ?? "-"}</td>
                    <td className={`${num} ${c.drafted !== null && c.filed < c.drafted ? "text-bear" : ""}`}>{c.filed}</td>
                    <td className={num}>{usd(c.cost)}</td>
                    <td className={num}>{c.ms === null ? "-" : `${(c.ms / 1000).toFixed(1)} s`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>
      )}
    </div>
  );
}
