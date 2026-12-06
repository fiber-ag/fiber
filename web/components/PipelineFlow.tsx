"use client";

import "@xyflow/react/dist/style.css";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  Position,
  ReactFlow,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  useNodesState,
} from "@xyflow/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatAgo } from "@/lib/format";

type Tone = "live" | "warn" | "planned";
type Side = "l" | "r" | "t" | "b" | "bl";
type StageData = { title: string; icon: string; tone: Tone; status: string; detail: string; job: string; lastAt: number | null; now: number; dim: boolean };
type FlowData = { label: string; live: boolean; active: boolean; dim: boolean; lit: boolean };
type StageNode = Node<StageData, "stage">;
type FlowEdge = Edge<FlowData, "flow">;

/** A stage counts as working when it wrote something in the last two minutes; its incoming lines then carry moving dots. */
const ACTIVE_MS = 120_000;
// Top to bottom in pipeline order: lane A carries streams, B the merged path, C articles and extraction, S the
// memory and quality agents that sit beside the line. Each row is one step of the pipeline.
const A = 0, B = 280, C = 560, S = 860;
const R = (step: number) => step * 160;
const SECTIONS: [string, string, number][] = [
  ["1 · Sources", "What comes in", 0],
  ["2 · Noise removal", "Streams only: drop promos and replays", 1],
  ["3 · Speakers", "Who is talking", 2],
  ["4 · Clean transcript", "Episodes cut into spans", 3],
  ["5 · Extraction", "Entities and arguments", 4],
  ["6 · Checks", "Quote must be in the source", 5],
  ["7 · Resolution", "Same claim across sources", 6],
  ["8 · Claims graph", "Published, reviewed, cleaned", 7],
  ["9 · Outcomes", "Price move after the claim", 8],
];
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
};

const DOT: Record<Tone, string> = { live: "var(--bull)", warn: "var(--warn)", planned: "var(--line)" };
const HANDLE: [Side, Position, React.CSSProperties?][] = [
  ["l", Position.Left],
  ["r", Position.Right],
  ["t", Position.Top],
  ["b", Position.Bottom],
  ["bl", Position.Bottom, { left: "22%" }],
];

function StageCard({ data }: NodeProps<StageNode>) {
  const planned = data.tone === "planned";
  const active = data.lastAt !== null && data.now - data.lastAt < ACTIVE_MS;
  return (
    <div
      title={data.job}
      className={`w-[210px] rounded-2xl border bg-bg px-3 py-2.5 transition-opacity duration-200 ${planned ? "border-dashed border-line" : "border-ink-faint/40 shadow-sm"} ${data.dim ? "opacity-20" : planned ? "opacity-60" : ""}`}
    >
      {HANDLE.map(([id, pos, style]) => (
        <span key={id}>
          <Handle id={`${id}-s`} type="source" position={pos} style={style} className="!h-1 !w-1 !min-w-0 !border-0 !bg-transparent" isConnectable={false} />
          <Handle id={`${id}-t`} type="target" position={pos} style={style} className="!h-1 !w-1 !min-w-0 !border-0 !bg-transparent" isConnectable={false} />
        </span>
      ))}
      <div className="flex items-center gap-2.5">
        <div className="relative grid size-9 shrink-0 place-items-center rounded-[10px] border border-line bg-surface">
          <svg viewBox="0 0 24 24" className="size-[18px]" fill="none" stroke="var(--ink-soft)" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
            <path d={data.icon} />
          </svg>
          <span className="absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-bg">
            {active && <span className="absolute size-3 animate-ping rounded-full opacity-60" style={{ background: DOT[data.tone] }} />}
            <span className="size-2 rounded-full" style={{ background: DOT[data.tone] }} />
          </span>
        </div>
        <div className="min-w-0">
          <div className="truncate text-[13.5px] font-semibold text-ink">{data.title}</div>
          <div className="truncate text-[11.5px]" style={{ color: planned ? "var(--ink-faint)" : DOT[data.tone] }}>
            {data.status}
          </div>
        </div>
      </div>
      <div className="mt-1.5 truncate text-[12px] text-ink-soft tabular-nums">{data.detail}</div>
      {data.lastAt !== null && (
        <div className="truncate text-[11px] text-ink-faint" suppressHydrationWarning>
          {active ? "working · " : ""}last {formatAgo(new Date(data.lastAt).toISOString(), data.now)}
        </div>
      )}
    </div>
  );
}

