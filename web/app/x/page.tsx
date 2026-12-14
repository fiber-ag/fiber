import Link from "next/link";
import { pool } from "@/lib/db";
import { formatAgo } from "@/lib/format";
import {
  X_PAGE, X_TABS, hotTopics, listCrowd, listPosts, listRuns, xSummary,
  type CrowdFilter, type CrowdRow, type PostStage, type XSummary, type XTab,
} from "@/lib/x-data";

export const dynamic = "force-dynamic";
export const metadata = { title: "X · Fiber" };

type Sp = Record<string, string | string[] | undefined>;
type Query = { tab: XTab; q: string; handle: string; topic: string; stage: string; status: string; origin: string; show: number };

const TAB_LABEL: Record<XTab, string> = { topics: "Hot topics", posts: "All posts", people: "People", spend: "Spend" };
const TAB_HINT: Record<XTab, string> = {
  topics: "What people on X talked about this week, busiest first, with the most-liked posts on each.",
  posts: "Every X post Fiber stored, newest first. Click a name or a topic to see only theirs.",
  people: "The crowd: accounts Fiber reads every few hours. It starts with the people you follow and grows with accounts that post popular takes on a hot topic.",
  spend: "Every paid fetch from X (through Apify), what it brought back and what it cost.",
};
const STAGE_LABEL: Record<PostStage, string> = { read: "Read by Fiber", waiting: "Waiting to be read", out: "Skipped: no known topic or name" };
const STAGE_TONE: Record<PostStage, string> = { read: "text-bull", waiting: "text-ink", out: "text-ink-faint" };
const ORIGIN_LABEL: Record<CrowdRow["origin"], string> = { seed: "You follow", auto: "Found via a topic", owner: "Added by hand" };
const STATUS_LABEL: Record<CrowdRow["status"], string> = { active: "Reading", dormant: "Quiet 30+ days", removed: "Removed" };
const PASS_LABEL: Record<string, string> = { fresh: "Read crowd: new posts", backfill: "Read crowd: catch up", topic: "Search all of X for a topic" };
const DAILY_CAP_USD = Number(process.env.FIBER_X_DAILY_USD) || 0.55;

const num = (n: number) => n.toLocaleString("en-US");
const usd = (n: number | null) => (n === null ? "—" : `$${n.toFixed(2)}`);
const when = (iso: string | null, now: number) => (iso ? formatAgo(iso, now) : "never");
const stamp = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ");
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

function href(q: Query, change: Partial<Query>): string {
  const next = { ...q, ...change };
  const p = new URLSearchParams();
  if (next.tab !== "topics") p.set("tab", next.tab);
  for (const k of ["q", "handle", "topic", "stage", "status", "origin"] as const) if (next[k]) p.set(k, next[k]);
  if (next.show > X_PAGE) p.set("show", String(next.show));
  return p.size ? `/x?${p}` : "/x";
}
const clean = { q: "", handle: "", topic: "", stage: "", status: "", origin: "", show: X_PAGE };

function Chip({ to, on, children }: { to: string; on: boolean; children: React.ReactNode }) {
  return (
    <Link href={to} aria-pressed={on} role="button" className={`rounded-full border px-2.5 py-1 text-[12px] font-medium ${on ? "border-ink text-ink" : "border-line text-ink-soft hover:text-ink"}`}>
      {children}
    </Link>
  );
}

