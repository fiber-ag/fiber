import { formatAgo } from "@/lib/format";
import Link from "next/link";
import { AutoRefresh } from "@/components/AutoRefresh";
import { Tabs } from "@/components/Column";
import { PipelineFlow } from "@/components/PipelineFlow";
import { TokenUsage } from "@/components/TokenUsage";
import { MAX_AGE_DAYS, monitor, queues } from "@/lib/monitor";
import { pipelineNow } from "@/lib/pipeline-now";
import { CHECKS, REVIEW_CHECKS, explainDrop, type AgentChecks, type DropKind } from "@/lib/quality";
import type { AgentRow, DropReason, ReviewRow } from "@/lib/monitor";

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

const stepCalls = (agents: AgentRow[], step: string) => agents.filter((a) => a.step === step).reduce((x, a) => x + a.calls, 0);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const KIND: Record<DropKind, { label: string; bar: string; chip: string }> = {
  caught: { label: "Mistakes caught", bar: "bg-warn", chip: "bg-warn/10 text-warn" },
  guard: { label: "Guard working", bar: "bg-ink-soft", chip: "bg-sunk text-ink-soft" },
  harmless: { label: "Harmless", bar: "bg-line", chip: "bg-sunk text-ink-faint" },
};

// Articles, streams and videos share the arguments step; the prompt version says which one filed the claim.
const sourceOf = (r: ReviewRow) => (r.version.startsWith("video-") ? "Videos" : r.version.startsWith("stream-") ? "Live streams" : r.stage === "arguments" ? "Articles" : r.stage);

/** Per source, the review row of the newest prompt: older prompts' scores would drag today's picture down. */
function latestReviews(reviews: ReviewRow[]): (ReviewRow & { source: string })[] {
  const by = new Map<string, ReviewRow & { source: string }>();
  for (const r of reviews) {
    const source = sourceOf(r);
    const cur = by.get(source);
    if (!cur || (r.lastAt ?? "") > (cur.lastAt ?? "")) by.set(source, { ...r, source });
  }
  return [...by.values()].sort((a, b) => b.reviewed - a.reviewed);
}

function Stat({ value, label, sub, tone = "" }: { value: string; label: string; sub: string; tone?: string }) {
  return (
    <div className="rounded-lg border border-line bg-bg px-4 py-3">
      <div className={`text-[22px] font-semibold tabular-nums ${tone}`}>{value}</div>
      <div className="text-[13px] font-medium text-ink">{label}</div>
      <div className="mt-0.5 text-[12px] leading-snug text-ink-faint">{sub}</div>
    </div>
  );
}

/** Three answers up front: are filed claims good, how often does code catch the agent, and is the merge guard busy. */
function QualitySummary({ reviews, drops, agents, drafted }: { reviews: ReviewRow[]; drops: DropReason[]; agents: AgentRow[]; drafted: number }) {
  const latest = latestReviews(reviews);
  const reviewed = latest.reduce((x, r) => x + r.reviewed, 0);
  const pass = reviewed ? latest.reduce((x, r) => x + r.pass * r.reviewed, 0) / reviewed : null;
  const sum = (step: string) => drops.filter((d) => d.step === step).reduce((x, d) => x + d.count, 0);
  const thrownOut = drops.filter((d) => d.step === "arguments" && explainDrop(d.step, d.reason).title === "Claim thrown out").reduce((x, d) => x + d.count, 0);
  return (
    <div className="grid gap-3 sm:grid-cols-3" data-quality-summary>
      <Stat
        value={pass === null ? "-" : pct(pass)}
        label="Claims pass review"
        tone={pass !== null && pass < 0.8 ? "text-warn" : "text-bull"}
        sub={pass === null ? "No claims reviewed yet." : `Correct on every check below: ${latest.map((r) => `${r.source.toLowerCase()} ${pct(r.pass)} of ${n(r.reviewed)}`).join(", ")} sampled claims, newest prompts.`}
      />
      <Stat
        value={n(sum("arguments"))}
        label="Mistakes caught by code"
        sub={`Bad quotes, speakers and dates removed from ${n(drafted)} drafted claims; ${n(thrownOut)} claims thrown out whole.`}
      />
      <Stat value={n(sum("resolve"))} label="Wrong merges blocked" sub={`Times the resolver called two different claims the same, out of ${n(stepCalls(agents, "resolve"))} pairs compared.`} />
    </div>
  );
}

