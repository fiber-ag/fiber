"use client";

import Link from "next/link";
import styles from "./MonitorMap.module.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatAgo } from "@/lib/format";
import type { WorkerId, WorkerSnapshot } from "@/lib/pipeline-now";
import type { QueueCounts } from "@/lib/queues";
import { workerRows, type WorkerRow } from "@/lib/worker-status";

type Tone = "live" | "warn" | "planned";
type Stage = { id: string; title: string; icon: string; tone: Tone; status: string; detail: string; job: string; lastAt: number | null; href?: string };
/** The Postgres tables the loops hand work through. No loop calls another; each polls a table another one writes. */
const TABLES = ["items", "streams", "episodes", "claims", "lessons", "stories", "moves", "profiles"] as const;
type Table = (typeof TABLES)[number];
/** One process `pnpm start` runs (scripts/start.ts), on its own clock, beside all the others. */
type Lane = { id: string; badge: string; name: string; pace: string; job: string; reads: Table[]; writes: Table[]; stages: Stage[]; worker?: WorkerId; waiting?: number | null };
type Sample = { workers: Record<WorkerId, WorkerSnapshot>; at: number };

const ALERT = new Set<WorkerRow["status"]>(["Possibly stuck", "Pass errors", "Check queue"]);

function age(now: number, at: number) {
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`;
  return `${Math.floor(s / 86400)}d`;
}

/** The worker log state, refetched every 3 seconds while the tab is visible; the page itself refreshes far less often. */
function useWorkers(initial: Sample) {
  const [sample, setSample] = useState(initial);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    async function refresh() {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const r = await fetch("/api/monitor/workers", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) });
        if (!r.ok) throw new Error(r.statusText);
        setSample(await r.json());
        setOffline(false);
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      } finally {
        loading = false;
      }
    }
    const timer = setInterval(refresh, 3000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      controller.abort();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return { ...(sample.at > initial.at ? sample : initial), offline };
}

/** A stage counts as working when it wrote something in the last two minutes. */
const ACTIVE_MS = 120_000;
const n = (x: number) => x.toLocaleString("en-US");

const ICON = {
  rss: "M5 5a14 14 0 0 1 14 14M5 11a8 8 0 0 1 8 8M6 18h.01",
  video: "M3 6h12v12H3zM15 10l6-3v10l-6-3",
  x: "M4 4l16 16M20 4 4 20",
  layers: "M12 3 3 8l9 5 9-5zM3 13l9 5 9-5",
  filter: "M4 5h16l-6 8v6l-4-2v-4z",
  mic: "M9 4a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3",
  tag: "M3 12V4h8l10 10-8 8zM7.5 7.5h.01",
  spark: "M12 3v6M12 15v6M3 12h6M15 12h6M6 6l3 3M15 15l3 3M18 6l-3 3M9 15l-3 3",
  check: "M4 12l5 5L20 6",
  link: "M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1",
  db: "M4 6c0-2 16-2 16 0v12c0 2-16 2-16 0zM4 6c0 2 16 2 16 0M4 12c0 2 16 2 16 0",
  trend: "M3 17l6-6 4 4 8-8M15 7h6v6",
  id: "M4 5h16v14H4zM9 10a2 2 0 1 0 0 .01M7 16c.5-2 3.5-2 4 0M14 10h4M14 14h3",
  book: "M5 4h10a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h10",
  shield: "M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z",
  brush: "M14 4l6 6-8 8H6v-6zM4 20h6",
  play: "M3 5h18v14H3zM10 9l5 3-5 3z",
  gavel: "M14 4l6 6M11 7l6 6M8 10l6-6M15 13l-6 6M3 21h8",
  news: "M4 5h13v14H6a2 2 0 0 1-2-2zM17 9h3v8a2 2 0 0 1-2 2M8 9h5M8 13h5",
  person: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c1-4 4-6 8-6s7 2 8 6",
};


const DOT: Record<Tone, string> = { live: "var(--bull)", warn: "var(--warn)", planned: "var(--line)" };

function LoopBadge({ badge }: { badge: string }) {
  return (
    <span className={`grid h-[22px] min-w-[22px] shrink-0 place-items-center self-start rounded-full border bg-surface px-1.5 text-[11px] font-semibold tabular-nums ${badge === "cli" ? "border-dashed border-line text-ink-faint" : "border-line text-ink"}`}>
      {badge}
    </span>
  );
}

export type ArgueErrors = { articles: number; videos: number };

function lanes(t: Record<string, number | null>, failed: ArgueErrors, q: QueueCounts | null): Lane[] {
  const v = (k: string) => t[k] ?? 0;
  const sum = (...k: (keyof QueueCounts)[]) => (q ? k.reduce((a, x) => a + q[x], 0) : null);
  const errs = (k: string, ok = "live") => (v(k) ? `${n(v(k))} failed calls today` : ok);
  return [
    {
      id: "in", badge: "in", waiting: sum("videos"), name: "Ingest", pace: "poll + GPU box", job: "Brings things in. No model calls except naming videos.", reads: [], writes: ["items", "streams"],
      stages: [
        { id: "streams", title: "Live streams", icon: ICON.video, job: "Streamed news conversations, transcribed and cut into speaker turns on the GPU box", tone: "live", status: v("live_sessions") ? `${n(v("live_sessions"))} live now` : "GPU box", detail: `${n(v("sessions"))} sessions · ${n(v("segments"))} segments`, lastAt: t.last_segment_at },
        { id: "videos", title: "YouTube videos", icon: ICON.play, job: "Links an admin adds, transcribed on the GPU box; thumbnail and cards read in parallel to name the video", tone: v("videos_failed") ? "warn" : "live", status: v("videos_failed") ? `${n(v("videos_failed"))} failed` : "GPU box", detail: `${n(v("videos_fetched"))} of ${n(v("videos"))} transcribed · ${n(v("videos_pending"))} queued`, lastAt: t.last_video_at },
        { id: "articles", title: "Articles & RSS", icon: ICON.rss, job: "RSS and CoinGecko items the poller brings in, not repeat stories", tone: "live", status: "poll", detail: `${n(v("items"))} triaged in`, lastAt: t.last_item_at },
        { id: "x", title: "X", icon: ICON.x, job: "Crowd posts hourly; trends become topics; topics searched daily", tone: v("x_last_error_day") ? "warn" : "live", status: v("x_last_error_day") ? "last run failed" : "poll", detail: `${n(v("x_items_day"))} posts · $${v("x_cost_day").toFixed(4)}`, lastAt: t.last_x_at, href: "/pipeline?section=x" },
      ],
    },
    {
      id: "gate", badge: "1", worker: "gate", waiting: sum("gate", "full_text"), name: "gate", pace: "every 15s · 3 at once", job: "Admits market-relevant items and turns them into episodes.", reads: ["items"], writes: ["episodes"],
      stages: [
        { id: "gate", title: "Gate & full text", icon: ICON.filter, job: "A cheap model admits market-relevant items; short items get their full text; topics found once a day", tone: v("gate_errors_day") ? "warn" : "live", status: errs("gate_errors_day"), detail: `${n(v("gate_yes"))} of ${n(v("gated"))} admitted · ${n(v("full_texts"))} full texts`, lastAt: t.last_gate_at },
        { id: "episodes", title: "Episodes & spans", icon: ICON.layers, job: "Each admitted article and X post becomes an episode cut into spans", tone: "live", status: "code", detail: `${n(v("episodes"))} episodes · ${n(v("spans"))} spans`, lastAt: t.last_episode_at },
      ],
    },
    {
      id: "articles", badge: "2", worker: "articles", waiting: t.pending, name: "articles", pace: "every 15s · 2 at once", job: "Drafts claims from article and X episodes.", reads: ["episodes", "lessons"], writes: ["claims"],
      stages: [
        { id: "entities", title: "Entity recognition", icon: ICON.tag, job: "Registry aliases matched in each span before the model is called", tone: "live", status: "code", detail: `${n(v("mentions"))} mentions`, lastAt: t.last_episode_at },
        { id: "arguments", title: "Article arguments", icon: ICON.spark, job: "Drafts claims, premises and support/attack links, then re-reads flagged episodes", tone: failed.articles || v("gave_up") ? "warn" : "live", status: failed.articles ? `${n(failed.articles)} failed calls` : "live", detail: `${n(v("drafted") - v("drafted_windows"))} drafted · ${n(v("pending"))} pending`, lastAt: t.last_episode_call_at },
        { id: "merge", title: "Merge & checks", icon: ICON.check, job: "Code drops drafts whose quote is not in the source or that break a rule; the videos loop runs the same checks", tone: v("drops") ? "warn" : "live", status: v("drops") ? `${n(v("drops"))} parts dropped` : "code", detail: `${n(v("filed"))} filed`, lastAt: t.last_claim_at },
      ],
    },
    {
      id: "videos", badge: "3", worker: "videos", waiting: sum("noise", "live_windows", "video_windows"), name: "videos", pace: "every 10s · 2 videos at once", job: "Cleans stream and video transcripts and drafts claims from them.", reads: ["streams", "lessons"], writes: ["claims"],
      stages: [
        { id: "noise", title: "Noise removal", icon: ICON.filter, job: "Drop promos, prompting and replays from live streams; only conversation goes on", tone: v("noise_errors_day") ? "warn" : "live", status: errs("noise_errors_day"), detail: `${n(v("conversation"))} of ${n(v("stream_spans"))} conversation · ${n(v("noise_pending"))} pending`, lastAt: t.last_noise_at },
        { id: "speaker", title: "Speaker linking", icon: ICON.mic, job: "Links each voice the box named to a person, with its role and evidence", tone: "live", status: "live", detail: `${n(v("attributed"))} of ${n(v("voiced"))} turns attributed`, lastAt: t.last_speaker_at },
        { id: "identity", title: "Identity memory", icon: ICON.id, job: "Voiceprints and aliases across streams, stored each pass", tone: "live", status: v("identity_edits") ? `${n(v("identity_edits"))} edits` : "live", detail: `${n(v("voiceprints"))} voiceprints · ${n(v("aliases"))} aliases`, lastAt: t.last_identity_at },
        { id: "videoargs", title: "Video arguments", icon: ICON.spark, job: "Drafts claims from stream and video windows; videos run in parallel, windows of one video in order", tone: failed.videos ? "warn" : "live", status: failed.videos ? `${n(failed.videos)} failed calls` : "live", detail: `${n(v("drafted_windows"))} drafted from windows`, lastAt: t.last_window_call_at },
      ],
    },
    {
      id: "resolve", badge: "4", worker: "resolve", name: "resolve", pace: "every 15s · 2 at once", job: "Finds the same claim across sources.", reads: ["claims"], writes: ["claims"],
      stages: [
        { id: "resolve", title: "Resolution", icon: ICON.link, job: "SQL pre-filters pairs, Sonnet judges, references go on a global clock", tone: "live", status: "live", detail: `${n(v("pairs"))} pairs · ${n(v("merged"))} merged · ${n(v("re_reports"))} re-reports`, lastAt: t.last_resolve_at },
        { id: "publish", title: "Claims graph", icon: ICON.db, job: "Claims and edges, served at /feed and /api/claims", tone: "live", status: "Postgres", detail: `${n(v("live"))} live · ${n(v("links"))} links`, lastAt: t.last_claim_at },
      ],
    },
    {
      id: "stories", badge: "5", worker: "stories", waiting: sum("stories", "briefs"), name: "stories", pace: "every 30s · 1 brief at a time", job: "Files claims into stories and writes cited briefs.", reads: ["claims"], writes: ["stories"],
      stages: [
        { id: "stories", title: "Story desk", icon: ICON.news, job: "Files claims into stories, merges duplicates once a day, retires stale ones and writes cited briefs", tone: v("story_errors_day") ? "warn" : "live", status: v("story_errors_day") ? `${n(v("story_errors_day"))} failed calls today` : `${n(v("stories_open"))} open`, detail: `${n(v("briefs"))} briefs · ${n(v("stories_merged"))} merged · ${n(v("stories_closed"))} retired`, lastAt: t.last_story_at },
      ],
    },
    {
      id: "moves", badge: "5m", name: "moves", pace: "every 5 min · no model", job: "Prices what happened after each claim and story.", reads: ["claims", "stories"], writes: ["moves"],
      stages: [
        { id: "outcomes", title: "Outcomes", icon: ICON.trend, job: "Price move after each claim, vs a benchmark", tone: "live", status: "live", detail: `${n(v("moved"))} claims moved`, lastAt: null },
        { id: "storymoves", title: "Story moves", icon: ICON.trend, job: "Price move of each story's tokens since it opened, vs a benchmark", tone: "live", status: "live", detail: `${n(v("story_moves"))} moves · ${n(v("stories_moved"))} stories`, lastAt: t.last_story_move_at },
      ],
    },
    {
      id: "enrich", badge: "1h", name: "enrich + avatars", pace: "hourly", job: "Profiles for the people claims name.", reads: ["claims"], writes: ["profiles"],
      stages: [
        { id: "people", title: "People profiles", icon: ICON.person, job: "Roles, activities and avatars for the people claims name", tone: "live", status: "live", detail: `${n(v("people_enriched"))} profiles`, lastAt: t.last_enrich_at },
      ],
    },
    {
      id: "cli", badge: "1h", waiting: sum("review", "video_review", "verdicts", "clean"), name: "Quality checks", pace: "hourly", job: "Review, cleaning and verdicts.", reads: ["claims"], writes: ["claims", "lessons"],
      stages: [
        { id: "review", title: "Review agent", icon: ICON.shield, job: "Scores filed claims on quality checks. Hourly for all predictions plus a 10/hr sample of non-prediction calls", tone: v("review_errors") ? "warn" : "live", status: v("review_errors") ? `${n(v("review_errors"))} failed reviews` : "hourly", detail: `${n(v("reviewed"))} reviewed · ${v("reviewed") ? Math.round((100 * v("review_pass")) / v("reviewed")) : 0}% pass`, lastAt: t.last_review_at },
        { id: "clean", title: "Cleaning agent", icon: ICON.brush, job: "Typed edits from review findings; every edit a revision you can undo. Hourly", tone: v("clean_pending") ? "warn" : "live", status: v("clean_pending") ? `${n(v("clean_pending"))} waiting for a person` : "hourly", detail: `${n(v("clean_applied"))} applied · ${n(v("reextracted"))} re-extracted · ${n(v("clean_undone"))} undone`, lastAt: t.last_clean_at },
        { id: "verdicts", title: "Verdicts", icon: ICON.gavel, job: "Video claims checked true or false against prices or cited evidence. Hourly, predictions only", tone: v("verdict_errors_day") ? "warn" : "live", status: v("verdict_errors_day") ? `${n(v("verdict_errors_day"))} failed calls today` : "hourly", detail: `${n(v("verdicts_true"))} true · ${n(v("verdicts_false"))} false · ${n(v("verdicts"))} checked`, lastAt: t.last_verdict_at },
        { id: "lessons", title: "Working memory", icon: ICON.book, job: "Lessons review leaves behind; both argue loops read them on every call", tone: "live", status: `${n(v("lessons_active"))} active`, detail: `${n(v("context_calls"))} calls · ${n(v("lessons_retired"))} retired · ${n(v("lessons_promoted"))} promoted`, lastAt: t.last_lesson_at },
      ],
    },
  ];
}

const HINT: Record<string, string> = { videos: "pnpm fiber videos queue", verdicts: "pnpm fiber verdicts > logs/verdicts.log", review: "pnpm fiber review > logs/review.log", clean: "pnpm fiber clean > logs/clean.log", lessons: "pnpm fiber review > logs/review.log" };

function StageCard({ s, now, pinned }: { s: Stage; now: number; pinned: boolean }) {
  const active = s.lastAt !== null && now - s.lastAt < ACTIVE_MS;
  const body = (
    <>
      <div className="flex items-center gap-2.5">
        <div className="relative grid size-8 shrink-0 place-items-center rounded-[9px] border border-line bg-surface">
          <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="var(--ink-soft)" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
            <path d={s.icon} />
          </svg>
          <span className="absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-bg">
            {active && <span className="absolute size-3 animate-ping rounded-full opacity-60" style={{ background: DOT[s.tone] }} />}
            <span className="size-2 rounded-full" style={{ background: DOT[s.tone] }} />
          </span>
        </div>
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold text-ink">{s.title}</div>
          <div className="truncate text-[11.5px]" style={{ color: s.tone === "planned" ? "var(--ink-faint)" : DOT[s.tone] }}>{s.status}</div>
        </div>
      </div>
      <div className="mt-1.5 truncate text-[12px] text-ink-soft tabular-nums">{s.detail}</div>
      {s.lastAt !== null && (
        <div className="truncate text-[11px] text-ink-faint" suppressHydrationWarning>
          {active ? "recent output · " : ""}last {formatAgo(new Date(s.lastAt).toISOString(), now)}
        </div>
      )}
    </>
  );
  const cls = `block h-full rounded-xl border bg-bg px-3 py-2.5 text-left ${s.tone === "planned" ? "border-dashed border-line" : "border-ink-faint/40 shadow-sm"} ${pinned ? "!border-accent" : "hover:border-accent"}`;
  return s.href ? (
    <Link href={s.href} title={s.job} className={cls}>{body}</Link>
  ) : (
    <button type="button" title={s.job} data-stage={s.id} aria-pressed={pinned} className={`${cls} min-w-0 cursor-pointer`}>{body}</button>
  );
}

type LogRow = { at: Date | null; tag: string | null; text: string; badge: string | null; tone: "bad" | "good" | "muted" | "head" | null };
const BAD = /fail|error|unreachable|timeout/i;
const hasError = (text: string) => BAD.test(text.replace(/\b0 (errors|failures|failed)\b/gi, ""));

/** One raw log line as time, source tag, message and an outcome badge, so the panel reads like a table. */
function parseLog(raw: string): LogRow {
  const m = raw.match(/^(\d{4}-\d\d-\d\dT\S+Z) (.*)$/);
  const at = m ? new Date(m[1]) : null;
  const t = m ? m[2] : raw;
  let x: RegExpMatchArray | null;
  if ((x = t.match(/^pipeline working \S+ \S+ (\S+) (.*)$/))) return { at, tag: x[1], text: x[2], badge: "started", tone: null };
  if ((x = t.match(/^pipeline (?:result \S+ \S+ )?(\S+) (.*) -> (\d+) filed$/)))
    return { at, tag: x[1], text: x[2].trim(), badge: `${x[3]} filed`, tone: x[3] === "0" ? "muted" : "good" };
  if ((x = t.match(/^(\S+): fetched (\d+), new (\d+) \((\d+) in, (\d+) out\)$/)))
    return { at, tag: x[1], text: `fetched ${x[2]}${x[3] !== "0" ? ` · ${x[4]} in, ${x[5]} out` : ""}`, badge: x[3] === "0" ? "nothing new" : `${x[3]} new`, tone: x[3] === "0" ? "muted" : "good" };
  if ((x = t.match(/^poll (\S+Z)$/))) return { at, tag: null, text: "poll cycle", badge: null, tone: "head" };
  if ((x = t.match(/^(pipeline|gate|articles|videos|streams|resolve|embed|moves|story moves|review|clean|verdicts|stories|story-merge|briefs): (.*)$/))) return { at, tag: x[1], text: x[2], badge: null, tone: hasError(x[2]) ? "bad" : "head" };
  if ((x = t.match(/^([\w.-]+): (.*)$/))) return { at, tag: x[1], text: x[2], badge: hasError(x[2]) ? "failed" : null, tone: hasError(x[2]) ? "bad" : null };
  return { at, tag: null, text: t, badge: null, tone: hasError(t) ? "bad" : null };
}

// Only the badge carries success colour; a green title on every row would drown the failures out.
const TONE = { bad: "text-bear", good: "text-ink", muted: "text-ink-faint", head: "text-ink font-medium" } as const;
const BADGE = { bad: "bg-bear/10 text-bear", good: "bg-bull/10 text-bull", muted: "bg-sunk text-ink-faint", head: "bg-sunk text-ink-soft" } as const;
const clock = (d: Date) => d.toLocaleTimeString("en-GB", { hour12: false });

function LogPanel({ stage, title }: { stage: string; title: string }) {
  const [log, setLog] = useState<{ task: string; at: string | null; lines: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch(`/api/logs?stage=${stage}`)
        .then(async (r) => {
          const out = await r.json();
          if (!live) return;
          if (r.ok) (setLog(out), setError(null));
          else setError(out.error ?? `HTTP ${r.status}`);
        })
        .catch(() => live && setError("could not load the log"));
    setLog(null);
    load();
    const t = setInterval(load, 2_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [stage]);
  // Follow the newest line inside the panel only; scrollIntoView would move the whole page.
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log]);
  const rows = useMemo(() => (log?.lines ?? []).map(parseLog), [log]);

  return (
    <div
      className="flex h-[min(340px,40vh)] w-full flex-col rounded-md border border-ink-faint/40 bg-bg"
      data-log-panel={stage}
    >
      <div className="flex items-center justify-between gap-3 border-b border-line px-3 py-2">
        <span className="flex items-center gap-2 text-[13px] font-medium text-ink">
          {title}
        </span>
        <span className="font-mono text-[11px] text-ink-faint" suppressHydrationWarning>
          {log?.task ?? "…"}.log{log?.at ? ` · ${formatAgo(log.at, Date.now())}` : ""}
        </span>
      </div>
      <div ref={box} className="overflow-y-auto py-1 text-[12px] leading-snug">
        {error ? (
          <p className="px-3 py-2 text-bear">{error}</p>
        ) : !log ? (
          <p className="px-3 py-2 text-ink-faint">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="px-3 py-2 text-ink-faint">
            {log.at ? "Nothing for this stage in the latest output." : <>No log yet. {HINT[stage] ? <>Run <code>{HINT[stage]}</code>.</> : <>Start everything with <code>pnpm start</code>.</>}</>}
          </p>
        ) : (
          rows.map((r, i) => (
            <div key={i} className={`flex items-baseline gap-2 px-3 py-[5px] ${r.tone === "head" ? "mt-1 border-t border-line first:mt-0 first:border-t-0" : ""}`}>
              <span className="w-[52px] shrink-0 font-mono text-[10.5px] text-ink-faint tabular-nums" suppressHydrationWarning>
                {r.at ? clock(r.at) : ""}
              </span>
              {r.tag && <span className="shrink-0 rounded-sm bg-accent-chip px-1.5 font-mono text-[10.5px] text-accent">{r.tag}</span>}
              <span className={`min-w-0 flex-1 break-words ${r.tone ? TONE[r.tone] : "text-ink-soft"}`}>{r.text}</span>
              {r.badge && <span className={`shrink-0 rounded-sm px-1.5 text-[10.5px] font-medium tabular-nums ${BADGE[r.tone ?? "muted"]}`}>{r.badge}</span>}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

type Kind = "running" | "attention" | "idle";
/** What a person scanning the board needs from a loop: is it running, does it need me, and one line of why. */
type State = { kind: Kind; label: string; why: string };

const KIND: Record<Kind, { dot: string; text: string; row: string }> = {
  running: { dot: "bg-bull", text: "text-bull", row: "bg-bull/[0.06]" },
  attention: { dot: "bg-bear", text: "text-bear", row: "bg-bear/[0.06]" },
  idle: { dot: "bg-line", text: "text-ink-faint", row: "" },
};
const LOG: Record<string, string> = { in: "articles", gate: "gate", articles: "arguments", videos: "videoargs", resolve: "resolve", stories: "stories", moves: "outcomes", enrich: "people", cli: "review" };

function laneState(lane: Lane, w: WorkerRow | undefined, now: number): State {
  const last = Math.max(0, ...lane.stages.map((s) => s.lastAt ?? 0));
  const since = last ? `last output ${age(now, last)} ago` : "no output yet";
  if (!w) return { kind: "idle", label: now - last < ACTIVE_MS ? "Recent output" : "Idle", why: since };
  const signal = Math.max(w.lastSignalAt ?? 0, w.output ?? 0);
  const progress = signal ? `last signal ${age(now, signal)} ago` : "no signal yet";
  if (ALERT.has(w.status)) {
    const oldest = Math.min(...w.working.map((job) => Date.parse(job.since)));
    const why = w.status === "Possibly stuck" && Number.isFinite(oldest) ? `job open ${age(now, oldest)}` : progress;
    return { kind: "attention", label: w.status, why };
  }
  if (w.status === "Running") {
    const job = w.working.length ? `${w.working.length} open · ${w.working[0].title}` : `pass open ${age(now, w.passStartedAt ?? now)}`;
    return { kind: "running", label: "Running", why: `${job} · ${progress}` };
  }
  if (w.status === "Waiting for articles") return { kind: "idle", label: w.status, why: `${n(w.held ?? 0)} articles pending` };
  return { kind: "idle", label: w.status, why: progress };
}

type LaneView = { lane: Lane; state: State; w?: WorkerRow };

function Wires({ paths, height }: { paths: [string, number, boolean][]; height: number }) {
  return (
    <svg className={styles.wire} viewBox={`0 0 50 ${height}`} preserveAspectRatio="none" aria-hidden="true">
      {paths.map(([d, y, active]) => (
        <g key={d} className={active ? "text-bull" : ""}>
          <path d={d} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" className={active ? styles.active : ""} />
          <path d={`M42 ${y - 4}L50 ${y}L42 ${y + 4}Z`} fill="currentColor" />
        </g>
      ))}
    </svg>
  );
}

const outputs = [
  ["resolve", "Resolve duplicates", ICON.link],
  ["stories", "Stories & briefs", ICON.news],
  ["moves", "Price moves", ICON.trend],
  ["enrich", "People & profiles", ICON.person],
  ["cli", "Quality checks", ICON.shield],
] as const;

function MonitorMap({ states, totals, open, log, pick }: {
  states: LaneView[];
  totals: Record<string, number | null>;
  open: string | null;
  log: string | null;
  pick: (id: string, stage: string) => void;
}) {
  const byId = new Map(states.map((s) => [s.lane.id, s]));
  const active = (id: string) => byId.get(id)?.state.kind === "running";
  const arrow = (id: string) => <Wires height={22} paths={[["M0 11H43", 11, active(id)]]} />;
  function node(id: string, name: string, icon: string, source?: { stage: string; detail: string }) {
    const { lane, state } = byId.get(id)!;
    const stage = source?.stage ?? LOG[id];
    const selected = open === id && (!source || log === stage);
    const input = source || id === "gate" || id === "articles" || id === "videos";
    const kind = source ? "idle" : state.kind;
    const color = kind === "running" ? "border-bull/60 bg-bull/[.07]" : kind === "attention" ? "border-bear/60 bg-bear/[.06]" : "border-ink-faint/30";
    return (
      <button type="button" data-node={source ? `in-${stage}` : id} aria-expanded={selected} onClick={() => pick(id, stage)}
        className={`min-w-0 rounded-xl bg-bg text-left hover:ring-1 hover:ring-accent aria-expanded:ring-2 aria-expanded:ring-accent ${input ? "min-h-[98px]" : ""}`}>
        <span className={`flex h-full min-h-[inherit] flex-col justify-center gap-1 rounded-xl border px-2.5 py-2 ${color}`}>
          <span className="flex items-center gap-1.5 text-[14px] font-semibold leading-tight text-ink">
            <svg className={`size-4 shrink-0 ${kind === "idle" ? "text-ink-soft" : KIND[kind].text}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icon} /></svg>
            {name}
          </span>
          {source ? <span className="text-xs text-ink-soft">{source.detail}</span> : (
            <span className="flex flex-wrap items-center gap-x-2 text-xs leading-4 tabular-nums">
              <span className={`inline-flex items-center gap-1 font-medium ${KIND[kind].text}`}>
                <span className={`size-1.5 rounded-full ${kind === "idle" ? "bg-ink-faint/60" : KIND[kind].dot}`} />{state.label}
              </span>
              {lane.waiting != null && <span className="text-ink-soft">{n(lane.waiting)} queued</span>}
            </span>
          )}
        </span>
      </button>
    );
  }
  return (
    <div className={styles.map} data-flow-diagram>
      <div className={styles.inputs}>
        <div className={styles.branch}>
          {node("in", "Articles & X", ICON.rss, { stage: "articles", detail: "News feeds and posts" })}
          {arrow("gate")}
          {node("gate", "Gate & full text", ICON.filter)}
          {arrow("articles")}
          {node("articles", "Article claims", ICON.spark)}
        </div>
        <div className={styles.branch}>
          {node("in", "Streams & videos", ICON.video, { stage: "streams", detail: `${n(totals.live_sessions ?? 0)} live streams` })}
          {arrow("in")}
          {node("in", "Transcription", ICON.mic, { stage: "videos", detail: `${n(totals.videos_pending ?? 0)} videos queued` })}
          {arrow("videos")}
          {node("videos", "Video claims", ICON.spark)}
        </div>
      </div>
      <Wires height={370} paths={[
        ["M0 92.5H14Q24 92.5 24 102.5V175Q24 185 34 185H43", 185, active("articles")],
        ["M0 277.5H14Q24 277.5 24 267.5V195Q24 185 34 185H43", 185, active("videos")],
      ]} />
      <Link href="/feed" className="flex flex-col items-center rounded-xl border border-accent/40 bg-accent-chip px-2 py-4 text-accent hover:border-accent">
        <svg className="mb-1 size-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden="true"><path d={ICON.db} /></svg>
        <span className="text-lg font-semibold tabular-nums">{n(totals.live ?? 0)}</span>
        <span className="text-xs font-medium">Live claims ↗</span>
      </Link>
      <Wires height={370} paths={outputs.map(([id], i) => {
        const y = 37 + i * 74;
        const sign = Math.sign(y - 185);
        return [sign ? `M0 185H12Q22 185 22 ${185 + 10 * sign}V${y - 10 * sign}Q22 ${y} 32 ${y}H43` : "M0 185H43", y, active(id)];
      })} />
      <div className={styles.outputs}>
        {outputs.map(([id, name, icon]) => <div key={id} className="grid">{node(id, name, icon)}</div>)}
      </div>
    </div>
  );
}