/** The four steps of the X pipeline, as one sentence each, over the last 24 hours. */
function Flow({ s, q, now }: { s: XSummary; q: Query; now: number }) {
  const steps: { n: number; title: string; big: string; small: string; tab: XTab }[] = [
    { n: 1, title: "Read the crowd", big: plural(s.readPosts, "post"), small: `fetched from the ${num(s.accounts)} accounts Fiber follows on X`, tab: "people" },
    { n: 2, title: "Spot what's hot", big: plural(s.topicsLive, "topic"), small: `being tracked, ${num(s.topicsNew)} new. AI picks them from what everyone is posting; none are fixed`, tab: "topics" },
    { n: 3, title: "Hear everyone on it", big: plural(s.searchPosts, "post"), small: `found searching all of X for ${plural(s.topicsSearched, "hot topic")}, from anyone with 1,000+ followers`, tab: "posts" },
    { n: 4, title: "Turn talk into claims", big: plural(s.claims, "claim"), small: `pulled from ${plural(s.people, "person", "people")}'s posts. ${num(s.predictions)} predictions tracked in total`, tab: "posts" },
  ];
  const over = s.todayUsd > DAILY_CAP_USD * 0.999;
  return (
    <section className="space-y-2">
      <h2 className="text-[13px] font-medium text-ink-faint">Last 24 hours</h2>
      <ol className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {steps.map((st) => (
          <li key={st.n} className="relative">
            <Link href={href({ ...q, ...clean }, { tab: st.tab })} className="block h-full rounded-xl border border-line bg-bg px-4 py-3 hover:border-ink-faint">
              <p className="text-[12px] text-ink-faint">
                Step {st.n} · {st.title}
              </p>
              <p className="mt-1 text-[22px] leading-tight font-light text-ink tabular-nums">{st.big}</p>
              <p className="mt-1 text-[12px] leading-snug text-ink-soft">{st.small}</p>
            </Link>
            {st.n < 4 && <span aria-hidden className="absolute top-1/2 -right-2 z-10 hidden -translate-y-1/2 text-ink-faint xl:block">→</span>}
          </li>
        ))}
      </ol>
      <p className="text-[12px] text-ink-soft">
        Spent <span className={over ? "font-medium text-warn" : "text-ink"}>{usd(s.todayUsd)}</span> of the {usd(DAILY_CAP_USD)} daily limit today (UTC) ·{" "}
        {usd(s.monthUsd)} this month · Apify&apos;s own bill says {usd(s.billUsd)} · last fetch {when(s.lastRunAt, now)}
        {s.warning && <span className="text-warn"> · {s.warning}</span>}
      </p>
    </section>
  );
}

