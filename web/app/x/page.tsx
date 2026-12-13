import Link from "next/link";
import { pool } from "@/lib/db";
import { formatAgo } from "@/lib/format";
import { X } from "@/lib/pipelines/x";
import { X_PAGE, X_TABS, listCrowd, listPosts, listRuns, listTopics, type CrowdFilter, type PostStage, type XTab } from "@/lib/x-data";
import { xLive, type LiveLine } from "@/lib/x-live";

export const dynamic = "force-dynamic";
export const metadata = { title: "X · Fiber" };

type Sp = Record<string, string | string[] | undefined>;
type Query = { tab: XTab; q: string; handle: string; topic: string; stage: string; status: string; origin: string; show: number };

const TAB_LABEL: Record<XTab, string> = { posts: "Posts", topics: "Topics", crowd: "Crowd", runs: "Apify runs" };
/** Which tab shows the data behind each pipeline step. */
const STEP_TAB: Record<string, XTab> = { crowd: "crowd", read: "runs", trends: "topics", topics: "topics", search: "runs", grow: "crowd", claims: "posts", records: "crowd" };
const DOT: Record<LiveLine["tone"], string> = { live: "var(--bull)", warn: "var(--warn)", idle: "var(--ink-faint)" };
const STAGE_LABEL: Record<PostStage, string> = { read: "Read for claims", waiting: "Waiting", out: "Dropped at triage" };
const STAGE_TONE: Record<PostStage, string> = { read: "text-bull", waiting: "text-ink", out: "text-ink-faint" };

const num = (n: number) => n.toLocaleString("en-US");
const usd = (n: number | null) => (n === null ? "—" : `$${n.toFixed(4)}`);
const when = (iso: string | null, now: number) => (iso ? formatAgo(iso, now) : "never");
const stamp = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ");

function href(q: Query, change: Partial<Query>): string {
  const next = { ...q, ...change };
  const p = new URLSearchParams();
  if (next.tab !== "posts") p.set("tab", next.tab);
  for (const k of ["q", "handle", "topic", "stage", "status", "origin"] as const) if (next[k]) p.set(k, next[k]);
  if (next.show > X_PAGE) p.set("show", String(next.show));
  return p.size ? `/x?${p}` : "/x";
}

async function liveOrNull(): Promise<Record<string, LiveLine> | null> {
  return Promise.race([
    xLive().catch((e) => (console.error(e), null)),
    new Promise<null>((r) => setTimeout(() => r(null), 5000)),
  ]);
}

function Chip({ to, on, children }: { to: string; on: boolean; children: React.ReactNode }) {
  return (
    <Link href={to} aria-pressed={on} role="button" className={`rounded-full border px-2.5 py-1 text-[12px] font-medium ${on ? "border-ink text-ink" : "border-line text-ink-soft hover:text-ink"}`}>
      {children}
    </Link>
  );
}