function FlowLine({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps<FlowEdge>) {
  const [path, lx, ly] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 18, offset: 24 });
  const d = data!;
  const color = d.live ? "var(--bull)" : "var(--ink-faint)";
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        style={{
          stroke: color,
          strokeWidth: d.lit ? 3 : d.live ? 2 : 1.4,
          strokeDasharray: d.live ? undefined : "5 5",
          opacity: d.dim ? 0.12 : d.live ? 1 : 0.55,
          transition: "opacity 200ms",
        }}
      />
      {d.active && !d.dim && (
        <circle r={4} fill="var(--bull)">
          <animateMotion dur="1.6s" repeatCount="indefinite" path={path} />
        </circle>
      )}
      {d.label && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan pointer-events-none absolute rounded-full border bg-bg px-2 py-0.5 text-[11px] font-medium whitespace-nowrap tabular-nums transition-opacity duration-200"
            style={{
              transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`,
              borderColor: d.live ? "var(--bull)" : "var(--line)",
              color: d.live ? "var(--bull)" : "var(--ink-faint)",
              opacity: d.dim ? 0.15 : 1,
            }}
          >
            {d.label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

type SectionNode = Node<{ title: string; hint: string }, "section">;

function SectionLabel({ data }: NodeProps<SectionNode>) {
  return (
    <div className="w-[170px] border-l-2 border-line pl-3">
      <div className="text-[13px] font-semibold text-ink">{data.title}</div>
      <div className="text-[11.5px] leading-snug text-ink-faint">{data.hint}</div>
    </div>
  );
}

const nodeTypes = { stage: StageCard, section: SectionLabel };
const edgeTypes = { flow: FlowLine };

type Spec = Omit<StageData, "now" | "dim"> & { id: string; x: number; y: number };
type Link = { from: string; to: string; out: Side; in: Side; label: string; live: boolean };

function graph(t: Record<string, number | null>, failedCalls: number) {
  const v = (k: string) => t[k] ?? 0;
  const planned = (phase: string) => ({ tone: "planned" as Tone, status: phase, detail: "planned", lastAt: null });
  const specs: Spec[] = [
    {
      id: "streams", x: A, y: R(0), title: "Live streams", icon: ICON.video, job: "Streamed news conversations, transcribed and cut into speaker turns",
      tone: "live", status: v("live_sessions") ? `${n(v("live_sessions"))} live now` : "live", detail: `${n(v("sessions"))} sessions · ${n(v("segments"))} segments`, lastAt: t.last_segment_at,
    },
    { id: "articles", x: C, y: R(0), title: "Articles & RSS", icon: ICON.rss, job: "Articles triaged in, not repeat stories", tone: "live", status: "live", detail: `${n(v("items"))} triaged in`, lastAt: t.last_item_at },
    { id: "x", x: S, y: R(0), title: "X via Grok", icon: ICON.x, job: "Posts from X", ...planned("later") },
    {
      id: "noise", x: A, y: R(1), title: "Noise removal", icon: ICON.filter, job: "Drop promos, prompting and replays; only conversation goes on",
      tone: v("noise_errors_day") ? "warn" : "live", status: v("noise_errors_day") ? `${n(v("noise_errors_day"))} failed calls today` : "live",
      detail: `${n(v("conversation"))} of ${n(v("stream_spans"))} conversation · ${n(v("noise_pending"))} pending`, lastAt: t.last_noise_at,
    },
    { id: "episodes", x: B, y: R(3), title: "Episodes & spans", icon: ICON.layers, job: "Each source becomes an episode cut into spans", tone: "live", status: "live", detail: `${n(v("episodes"))} episodes · ${n(v("spans"))} spans`, lastAt: t.last_episode_at },
    {
      id: "speaker", x: A, y: R(2), title: "Speaker detection", icon: ICON.mic, job: "Named voices in the transcript to a person, with confidence and evidence",
      tone: v("speaker_errors_day") ? "warn" : "live", status: v("speaker_errors_day") ? `${n(v("speaker_errors_day"))} failed calls today` : "live",
      detail: `${n(v("attributed"))} of ${n(v("voiced"))} turns attributed`, lastAt: t.last_speaker_at,
    },
    { id: "entities", x: A, y: R(4), title: "Entity recognition", icon: ICON.tag, job: "Registry aliases matched in each span", tone: "live", status: "live", detail: `${n(v("mentions"))} mentions`, lastAt: t.last_episode_at },
    {
      id: "arguments", x: C, y: R(4), title: "Arguments agent", icon: ICON.spark, job: "Drafts claims, premises and support/attack links",
      tone: failedCalls || v("gave_up") ? "warn" : "live", status: failedCalls ? `${n(failedCalls)} failed calls` : "live",
      detail: `${n(v("drafted"))} drafted · ${n(v("pending"))} pending`, lastAt: t.last_call_at,
    },
    {
      id: "merge", x: B, y: R(5), title: "Merge & checks", icon: ICON.check, job: "Code drops drafts whose quote is not in the source or that break a rule",
      tone: v("drops") ? "warn" : "live", status: v("drops") ? `${n(v("drops"))} parts dropped` : "live", detail: `${n(v("filed"))} filed`, lastAt: t.last_claim_at,
    },
    {
      id: "resolve", x: B, y: R(6), title: "Resolution", icon: ICON.link, job: "Same claim across sources, references on a global clock",
      tone: "live", status: "live", detail: `${n(v("pairs"))} pairs · ${n(v("merged"))} merged · ${n(v("re_reports"))} re-reports`, lastAt: t.last_resolve_at,
    },
    {
      id: "publish", x: B, y: R(7), title: "Claims graph", icon: ICON.db, job: "Claims and edges, served at /feed and /api/claims",
      tone: "live", status: "live", detail: `${n(v("live"))} live · ${n(v("links"))} links`, lastAt: t.last_claim_at,
    },
    { id: "outcomes", x: B, y: R(8), title: "Outcomes", icon: ICON.trend, job: "Price move after each claim, vs a benchmark", tone: "live", status: "live", detail: `${n(v("moved"))} claims moved`, lastAt: null },
    {
      id: "identity", x: B, y: R(2), title: "Identity memory", icon: ICON.id, job: "Voiceprints and aliases across streams",
      tone: "live", status: v("identity_edits") ? `${n(v("identity_edits"))} edits` : "live",
      detail: `${n(v("voiceprints"))} voiceprints · ${n(v("aliases"))} aliases`, lastAt: t.last_identity_at,
    },
    {
      id: "review", x: S, y: R(7), title: "Review agent", icon: ICON.shield, job: "Scores filed claims on five checks; eval runs gate prompt promotion",
      tone: v("review_errors") ? "warn" : "live", status: v("review_errors") ? `${n(v("review_errors"))} failed reviews` : "live",
      detail: `${n(v("reviewed"))} reviewed · ${v("reviewed") ? Math.round((100 * v("review_pass")) / v("reviewed")) : 0}% pass`, lastAt: t.last_review_at,
    },
    {
      id: "clean", x: S, y: R(8), title: "Cleaning agent", icon: ICON.brush, job: "Typed edits from review findings; every edit a revision you can undo",
      tone: v("clean_pending") ? "warn" : "live", status: v("clean_pending") ? `${n(v("clean_pending"))} waiting for a person` : "live",
      detail: `${n(v("clean_applied"))} applied · ${n(v("clean_dropped"))} dropped · ${n(v("clean_undone"))} undone`, lastAt: t.last_clean_at,
    },
    {
      id: "lessons", x: S, y: R(3), title: "Working memory", icon: ICON.book, job: "Lessons from review and graph context for each agent",
      tone: "live", status: `${n(v("lessons_active"))} active`,
      detail: `${n(v("context_calls"))} calls · ${n(v("lessons_retired"))} retired · ${n(v("lessons_promoted"))} promoted`, lastAt: t.last_lesson_at,
    },
  ];
  const live = (from: string, to: string, out: Side, inn: Side, label: string): Link => ({ from, to, out, in: inn, label, live: true });
  const plan = (from: string, to: string, out: Side, inn: Side, label = ""): Link => ({ from, to, out, in: inn, label, live: false });
  const links: Link[] = [
    live("streams", "noise", "b", "t", `${n(v("stream_spans"))} spans`),
    live("noise", "speaker", "b", "t", `${n(v("conversation"))} conversation`),
    live("identity", "speaker", "l", "r", `${n(v("aliases"))} aliases`),
    live("speaker", "episodes", "b", "l", `${n(v("attributed"))} attributed`),
    live("articles", "episodes", "b", "r", `${n(v("items"))} articles`),
    plan("x", "episodes", "b", "r", "later"),
    live("episodes", "entities", "b", "t", `${n(v("spans"))} spans`),
    live("episodes", "arguments", "b", "t", `${n(v("episodes"))} episodes`),
    live("entities", "arguments", "r", "l", `${n(v("mentions"))} candidates`),
    live("lessons", "arguments", "b", "r", `${n(v("lessons_active"))} lessons`),
    live("arguments", "merge", "b", "r", `${n(v("drafted"))} drafted`),
    live("merge", "resolve", "b", "t", `${n(v("filed"))} filed`),
    live("resolve", "publish", "b", "t", `${n(v("merged"))} merged · ${n(v("re_reports"))} re-reports`),
    live("publish", "outcomes", "b", "t", `${n(v("moves"))} moves`),
    live("publish", "review", "r", "l", `${n(v("reviewed"))} reviewed`),
    live("review", "clean", "b", "t", `${n(v("clean_applied"))} edits`),
    live("clean", "arguments", "r", "r", `${n(v("reextracted"))} re-extracted`),
  ];
  return { specs, links };
}

const HINT: Record<string, string> = { review: "pnpm fiber review > logs/review.log", clean: "pnpm fiber clean > logs/clean.log", lessons: "pnpm fiber review > logs/review.log" };

/** The live log of the process behind one stage, polled every 2 seconds while the stage is hovered or pinned. */
function LogPanel({ stage, title, pinned }: { stage: string; title: string; pinned: boolean }) {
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

  return (
    // Fixed to the viewport corner so it stays in view on a tall map. While only hovered it lets the mouse through,
    // so it never steals the hover from the stage under it.
    <div className={`fixed right-4 bottom-4 z-50 flex max-h-[45vh] w-[min(560px,calc(100vw-32px))] ${pinned ? "" : "pointer-events-none"} flex-col rounded-md border border-line bg-bg`} data-log-panel={stage}>
      <div className="flex items-baseline justify-between gap-3 border-b border-line px-3 py-2">
        <span className="text-[13px] font-medium text-ink">{title}</span>
        <span className="font-mono text-[11px] text-ink-faint" suppressHydrationWarning>
          logs/{log?.task ?? "…"}.log{log?.at ? ` · ${formatAgo(log.at, Date.now())}` : ""}
        </span>
      </div>
      <div ref={box} className="overflow-y-auto px-3 py-2 font-mono text-[11px] leading-[1.55] text-ink-soft">
        {error ? (
          <p className="text-bear">{error}</p>
        ) : !log ? (
          <p className="text-ink-faint">Loading…</p>
        ) : log.lines.length === 0 ? (
          <p className="text-ink-faint">
            {log.at ? "Nothing for this stage in the latest output." : <>No log yet. {HINT[stage] ? <>Run <code>{HINT[stage]}</code>.</> : <>Start everything with <code>pnpm start</code>.</>}</>}
          </p>
        ) : (
          log.lines.map((l, i) => (
            <div key={i} className={`break-words whitespace-pre-wrap ${/fail|error|unreachable/i.test(l) ? "text-bear" : ""}`}>
              {l.replace(/^(\d{4}-\d\d-\d\dT)(\d\d:\d\d:\d\d)\.\d+Z /, "$2 ")}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/** Every stage upstream and downstream of `id`: the path a trace follows. */
function traced(id: string, links: Link[]): Set<string> {
  const seen = new Set([id]);
  for (const dir of ["down", "up"] as const) {
    const queue = [id];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const l of links) {
        const [a, b] = dir === "down" ? [l.from, l.to] : [l.to, l.from];
        if (a === cur && !seen.has(b)) {
          seen.add(b);
          queue.push(b);
        }
      }
    }
  }
  return seen;
}

/** The agent pipeline as a live map. Hover a stage to trace its path; click to pin the trace, click the canvas to clear it. */
export function PipelineFlow({ totals, failedCalls, now }: { totals: Record<string, number | null>; failedCalls: number; now: number }) {
  const [hover, setHover] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const focus = pinned ?? hover;
  const { specs, links } = useMemo(() => graph(totals, failedCalls), [totals, failedCalls]);
  const on = useMemo(() => (focus ? traced(focus, links) : null), [focus, links]);
  const activeAt = new Map(specs.map((s) => [s.id, s.lastAt !== null && now - s.lastAt < ACTIVE_MS]));

  // React Flow hides a node until it has measured it, and a fresh node object drops that measurement. Rebuilding
  // nodes on every refresh or hover could leave the whole map blank, so nodes live in its state and keep `measured`.
  const [nodes, setNodes, onNodesChange] = useNodesState<StageNode | SectionNode>([]);
  useEffect(() => {
    setNodes((cur) => {
      const measured = new Map(cur.map((nd) => [nd.id, nd.measured]));
      const sections: SectionNode[] = SECTIONS.map(([title, hint, step]) => ({
        id: `section-${step}`,
        type: "section",
        position: { x: -200, y: R(step) + 18 },
        measured: measured.get(`section-${step}`),
        data: { title, hint },
      }));
      const stages: StageNode[] = specs.map(({ id, x, y, ...data }) => ({
        id,
        type: "stage",
        position: { x, y },
        measured: measured.get(id),
        data: { ...data, now, dim: on !== null && !on.has(id) },
      }));
      return [...sections, ...stages];
    });
  }, [specs, on, now, setNodes]);
  const edges: FlowEdge[] = links.map((l) => {
    const lit = on !== null && on.has(l.from) && on.has(l.to);
    return {
      id: `${l.from}-${l.to}`,
      type: "flow",
      source: l.from,
      target: l.to,
      sourceHandle: `${l.out}-s`,
      targetHandle: `${l.in}-t`,
      data: { label: l.label, live: l.live, active: l.live && !!activeAt.get(l.to), dim: on !== null && !lit, lit },
    };
  });

  return (
    <div className="relative h-[1180px] overflow-hidden rounded-xl border border-line bg-surface" data-pipeline-map>
      {focus && <LogPanel key={focus} stage={focus} pinned={pinned === focus} title={specs.find((s) => s.id === focus)?.title ?? focus} />}
      <ReactFlow
        nodes={nodes}
        onNodesChange={onNodesChange}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        // The re-extract loop runs outside the node bounds on the right, so that side gets room for it and its label.
        fitViewOptions={{ padding: { top: "24px", bottom: "24px", left: "16px", right: "90px" } }}
        minZoom={0.3}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        zoomOnScroll={false}
        preventScrolling={false}
        proOptions={{ hideAttribution: true }}
        onNodeMouseEnter={(_, nd) => nd.type === "stage" && setHover(nd.id)}
        onNodeMouseLeave={() => setHover(null)}
        onNodeClick={(_, nd) => nd.type === "stage" && setPinned((p) => (p === nd.id ? null : nd.id))}
        onPaneClick={() => setPinned(null)}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} color="var(--line)" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
    </div>
  );
}