async function Topics({ q, now }: { q: Query; now: number }) {
  const topics = await hotTopics(pool);
  if (topics.length === 0) return <p className="rounded-xl border border-line bg-bg p-6 text-[14px] text-ink-soft">No one has posted on a tracked topic this week.</p>;
  return (
    <ul className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {topics.map((t, i) => (
        <li key={t.id} className="flex flex-col rounded-xl border border-line bg-bg" data-x-topic={t.id}>
          <div className="border-b border-line px-4 py-3">
            <p className="flex items-baseline gap-2">
              <span className="text-[12px] text-ink-faint tabular-nums">#{i + 1}</span>
              <Link href={`/topics/${encodeURIComponent(t.id)}`} className="text-[16px] font-medium text-ink hover:underline">{t.name}</Link>
            </p>
            <p className="mt-0.5 text-[12px] text-ink-soft">
              {plural(t.posts24h, "post")} today · {plural(t.posts7d, "post")} this week · {plural(t.authors7d, "person", "people")} talking
            </p>
          </div>
          <ul className="flex-1 divide-y divide-line">
            {t.top.map((p) => (
              <li key={p.id} className="px-4 py-2.5">
                <p className="flex items-baseline gap-2 text-[12px]">
                  <Link href={href({ ...q, ...clean }, { tab: "posts", handle: p.handle })} className="font-medium text-ink hover:underline">{p.name ?? p.handle}</Link>
                  <span className="truncate text-ink-faint">@{p.handle}</span>
                  <a href={p.url} target="_blank" rel="noreferrer" className="ml-auto shrink-0 text-ink-faint tabular-nums hover:text-ink">
                    {p.likes !== null ? `♥ ${num(p.likes)} · ` : ""}{when(p.at, now)}
                  </a>
                </p>
                <p className="mt-0.5 line-clamp-2 text-[13px] leading-snug text-ink">{p.body}</p>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2 text-[12px]">
            <span className={t.lastSearchError ? "text-bear" : "text-ink-faint"} title={t.lastSearchError ?? undefined}>
              {t.lastSearchAt ? `Searched all of X ${when(t.lastSearchAt, now)}: ${num(t.lastSearchItems ?? 0)} found${t.lastSearchError ? ", failed" : ""}` : "Only seen in the crowd's posts so far"}
            </span>
            <Link href={href({ ...q, ...clean }, { tab: "posts", topic: t.id })} className="font-medium text-accent hover:underline">All posts →</Link>
          </div>
        </li>
      ))}
    </ul>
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
          {filtered && <> · <Link href={href(q, clean)} className="text-accent hover:underline">show all</Link></>}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Chip to={href(q, { stage: "", show: X_PAGE })} on={!stage}>All</Chip>
          {(["read", "waiting", "out"] as const).map((s) => (
            <Chip key={s} to={href(q, { stage: s, show: X_PAGE })} on={stage === s}>{STAGE_LABEL[s]}</Chip>
          ))}
          <form action="/x" role="search" className="flex items-center">
            <input type="hidden" name="tab" value="posts" />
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
                <span className="text-[11px] text-ink-faint">{p.crowd ? "in the crowd" : "found by topic search"}</span>
                <span className="ml-auto flex items-baseline gap-3 text-[12px] text-ink-faint tabular-nums">
                  {p.likes !== null && <span>♥ {num(p.likes)}</span>}
                  <a href={p.url} target="_blank" rel="noreferrer" className="hover:text-ink hover:underline">{when(p.publishedAt ?? p.ingestedAt, now)} ↗</a>
                </span>
              </div>
              <p className="mt-1 line-clamp-4 text-[14px] leading-snug whitespace-pre-line text-ink">{p.body}</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
                <span className={STAGE_TONE[p.stage]}>{STAGE_LABEL[p.stage]}</span>
                {p.claims > 0 && <span className="text-ink-soft">{plural(p.claims, "claim")}</span>}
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

async function People({ q, now }: { q: Query; now: number }) {
  const f: CrowdFilter = {
    status: (["active", "dormant", "removed"] as const).find((s) => s === q.status) ?? null,
    origin: (["seed", "auto", "owner"] as const).find((s) => s === q.origin) ?? null,
  };
  const rows = await listCrowd(pool, f);
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-1 text-[13px] text-ink-soft"><span className="font-medium text-ink tabular-nums">{rows.length}</span> accounts</span>
        <Chip to={href(q, { status: "" })} on={!f.status}>Any</Chip>
        {(["active", "dormant", "removed"] as const).map((s) => <Chip key={s} to={href(q, { status: s })} on={f.status === s}>{STATUS_LABEL[s]}</Chip>)}
        <span className="w-3" />
        <Chip to={href(q, { origin: "" })} on={!f.origin}>Any</Chip>
        {(["seed", "auto", "owner"] as const).map((s) => <Chip key={s} to={href(q, { origin: s })} on={f.origin === s}>{ORIGIN_LABEL[s]}</Chip>)}
      </div>
      <div className="overflow-x-auto rounded-xl border border-line bg-bg">
        <table className="w-full text-[13px]">
          <thead className="text-left text-[12px] text-ink-faint">
            <tr className="border-b border-line">
              <th className="px-3 py-2 font-medium">Account</th>
              <th className="px-3 py-2 text-right font-medium">Followers</th>
              <th className="px-3 py-2 font-medium">How added</th>
              <th className="px-3 py-2 font-medium">State</th>
              <th className="px-3 py-2 text-right font-medium">Posts stored</th>
              <th className="px-3 py-2 font-medium">Last post</th>
              <th className="px-3 py-2 text-right font-medium">Claims</th>
              <th className="px-3 py-2 font-medium">Added</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((a) => (
              <tr key={a.handle} className={a.status === "active" ? "text-ink" : "text-ink-faint"}>
                <td className="px-3 py-2">
                  <Link href={href({ ...q, ...clean }, { tab: "posts", handle: a.handle })} className="font-medium hover:underline">{a.name ?? `@${a.handle}`}</Link>
                  <span className="ml-2 text-ink-faint">@{a.handle}</span>
                  {a.entityId && <Link href={`/people/${encodeURIComponent(a.entityId)}`} className="ml-2 text-[11px] text-ink-faint hover:text-ink hover:underline">speaker</Link>}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{a.followers === null ? "—" : num(a.followers)}</td>
                <td className="px-3 py-2">{ORIGIN_LABEL[a.origin]}</td>
                <td className="px-3 py-2">{STATUS_LABEL[a.status]}</td>
                <td className="px-3 py-2 text-right tabular-nums">{num(a.posts)}</td>
                <td className="px-3 py-2 text-ink-soft">{when(a.lastPostAt, now)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{num(a.claims)}</td>
                <td className="px-3 py-2 text-ink-soft" title={a.addedReason ?? undefined}>{when(a.addedAt, now)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

async function Spend({ q, now }: { q: Query; now: number }) {
  const { runs, more } = await listRuns(pool, q.show);
  return (
    <section className="space-y-4">
      <div className="overflow-x-auto rounded-xl border border-line bg-bg">
        <table className="w-full text-[13px]">
          <thead className="text-left text-[12px] text-ink-faint">
            <tr className="border-b border-line">
              <th className="px-3 py-2 font-medium">When (UTC)</th>
              <th className="px-3 py-2 font-medium">What it did</th>
              <th className="px-3 py-2 font-medium">For</th>
              <th className="px-3 py-2 text-right font-medium">Posts back</th>
              <th className="px-3 py-2 text-right font-medium">Cost</th>
              <th className="px-3 py-2 font-medium">Result</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {runs.map((r) => (
              <tr key={r.id} className="text-ink">
                <td className="px-3 py-2 whitespace-nowrap tabular-nums text-ink-soft" title={when(r.startedAt, now)}>{stamp(r.startedAt)}</td>
                <td className="px-3 py-2">{PASS_LABEL[r.pass] ?? r.pass}</td>
                <td className="max-w-[40ch] truncate px-3 py-2" title={r.target}>
                  {r.pass === "topic" && r.target !== "—" ? (
                    <Link href={href({ ...q, ...clean }, { tab: "posts", topic: r.target })} className="hover:underline">{r.target}</Link>
                  ) : (
                    <>{r.accounts > 0 ? plural(r.accounts, "account") : r.target}<span className="ml-1 text-ink-faint">{r.accounts > 0 ? r.target : ""}</span></>
                  )}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{num(r.items)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{r.costUsd === null ? "—" : `$${r.costUsd.toFixed(4)}`}</td>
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

/** What people say on X: the day's flow in four steps, then the hot topics, every post, the crowd and the spend. */
export default async function XPage({ searchParams }: { searchParams: Promise<Sp> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string).trim().slice(0, 200) : "");
  const q: Query = {
    tab: X_TABS.find((t) => t === one("tab")) ?? "topics",
    q: one("q"),
    handle: one("handle").replace(/^@/, "").toLowerCase(),
    topic: one("topic"),
    stage: one("stage"),
    status: one("status"),
    origin: one("origin"),
    show: Math.min(Math.max(Number.parseInt(one("show"), 10) || X_PAGE, X_PAGE), 1000),
  };
  const now = Date.now();
  const summary = await xSummary(pool);
  const Tab = { topics: Topics, posts: Posts, people: People, spend: Spend }[q.tab];

  return (
    <div className="space-y-6" data-x>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">X</h1>
          <p className="mt-1 max-w-[72ch] text-[14px] text-ink-soft">
            Fiber watches X to learn what people are talking about. It reads a crowd of accounts, spots the topics they discuss most, searches all of X for what everyone says on each, and turns those opinions into claims.
          </p>
        </div>
        <Link href="/pipeline?section=x" className="text-[13px] text-accent hover:underline">How each step works →</Link>
      </div>

      <Flow s={summary} q={q} now={now} />

      <div>
        <nav className="flex flex-wrap gap-1 border-b border-line" aria-label="X data">
          {X_TABS.map((t) => (
            <Link
              key={t}
              href={href({ ...q, ...clean }, { tab: t })}
              aria-current={q.tab === t ? "page" : undefined}
              className={`-mb-px border-b-2 px-3 py-2 text-[14px] ${q.tab === t ? "border-accent font-medium text-accent" : "border-transparent text-ink-soft hover:text-ink"}`}
            >
              {TAB_LABEL[t]}
            </Link>
          ))}
        </nav>
        <p className="mt-3 text-[13px] text-ink-faint">{TAB_HINT[q.tab]}</p>
      </div>

      <Tab q={q} now={now} />
    </div>
  );
}