async function Posts({ q, now }: { q: Query; now: number }) {
  const stage = (["read", "waiting", "out"] as const).find((s) => s === q.stage) ?? null;
  const { posts, total, more } = await listPosts(pool, { q: q.q || null, handle: q.handle || null, topic: q.topic || null, stage }, q.show);
  const filtered = Boolean(q.q || q.handle || q.topic || stage);
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[13px] text-ink-soft">
          <span className="font-medium text-ink tabular-nums">{num(total)}</span> posts{filtered ? " match" : ""}
          {q.handle && <> · by <span className="text-ink">@{q.handle}</span></>}
          {q.topic && <> · on <span className="text-ink">{q.topic}</span></>}
          {filtered && <> · <Link href={href(q, { q: "", handle: "", topic: "", stage: "", show: X_PAGE })} className="text-accent hover:underline">clear</Link></>}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Chip to={href(q, { stage: "", show: X_PAGE })} on={!stage}>All</Chip>
          {(["read", "waiting", "out"] as const).map((s) => (
            <Chip key={s} to={href(q, { stage: s, show: X_PAGE })} on={stage === s}>{STAGE_LABEL[s]}</Chip>
          ))}
          <form action="/x" role="search" className="flex items-center">
            {q.handle && <input type="hidden" name="handle" value={q.handle} />}
            {q.topic && <input type="hidden" name="topic" value={q.topic} />}
            {stage && <input type="hidden" name="stage" value={stage} />}
            <label htmlFor="x-q" className="sr-only">Search posts</label>
            <input id="x-q" name="q" type="search" defaultValue={q.q} placeholder="Search post text" className="w-52 rounded-md border border-line bg-bg px-2 py-1 text-[13px]" />
          </form>
        </div>
      </div>
      {posts.length === 0 ? (
        <p className="rounded-xl border border-line bg-bg p-6 text-[14px] text-ink-soft">No posts{filtered ? " match" : " yet"}.</p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg">
          {posts.map((p) => (
            <li key={p.id} className="px-4 py-3" data-x-post={p.id}>
              <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
                <Link href={href(q, { handle: p.handle, show: X_PAGE })} className="font-medium text-ink hover:underline">{p.name ?? p.handle}</Link>
                <span className="text-ink-faint">@{p.handle}</span>
                <span className="text-[11px] text-ink-faint">{p.crowd ? "crowd" : "topic search"}</span>
                <span className="ml-auto flex items-baseline gap-3 text-[12px] text-ink-faint tabular-nums">
                  {p.likes !== null && <span>♥ {num(p.likes)}</span>}
                  <a href={p.url} target="_blank" rel="noreferrer" className="hover:text-ink hover:underline">{when(p.publishedAt ?? p.ingestedAt, now)}</a>
                </span>
              </div>
              <p className="mt-1 line-clamp-4 text-[14px] leading-snug whitespace-pre-line text-ink">{p.body}</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
                <span className={STAGE_TONE[p.stage]}>{STAGE_LABEL[p.stage]}</span>
                {p.claims > 0 && <span className="text-ink-soft">{p.claims} {p.claims === 1 ? "claim" : "claims"}</span>}
                {p.authorId && <Link href={`/people/${encodeURIComponent(p.authorId)}`} className="text-ink-soft hover:text-ink hover:underline">speaker page</Link>}
                {p.topics.map((t) => (
                  <Link key={t.id} href={href(q, { topic: t.id, show: X_PAGE })} className="rounded-md bg-surface px-1.5 py-0.5 text-ink-soft hover:text-ink">{t.name}</Link>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
      {more && (
        <div className="flex justify-center">
          <Link href={href(q, { show: q.show + X_PAGE })} scroll={false} className="rounded-md border border-line px-4 py-2 text-[13px] font-semibold text-ink-soft hover:text-ink">Show more</Link>
        </div>
      )}
    </section>
  );
}

async function Topics({ q, now }: { q: Query; now: number }) {
  const topics = await listTopics(pool);
  return (
    <section className="space-y-3">
      <p className="text-[13px] text-ink-soft">Topics X posts mention, and the daily all-of-X search for each. Busiest in the last 24 hours first.</p>
      <div className="overflow-x-auto rounded-xl border border-line bg-bg">
        <table className="w-full text-[13px]">
          <thead className="text-left text-[12px] text-ink-faint">
            <tr className="border-b border-line">
              <th className="px-3 py-2 font-medium">Topic</th>
              <th className="px-3 py-2 text-right font-medium">Posts 24h</th>
              <th className="px-3 py-2 text-right font-medium">Posts 7d</th>
              <th className="px-3 py-2 text-right font-medium">Authors 7d</th>
              <th className="px-3 py-2 font-medium">Last search</th>
              <th className="px-3 py-2 text-right font-medium">Searches</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {topics.map((t) => (
              <tr key={t.id} className={t.status === "retracted" ? "text-ink-faint" : "text-ink"}>
                <td className="px-3 py-2">
                  <Link href={href(q, { tab: "posts", topic: t.id, show: X_PAGE })} className="font-medium hover:underline">{t.name}</Link>
                  <span className="ml-2 text-[11px] text-ink-faint">{t.id}{t.status === "retracted" ? " · retracted" : ""}</span>
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{num(t.posts24h)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{num(t.posts7d)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{num(t.authors7d)}</td>
                <td className={`px-3 py-2 ${t.lastSearchError ? "text-bear" : "text-ink-soft"}`} title={t.lastSearchError ?? undefined}>
                  {t.lastSearchAt ? `${when(t.lastSearchAt, now)} · ${t.lastSearchItems ?? 0} found${t.lastSearchError ? " · failed" : ""}` : "not searched"}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{t.searches}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

async function Crowd({ q, now }: { q: Query; now: number }) {
  const f: CrowdFilter = {
    status: (["active", "dormant", "removed"] as const).find((s) => s === q.status) ?? null,
    origin: (["seed", "auto", "owner"] as const).find((s) => s === q.origin) ?? null,
  };
  const rows = await listCrowd(pool, f);
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[13px] text-ink-soft">
          <span className="font-medium text-ink tabular-nums">{rows.length}</span> accounts read on the crowd schedule. Seeds are followed people; auto accounts were added from topic search.
        </p>
        <div className="flex flex-wrap gap-2">
          <Chip to={href(q, { status: "" })} on={!f.status}>Any status</Chip>
          {(["active", "dormant", "removed"] as const).map((s) => <Chip key={s} to={href(q, { status: s })} on={f.status === s}>{s}</Chip>)}
          <span className="w-2" />
          <Chip to={href(q, { origin: "" })} on={!f.origin}>Any origin</Chip>
          {(["seed", "auto", "owner"] as const).map((s) => <Chip key={s} to={href(q, { origin: s })} on={f.origin === s}>{s}</Chip>)}
        </div>
      </div>
      <div className="overflow-x-auto rounded-xl border border-line bg-bg">
        <table className="w-full text-[13px]">
          <thead className="text-left text-[12px] text-ink-faint">
            <tr className="border-b border-line">
              <th className="px-3 py-2 font-medium">Account</th>
              <th className="px-3 py-2 text-right font-medium">Followers</th>
              <th className="px-3 py-2 font-medium">Origin</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 text-right font-medium">Posts</th>
              <th className="px-3 py-2 font-medium">Last post</th>
              <th className="px-3 py-2 text-right font-medium">Claims</th>
              <th className="px-3 py-2 font-medium">Added</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((a) => (
              <tr key={a.handle} className={a.status === "active" ? "text-ink" : "text-ink-faint"}>
                <td className="px-3 py-2">
                  <Link href={href(q, { tab: "posts", handle: a.handle, status: "", origin: "", show: X_PAGE })} className="font-medium hover:underline">@{a.handle}</Link>
                  {a.name && <span className="ml-2 text-ink-soft">{a.name}</span>}
                  {a.entityId && <Link href={`/people/${encodeURIComponent(a.entityId)}`} className="ml-2 text-[11px] text-ink-faint hover:text-ink hover:underline">speaker</Link>}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{a.followers === null ? "—" : num(a.followers)}</td>
                <td className="px-3 py-2">{a.origin}</td>
                <td className="px-3 py-2">{a.status}</td>
                <td className="px-3 py-2 text-right tabular-nums">{num(a.posts)}</td>
                <td className="px-3 py-2 text-ink-soft">{when(a.lastPostAt, now)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{num(a.claims)}</td>
                <td className="max-w-[28ch] truncate px-3 py-2 text-ink-soft" title={a.addedReason ?? undefined}>
                  {when(a.addedAt, now)}{a.addedReason ? ` · ${a.addedReason}` : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

async function Runs({ q, now }: { q: Query; now: number }) {
  const { runs, more, usage, spend } = await listRuns(pool, q.show);
  const check = usage[0];
  return (
    <section className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ["Today (UTC)", `${num(spend.todayItems)} posts`, usd(spend.todayUsd)],
          ["This month", `${num(spend.monthItems)} posts`, usd(spend.monthUsd)],
          ["Apify says", check ? usd(check.actualUsd) : "not checked", check ? `estimate ${usd(check.estimatedUsd)} · ${when(check.checkedAt, now)}` : ""],
          ["Warning", check?.warning ?? "none", ""],
        ].map(([label, big, small]) => (
          <div key={label} className="rounded-xl border border-line bg-bg px-4 py-3">
            <p className="text-[12px] text-ink-faint">{label}</p>
            <p className={`mt-0.5 text-[16px] font-medium ${label === "Warning" && check?.warning ? "text-warn" : "text-ink"}`}>{big}</p>
            {small && <p className="text-[12px] text-ink-soft">{small}</p>}
          </div>
        ))}
      </div>
      <div className="overflow-x-auto rounded-xl border border-line bg-bg">
        <table className="w-full text-[13px]">
          <thead className="text-left text-[12px] text-ink-faint">
            <tr className="border-b border-line">
              <th className="px-3 py-2 font-medium">Started (UTC)</th>
              <th className="px-3 py-2 font-medium">Pass</th>
              <th className="px-3 py-2 font-medium">Target</th>
              <th className="px-3 py-2 text-right font-medium">Posts</th>
              <th className="px-3 py-2 text-right font-medium">Cost</th>
              <th className="px-3 py-2 font-medium">Result</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {runs.map((r) => (
              <tr key={r.id} className="text-ink">
                <td className="px-3 py-2 whitespace-nowrap tabular-nums text-ink-soft" title={when(r.startedAt, now)}>{stamp(r.startedAt)}</td>
                <td className="px-3 py-2">{r.pass}</td>
                <td className="max-w-[40ch] truncate px-3 py-2" title={r.target}>
                  {r.pass === "topic" && r.target !== "—" ? (
                    <Link href={href(q, { tab: "posts", topic: r.target, show: X_PAGE })} className="hover:underline">{r.target}</Link>
                  ) : (
                    <>{r.target}{r.accounts > 0 && <span className="ml-1 text-ink-faint">({r.accounts} accounts)</span>}</>
                  )}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{num(r.items)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{usd(r.costUsd)}</td>
                <td className={`max-w-[36ch] truncate px-3 py-2 ${r.error && r.error !== "stalled" ? "text-bear" : "text-ink-soft"}`} title={r.error ?? undefined}>{r.error ?? "ok"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {more && (
        <div className="flex justify-center">
          <Link href={href(q, { show: q.show + X_PAGE })} scroll={false} className="rounded-md border border-line px-4 py-2 text-[13px] font-semibold text-ink-soft hover:text-ink">Show more</Link>
        </div>
      )}
    </section>
  );
}

/** Everything the X pipeline has done: each step's state today, then its posts, topics, crowd and Apify runs. */
export default async function XPage({ searchParams }: { searchParams: Promise<Sp> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string).trim().slice(0, 200) : "");
  const q: Query = {
    tab: X_TABS.find((t) => t === one("tab")) ?? "posts",
    q: one("q"),
    handle: one("handle").replace(/^@/, "").toLowerCase(),
    topic: one("topic"),
    stage: one("stage"),
    status: one("status"),
    origin: one("origin"),
    show: Math.min(Math.max(Number.parseInt(one("show"), 10) || X_PAGE, X_PAGE), 1000),
  };
  const now = Date.now();
  const live = await liveOrNull();
  const Tab = { posts: Posts, topics: Topics, crowd: Crowd, runs: Runs }[q.tab];

  return (
    <div className="space-y-5" data-x>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">X</h1>
          <p className="mt-1 max-w-[70ch] text-[13px] text-ink-faint">
            What people say on X: the crowd Fiber reads, the topics it searches all of X for, every post it stored and every Apify run it paid for.
          </p>
        </div>
        <Link href="/pipeline?section=x" className="text-[13px] text-accent hover:underline">How each step works →</Link>
      </div>

      <ol className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {X.steps.map((s, i) => {
          const l = s.live ? live?.[s.live] : undefined;
          return (
            <li key={s.id}>
              <Link href={href(q, { tab: STEP_TAB[s.id] ?? "posts", show: X_PAGE })} className="block h-full rounded-xl border border-line bg-bg px-3 py-2.5 hover:border-ink-faint">
                <p className="flex items-center gap-2 text-[13px] font-medium text-ink">
                  <span className="size-2 shrink-0 rounded-full" style={{ background: DOT[l?.tone ?? "idle"] }} />
                  <span className="text-ink-faint tabular-nums">{i + 1}</span> {s.title}
                </p>
                <p className="mt-1 text-[12px] leading-snug text-ink-soft">{l?.line ?? "no live data"}</p>
              </Link>
            </li>
          );
        })}
      </ol>

      <nav className="flex gap-1 border-b border-line" aria-label="X data">
        {X_TABS.map((t) => (
          <Link
            key={t}
            href={href({ ...q, q: "", handle: "", topic: "", stage: "", status: "", origin: "" }, { tab: t, show: X_PAGE })}
            aria-current={q.tab === t ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-[14px] ${q.tab === t ? "border-ink font-medium text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}
          >
            {TAB_LABEL[t]}
          </Link>
        ))}
      </nav>

      <Tab q={q} now={now} />
    </div>
  );
}