export function PipelineFlow({ totals, failedCalls, initial, counts }: { totals: Record<string, number | null>; failedCalls: ArgueErrors; initial: Sample; counts: QueueCounts | null }) {
  const { workers, at: now, offline } = useWorkers(initial);
  const all = useMemo(() => lanes(totals, failedCalls, counts), [totals, failedCalls, counts]);
  const rows = new Map(workerRows(workers, totals, counts, now).map((r) => [r.id, r]));
  const states = all.map((lane) => ({ lane, w: lane.worker ? rows.get(lane.worker) : undefined })).map((x) => ({ ...x, state: laneState(x.lane, x.w, now) }));
  const running = states.filter((s) => s.state.kind === "running");
  const attention = states.filter((s) => s.state.kind === "attention");
  const [open, setOpen] = useState<string | null>(null);
  const [log, setLog] = useState<string | null>(null);
  const [diagram, setDiagram] = useState(true);
  const detail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (diagram && open) detail.current?.scrollIntoView({ block: "nearest" });
  }, [diagram, open, log]);
  function pick(id: string, stage: string) {
    setOpen(open === id && (id !== "in" || stage === log) ? null : id);
    setLog(stage);
  }

  return (
    <div data-pipeline-map>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2" data-worker-summary>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-base font-semibold text-ink">{offline ? "Last known activity" : attention.length ? "Needs attention" : running.length ? "Running now" : "No active pass detected"}</h2>
          {[...attention, ...running].map(({ lane, state }) => (
            <button key={lane.id} type="button" onClick={() => pick(lane.id, LOG[lane.id])} className={`max-w-full truncate text-[13px] hover:underline ${KIND[state.kind].text}`}>
              <strong className="capitalize">{lane.name}</strong> · {attention.length > 0 && `${state.label} · `}{state.why}
            </button>
          ))}
          {offline && <span role="alert" className="text-[13px] text-bear">Live updates interrupted.</span>}
        </div>
        <div role="group" aria-label="Pipeline layout" className="flex rounded-lg border border-line bg-surface p-0.5">
          {["Diagram", "List"].map((label) => (
            <button type="button" key={label} aria-pressed={diagram === (label === "Diagram")} onClick={() => setDiagram(label === "Diagram")}
              className="flex items-center gap-1.5 rounded-md px-3 py-1 text-[13px] text-ink-soft aria-pressed:bg-bg aria-pressed:font-medium aria-pressed:text-accent aria-pressed:shadow-xs">
              <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden="true">
                <path d={label === "Diagram" ? "M2 9h6v6H2zM16 3h6v6h-6zM16 15h6v6h-6zM8 12h4M16 6h-4v12h4" : "M3 5h3m3 0h12M3 12h3m3 0h12M3 19h3m3 0h12"} />
              </svg>{label}
            </button>
          ))}
        </div>
      </div>
      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
        {diagram && <MonitorMap states={states} totals={totals} open={open} log={log} pick={pick} />}
        {states.map(({ lane, w, state }) => {
          if (diagram && open !== lane.id) return null;
          const k = KIND[state.kind];
          const expanded = open === lane.id;
          return (
            <div ref={expanded ? detail : undefined} className="scroll-mt-24 scroll-mb-16" key={lane.id} data-lane={lane.id} data-state={state.kind}>
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => {
                  setOpen(expanded ? null : lane.id);
                  setLog(LOG[lane.id]);
                }}
                className={`grid w-full grid-cols-[1fr_auto] lg:grid-cols-[150px_175px_minmax(0,1fr)_110px_16px] items-center gap-2 lg:gap-4 px-4 py-3 text-left hover:bg-sunk/60 ${k.row}`}
              >
                <span className={`flex items-center gap-2 text-[13px] font-semibold ${k.text}`}>
                  <span className="relative flex size-2.5">
                    {state.kind === "running" && <span className="absolute inline-flex size-full motion-safe:animate-ping rounded-full bg-bull opacity-60" />}
                    <span className={`relative inline-flex size-2.5 rounded-full ${k.dot}`} />
                  </span>
                  {state.label}
                </span>
                <span className="min-w-0">
                  <span className={`block truncate text-[14px] font-semibold ${state.kind === "idle" ? "text-ink-soft" : "text-ink"}`}>{lane.name}</span>
                  <span className="block truncate text-[11.5px] text-ink-faint">{lane.pace}</span>
                </span>
                <span className={`min-w-0 truncate text-[13px] ${state.kind === "idle" ? "text-ink-faint" : "text-ink"}`} suppressHydrationWarning>
                  {state.why}
                </span>
                <span className={`text-right text-[13px] tabular-nums ${lane.waiting ? "text-ink" : "text-ink-faint"}`}>
                  {lane.waiting != null ? `${n(lane.waiting)} waiting` : ""}
                </span>
                <svg viewBox="0 0 24 24" className={`hidden size-4 text-ink-faint transition-transform lg:block ${expanded ? "rotate-90" : ""}`} fill="none" stroke="currentColor" strokeWidth={2}>
                  <path d="M9 6l6 6-6 6" />
                </svg>
              </button>
              {expanded && (
                <div className="space-y-3 border-t border-line bg-surface/40 px-4 py-4" data-lane-detail={lane.id}>
                  <p className="text-[12.5px] text-ink-soft">
                    {lane.job} Reads {lane.reads.length ? lane.reads.join(", ") : "nothing"}, writes {lane.writes.join(", ")}.
                  </p>
                  {w && w.working.length > 0 && (
                    <ul className="space-y-1 text-[12.5px]" data-working={lane.id}>
                      {w.working.map((job) => (
                        <li key={`${job.kind} ${job.id}`} className="flex items-center gap-2">
                          <span className="rounded-sm bg-accent-chip px-1.5 font-mono text-[11px] text-accent">{job.source}</span>
                          <span className="min-w-0 flex-1 truncate text-ink">{job.title}</span>
                          <span className="shrink-0 text-ink-faint tabular-nums">{age(now, Date.parse(job.since))}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div
                    className="grid grid-cols-2 gap-3 xl:grid-cols-4"
                    onClick={(e) => {
                      const id = (e.target as Element).closest("[data-stage]")?.getAttribute("data-stage");
                      if (id) setLog(id);
                    }}
                  >
                    {lane.stages.map((s) => <StageCard key={s.id} s={s} now={now} pinned={log === s.id} />)}
                  </div>
                  {log && !lane.stages.find((s) => s.id === log)?.href && (
                    <LogPanel key={log} stage={log} title={lane.stages.find((s) => s.id === log)?.title ?? lane.name} />
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-[12px] text-ink-faint">
        {diagram && "Arrows show where data goes. Select a step for its live log. "}Workers run in parallel. Queue counts refresh about every 30 seconds.
      </p>
    </div>
  );
}