/** Pass rate of each review check for the newest prompt, as bars with what the check asks. */
function ReviewChecks({ reviews }: { reviews: ReviewRow[] }) {
  const latest = latestReviews(reviews);
  if (!latest.length) return null;
  return (
    <Section title="Where filed claims go wrong" note="A review agent rereads a sample of filed claims against their source and answers six questions. Below 80% is highlighted.">
      <div className="grid gap-x-8 gap-y-5 p-4 md:grid-cols-2">
        {latest.map((r) => (
          <div key={r.source} data-review-checks={r.source}>
            <div className="mb-2 text-[13px] text-ink-faint">
              <span className="font-medium text-ink">{r.source}</span> · {pct(r.pass)} pass all · prompt {r.version}, judged by review {r.judge} · {n(r.reviewed)} claims · last <Ago iso={r.lastAt} />
            </div>
            <ul className="space-y-2">
              {Object.entries(REVIEW_CHECKS).map(([key, [label, meaning]]) => {
                const x = r[key as keyof typeof REVIEW_CHECKS & keyof ReviewRow] as number | null;
                if (x === null || x === undefined) return null;
                return (
                  <li key={key} className="grid grid-cols-[96px_1fr_44px] items-center gap-3" title={meaning}>
                    <span className="text-[13px] text-ink">{label}</span>
                    <span className="h-2 overflow-hidden rounded-full bg-sunk">
                      <span className={`block h-full rounded-full ${x < 0.8 ? "bg-warn" : "bg-bull"}`} style={{ width: pct(x) }} />
                    </span>
                    <span className={`text-right text-[13px] tabular-nums ${x < 0.8 ? "text-warn" : "text-ink-soft"}`}>{pct(x)}</span>
                    <span className="col-start-2 col-end-4 -mt-1 text-[12px] text-ink-faint">{meaning}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </Section>
  );
}

/** One agent's drops merged by plain-language rule, largest first, with a bar per rule. */
function DropGroup({ step, info, drops, calls }: { step: string; info: AgentChecks; drops: DropReason[]; calls: number }) {
  const rows = new Map<string, { title: string; meaning: string | null; count: number; lastAt: string }>();
  for (const d of drops) {
    const e = explainDrop(d.step, d.reason);
    const cur = rows.get(e.title + e.meaning) ?? { ...e, count: 0, lastAt: d.lastAt };
    rows.set(e.title + e.meaning, { ...cur, count: cur.count + d.count, lastAt: d.lastAt > cur.lastAt ? d.lastAt : cur.lastAt });
  }
  const list = [...rows.values()].sort((a, b) => b.count - a.count);
  const max = Math.max(1, ...list.map((r) => r.count));
  const total = list.reduce((x, r) => x + r.count, 0);
  const k = KIND[info.kind];
  return (
    <div className="p-4" data-drop-group={step}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-[15px] font-semibold text-ink">{info.title}</h3>
        <span className={`rounded-sm px-1.5 text-[11px] font-medium ${k.chip}`}>{k.label}</span>
        <span className="text-[13px] text-ink-faint tabular-nums">
          {n(total)} {calls ? `across ${n(calls)} ${step} calls` : ""}
        </span>
      </div>
      <p className="mt-1 max-w-3xl text-[13px] leading-snug text-ink-soft">{info.intro}</p>
      {list.length === 0 ? (
        <p className="mt-3 text-[13px] text-ink-faint">Nothing rejected.</p>
      ) : (
        <ul className="mt-3 space-y-2.5">
          {list.map((r) => (
            <li key={r.title + r.meaning} className="grid grid-cols-[minmax(0,1fr)_minmax(80px,220px)_48px_70px] items-center gap-3" data-drop={r.title}>
              <span className="min-w-0">
                <span className="block truncate text-[13.5px] text-ink">{r.title}</span>
                {r.meaning && <span className="block text-[12px] leading-snug text-ink-faint">{r.meaning}</span>}
              </span>
              <span className="h-2 overflow-hidden rounded-full bg-sunk">
                <span className={`block h-full rounded-full ${k.bar}`} style={{ width: `${(100 * r.count) / max}%` }} />
              </span>
              <span className="text-right text-[13px] tabular-nums text-ink">{n(r.count)}</span>
              <span className="text-right text-[12px] whitespace-nowrap text-ink-faint">
                <Ago iso={r.lastAt} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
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
          <QualitySummary reviews={reviews} drops={drops} agents={agents} drafted={totals.drafted ?? 0} />
          <ReviewChecks reviews={reviews} />
          <Section
            title="What the code checks rejected"
            note="Every agent answer passes through code checks before anything is saved. Grouped by agent, with what each rule means. Bars are relative within each agent."
          >
            <div className="divide-y divide-line">
              {Object.entries(CHECKS).map(([step, info]) => (
                <DropGroup key={step} step={step} info={info} drops={drops.filter((d) => d.step === step)} calls={stepCalls(agents, step)} />
              ))}
              {drops.some((d) => !CHECKS[d.step]) && (
                <DropGroup step="other" info={{ title: "Other agents", kind: "caught", intro: "Checks on agents without a description yet.", rules: [] }} drops={drops.filter((d) => !CHECKS[d.step])} calls={0} />
              )}
            </div>
          </Section>
          <details className="group">
            <summary className="cursor-pointer text-[13px] font-medium text-ink-soft select-none hover:text-ink">Detail for prompt work: review scores by version and eval runs</summary>
            <div className="mt-4 space-y-8">
        <Section
          title="Review scores by prompt version"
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
          </details>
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
