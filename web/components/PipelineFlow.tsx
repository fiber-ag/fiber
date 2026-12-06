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
import { useEffect, useMemo, useState } from "react";
import { formatAgo } from "@/lib/format";

type Tone = "live" | "warn" | "planned";
type Side = "l" | "r" | "t" | "b" | "bl";
type StageData = { title: string; icon: string; tone: Tone; status: string; detail: string; job: string; lastAt: number | null; now: number; dim: boolean };
type FlowData = { label: string; live: boolean; active: boolean; dim: boolean; lit: boolean };
type StageNode = Node<StageData, "stage">;
type FlowEdge = Edge<FlowData, "flow">;

/** A stage counts as working when it wrote something in the last two minutes; its incoming lines then carry moving dots. */
const ACTIVE_MS = 120_000;
const COL = [0, 290, 580, 870, 1160];
const ROW = [0, 150, 300, 470];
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

const nodeTypes = { stage: StageCard };
const edgeTypes = { flow: FlowLine };

type Spec = Omit<StageData, "now" | "dim"> & { id: string; x: number; y: number };
type Link = { from: string; to: string; out: Side; in: Side; label: string; live: boolean };

function graph(t: Record<string, number | null>, failedCalls: number) {
  const v = (k: string) => t[k] ?? 0;
  const planned = (phase: string) => ({ tone: "planned" as Tone, status: phase, detail: "planned", lastAt: null });
  const specs: Spec[] = [
    {
      id: "streams", x: COL[0], y: ROW[0], title: "Live streams", icon: ICON.video, job: "Streamed news conversations, transcribed and cut into speaker turns",
      tone: "live", status: v("live_sessions") ? `${n(v("live_sessions"))} live now` : "live", detail: `${n(v("sessions"))} sessions · ${n(v("segments"))} segments`, lastAt: t.last_segment_at,
    },
    { id: "articles", x: COL[0], y: ROW[1], title: "Articles & RSS", icon: ICON.rss, job: "Articles triaged in, not repeat stories", tone: "live", status: "live", detail: `${n(v("items"))} triaged in`, lastAt: t.last_item_at },
    { id: "x", x: COL[0], y: ROW[2], title: "X via Grok", icon: ICON.x, job: "Posts from X", ...planned("later") },
    {
      id: "noise", x: COL[1], y: ROW[0], title: "Noise removal", icon: ICON.filter, job: "Drop promos, prompting and replays; only conversation goes on",
      tone: v("noise_errors_day") ? "warn" : "live", status: v("noise_errors_day") ? `${n(v("noise_errors_day"))} failed calls today` : "live",
      detail: `${n(v("conversation"))} of ${n(v("stream_spans"))} conversation · ${n(v("noise_pending"))} pending`, lastAt: t.last_noise_at,
    },
    { id: "episodes", x: COL[1], y: ROW[1], title: "Episodes & spans", icon: ICON.layers, job: "Each source becomes an episode cut into spans", tone: "live", status: "live", detail: `${n(v("episodes"))} episodes · ${n(v("spans"))} spans`, lastAt: t.last_episode_at },
    {
      id: "speaker", x: COL[2], y: ROW[0], title: "Speaker detection", icon: ICON.mic, job: "Named voices in the transcript to a person, with confidence and evidence",
      tone: v("speaker_errors_day") ? "warn" : "live", status: v("speaker_errors_day") ? `${n(v("speaker_errors_day"))} failed calls today` : "live",
      detail: `${n(v("attributed"))} of ${n(v("voiced"))} turns attributed`, lastAt: t.last_speaker_at,
    },
    { id: "entities", x: COL[2], y: ROW[1], title: "Entity recognition", icon: ICON.tag, job: "Registry aliases matched in each span", tone: "live", status: "live", detail: `${n(v("mentions"))} mentions`, lastAt: t.last_episode_at },
    {
      id: "arguments", x: COL[2], y: ROW[2], title: "Arguments agent", icon: ICON.spark, job: "Drafts claims, premises and support/attack links",
      tone: failedCalls || v("gave_up") ? "warn" : "live", status: failedCalls ? `${n(failedCalls)} failed calls` : "live",
      detail: `${n(v("drafted"))} drafted · ${n(v("pending"))} pending`, lastAt: t.last_call_at,
    },
    {
      id: "merge", x: COL[3], y: (ROW[1] + ROW[2]) / 2, title: "Merge & checks", icon: ICON.check, job: "Code drops drafts whose quote is not in the source or that break a rule",
      tone: v("drops") ? "warn" : "live", status: v("drops") ? `${n(v("drops"))} parts dropped` : "live", detail: `${n(v("filed"))} filed`, lastAt: t.last_claim_at,
    },
    {
      id: "resolve", x: (COL[3] + COL[4]) / 2, y: ROW[0], title: "Resolution", icon: ICON.link, job: "Same claim across sources, references on a global clock",
      tone: "live", status: "live", detail: `${n(v("pairs"))} pairs · ${n(v("merged"))} merged · ${n(v("re_reports"))} re-reports`, lastAt: t.last_resolve_at,
    },
    {
      id: "publish", x: COL[4], y: (ROW[1] + ROW[2]) / 2, title: "Claims graph", icon: ICON.db, job: "Claims and edges, served at /feed and /api/claims",
      tone: "live", status: "live", detail: `${n(v("live"))} live · ${n(v("links"))} links`, lastAt: t.last_claim_at,
    },
    { id: "outcomes", x: COL[4], y: ROW[3], title: "Outcomes", icon: ICON.trend, job: "Price move after each claim, vs a benchmark", tone: "live", status: "live", detail: `${n(v("moved"))} claims moved`, lastAt: null },
    {
      id: "identity", x: COL[0], y: ROW[3], title: "Identity memory", icon: ICON.id, job: "Voiceprints and aliases across streams",
      tone: "live", status: v("identity_edits") ? `${n(v("identity_edits"))} edits` : "live",
      detail: `${n(v("voiceprints"))} voiceprints · ${n(v("aliases"))} aliases`, lastAt: t.last_identity_at,
    },
    {
      id: "review", x: COL[1], y: ROW[3], title: "Review agent", icon: ICON.shield, job: "Scores filed claims on five checks; eval runs gate prompt promotion",
      tone: v("review_errors") ? "warn" : "live", status: v("review_errors") ? `${n(v("review_errors"))} failed reviews` : "live",
      detail: `${n(v("reviewed"))} reviewed · ${v("reviewed") ? Math.round((100 * v("review_pass")) / v("reviewed")) : 0}% pass`, lastAt: t.last_review_at,
    },
    {
      id: "clean", x: COL[2], y: ROW[3], title: "Cleaning agent", icon: ICON.brush, job: "Typed edits from review findings; every edit a revision you can undo",
      tone: v("clean_pending") ? "warn" : "live", status: v("clean_pending") ? `${n(v("clean_pending"))} waiting for a person` : "live",
      detail: `${n(v("clean_applied"))} applied · ${n(v("clean_dropped"))} dropped · ${n(v("clean_undone"))} undone`, lastAt: t.last_clean_at,
    },
    {
      id: "lessons", x: COL[3], y: ROW[3], title: "Working memory", icon: ICON.book, job: "Lessons from review and graph context for each agent",
      tone: "live", status: `${n(v("lessons_active"))} active`,
      detail: `${n(v("context_calls"))} calls · ${n(v("lessons_retired"))} retired · ${n(v("lessons_promoted"))} promoted`, lastAt: t.last_lesson_at,
    },
  ];
  const live = (from: string, to: string, out: Side, inn: Side, label: string): Link => ({ from, to, out, in: inn, label, live: true });
  const plan = (from: string, to: string, out: Side, inn: Side, label = ""): Link => ({ from, to, out, in: inn, label, live: false });
  const links: Link[] = [
    live("streams", "noise", "r", "l", `${n(v("stream_spans"))} spans`),
    live("noise", "speaker", "r", "l", `${n(v("conversation"))} conversation`),
    live("speaker", "entities", "b", "t", `${n(v("attributed"))} attributed`),
    plan("x", "episodes", "r", "l", "later"),
    live("articles", "episodes", "r", "l", `${n(v("episodes"))} episodes`),
    live("episodes", "entities", "r", "l", `${n(v("spans"))} spans`),
    live("episodes", "arguments", "b", "l", `${n(v("episodes"))} episodes`),
    live("entities", "arguments", "b", "t", `${n(v("mentions"))} candidates`),
    live("arguments", "merge", "r", "l", `${n(v("drafted"))} drafted`),
    live("merge", "resolve", "t", "l", `${n(v("pairs"))} pairs checked`),
    live("resolve", "publish", "r", "t", `${n(v("merged"))} merged`),
    live("merge", "publish", "r", "l", `${n(v("filed"))} filed`),
    live("publish", "outcomes", "b", "t", `${n(v("moves"))} moves`),
    live("identity", "publish", "t", "bl", `${n(v("voice_matched"))} by voice · ${n(v("voice_asked"))} asked`),
    live("review", "publish", "t", "bl", `${n(v("reviewed"))} reviewed`),
    live("clean", "publish", "t", "bl", `${n(v("reextracted"))} re-extracted`),
    live("lessons", "arguments", "t", "b", `${n(v("lessons_active"))} active`),
  ];
  return { specs, links };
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
  const [nodes, setNodes, onNodesChange] = useNodesState<StageNode>([]);
  useEffect(() => {
    setNodes((cur) => {
      const measured = new Map(cur.map((nd) => [nd.id, nd.measured]));
      return specs.map(({ id, x, y, ...data }) => ({
        id,
        type: "stage",
        position: { x, y },
        measured: measured.get(id),
        data: { ...data, now, dim: on !== null && !on.has(id) },
      }));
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
    <div className="h-[560px] overflow-hidden rounded-xl border border-line bg-surface" data-pipeline-map>
      <ReactFlow
        nodes={nodes}
        onNodesChange={onNodesChange}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: 0.08 }}
        minZoom={0.3}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        zoomOnScroll={false}
        preventScrolling={false}
        proOptions={{ hideAttribution: true }}
        onNodeMouseEnter={(_, nd) => setHover(nd.id)}
        onNodeMouseLeave={() => setHover(null)}
        onNodeClick={(_, nd) => setPinned((p) => (p === nd.id ? null : nd.id))}
        onPaneClick={() => setPinned(null)}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} color="var(--line)" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
    </div>
  );
}
