"use client";

import "@xyflow/react/dist/style.css";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getSmoothStepPath,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { DATA_GAP, DATA_H, groupSize, layoutPipeline, parentsOf } from "@/lib/pipelines/layout";
import type { Band, Entity, Lane, Pipeline, Step } from "@/lib/pipelines/types";

const BAND_LABEL: Record<Band, string> = { box: "On the GPU box", https: "Over HTTPS", fiber: "In Fiber" };
const LANE_LABEL: Record<Lane, string> = { audio: "Audio", picture: "Picture", names: "Names" };

export type LiveStatus = { line: string; tone: "live" | "warn" | "idle" };
const LIVE_DOT: Record<LiveStatus["tone"], string> = {
  live: "var(--bull)",
  warn: "var(--warn)",
  idle: "var(--ink-faint)",
};

type ProcessData = { step: Step; badge: string; selected: boolean; dim: boolean; live?: LiveStatus };
type GroupData = { step: number; entities: Entity[]; stacked: boolean; selected: number | null; dim: boolean; onPick: (id: string) => void };
type BandData = { band: Band };
type LaneData = { lane: Lane; optional: boolean };
type FlowData = { lit: boolean; dim: boolean; centerY?: number };

const hidden = "!size-1 !min-w-0 !border-0 !bg-transparent";

function ProcessNode({ data }: NodeProps<Node<ProcessData, "process">>) {
  const edge = data.step.role !== "step";
  return (
    <div
      className={`relative flex h-[72px] w-[300px] cursor-pointer items-center gap-3 rounded-xl border bg-bg px-3.5 shadow-sm transition ${data.step.optional ? "border-dashed" : ""} ${data.selected ? "border-accent ring-2 ring-accent/25" : "border-ink-faint/35 hover:border-ink-faint"} ${data.dim ? "opacity-35" : ""}`}
    >
      <Handle type="target" position={Position.Top} className={hidden} isConnectable={false} />
      <span
        className={`grid size-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold tabular-nums ${edge ? "bg-ink text-bg" : "border border-line bg-surface text-ink-soft"}`}
      >
        {data.badge}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[14px] font-semibold text-ink">{data.step.title}</span>
        <span className="block truncate font-mono text-[11px] text-ink-faint">{data.step.runs}</span>
        {data.live && (
          <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-soft tabular-nums">
            <span className="size-1.5 shrink-0 rounded-full" style={{ background: LIVE_DOT[data.live.tone] }} />
            <span className="truncate">{data.live.line}</span>
          </span>
        )}
      </span>
      {data.step.optional && (
        <span className="absolute -top-2 right-3 rounded-full border border-line bg-bg px-1.5 text-[10px] font-semibold tracking-wide text-ink-soft uppercase" title={data.step.optional}>
          Optional
        </span>
      )}
      <Handle type="source" position={Position.Bottom} className={hidden} isConnectable={false} />
    </div>
  );
}

/** A step's outputs in one frame, in a row or stacked inside a lane; each card opens its own details. */
function GroupNode({ data }: NodeProps<Node<GroupData, "outputs">>) {
  const { pad, card } = groupSize(data.entities.length, data.stacked);
  return (
    <div
      style={{ padding: pad, gap: DATA_GAP }}
      className={`flex rounded-xl transition-opacity ${data.stacked ? "flex-col" : ""} ${data.entities.length > 1 ? "border border-line bg-bg/60" : ""} ${data.dim ? "opacity-35" : ""}`}
    >
      <Handle type="target" position={Position.Top} className={hidden} isConnectable={false} />
      {data.entities.map((e, j) => (
        <button
          key={j}
          type="button"
          onClick={(ev) => {
            ev.stopPropagation();
            data.onPick(`d${data.step}.${j}`);
          }}
          style={{ width: card }}
          className={`nodrag h-[58px] shrink-0 cursor-pointer rounded-lg border bg-surface px-3 py-2 text-left transition ${e.updates ? "border-dashed" : ""} ${data.selected === j ? "border-accent ring-2 ring-accent/25" : "border-line hover:border-ink-faint"}`}
        >
          <span className="flex items-center gap-1.5">
            <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 text-ink-faint" fill="none" stroke="currentColor" strokeWidth={1.3} aria-hidden>
              <rect x="2" y="3" width="12" height="10" rx="1.5" />
              <path d="M2 6.5h12M6 6.5V13" />
            </svg>
            <span className="truncate font-mono text-[12.5px] font-semibold text-ink">{e.name}</span>
            {e.updates && <span className="shrink-0 text-[10.5px] text-ink-faint">sets</span>}
          </span>
          <span className="mt-1 block truncate text-[11px] text-ink-faint">
            {e.where} · {e.fields.length} {e.fields.length === 1 ? "field" : "fields"}
          </span>
        </button>
      ))}
      <Handle type="source" position={Position.Bottom} className={hidden} isConnectable={false} />
    </div>
  );
}

function BandNode({ data, width, height }: NodeProps<Node<BandData, "band">>) {
  return (
    <div
      style={{ width, height }}
      className={`pointer-events-none rounded-2xl ${data.band === "https" ? "border border-dashed border-line" : "bg-sunk/55"}`}
    >
      <span className="absolute top-4 left-5 text-[10.5px] font-semibold tracking-[0.14em] text-ink-faint uppercase">{BAND_LABEL[data.band]}</span>
    </div>
  );
}

/** The name of a lane above its first step. */
function LaneNode({ data }: NodeProps<Node<LaneData, "lane">>) {
  return (
    <span className="pointer-events-none flex items-center gap-1.5 text-[10.5px] font-semibold tracking-[0.14em] whitespace-nowrap text-ink-faint uppercase">
      <span className="size-1.5 rounded-full bg-ink-faint" />
      {LANE_LABEL[data.lane]}
      {data.optional && <span className="font-normal">· optional</span>}
    </span>
  );
}

function FlowEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps<Edge<FlowData, "flow">>) {
  // The layout says where a line between two steps turns, so it stays in the space between rows.
  const [path] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 14, centerY: data?.centerY });
  const lit = !!data?.lit;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={lit ? "url(#arrow-lit)" : "url(#arrow)"}
        style={{ stroke: lit ? "var(--accent)" : "var(--ink-faint)", strokeWidth: lit ? 1.8 : 1.2, opacity: data?.dim ? 0.25 : 1, transition: "opacity 150ms" }}
      />
      {lit && (
        <circle r={3} fill="var(--accent)">
          <animateMotion dur="1.4s" repeatCount="indefinite" path={path} />
        </circle>
      )}
    </>
  );
}

const nodeTypes = { process: ProcessNode, outputs: GroupNode, band: BandNode, lane: LaneNode };
const edgeTypes = { flow: FlowEdge };

function Markers() {
  return (
    <svg className="absolute size-0" aria-hidden>
      <defs>
        {[
          ["arrow", "var(--ink-faint)"],
          ["arrow-lit", "var(--accent)"],
        ].map(([id, color]) => (
          <marker key={id} id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={color} />
          </marker>
        ))}
      </defs>
    </svg>
  );
}

/** The pipeline as a graph: processes and the data they hand on, top to bottom, with the box's lanes side by side. A click opens the details. */
export function PipelineDiagram({ pipeline, live }: { pipeline: Pipeline; live?: Record<string, LiveStatus> }) {
  return (
    <ReactFlowProvider>
      <Diagram pipeline={pipeline} live={live} />
    </ReactFlowProvider>
  );
}

const badge = (s: Step, n: number) => (s.role === "in" ? "In" : s.role === "out" ? "Out" : String(n));

function Diagram({ pipeline, live }: { pipeline: Pipeline; live?: Record<string, LiveStatus> }) {
  const layout = useMemo(() => layoutPipeline(pipeline), [pipeline]);
  const parents = useMemo(() => parentsOf(pipeline), [pipeline]);
  const [selected, setSelected] = useState<string | null>(null);
  const flow = useReactFlow();
  // Steps are numbered as the graph reads: row by row, left to right.
  const numbers = useMemo(() => {
    const at = (i: number) => layout.nodes[2 * i];
    const order = pipeline.steps.map((_, i) => i).sort((a, b) => at(a).y - at(b).y || at(a).x - at(b).x);
    const out: number[] = [];
    let n = 0;
    for (const i of order) out[i] = pipeline.steps[i].role === "step" ? ++n : n;
    return out;
  }, [pipeline, layout]);

  // A data card lives in its step's group node; lines light up around that node.
  const focus = selected?.startsWith("d") ? `g${/\d+/.exec(selected)![0]}` : selected;
  const near = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const e of layout.edges) if (e.source === focus || e.target === focus) s.add(e.source).add(e.target);
    return s;
  }, [focus, layout]);

  const select = useCallback(
    (id: string | null, center = false) => {
      setSelected(id);
      const m = id ? /^([pd])(\d+)(?:\.(\d+))?$/.exec(id) : null;
      const n = m && layout.nodes.find((x) => x.id === (m[1] === "p" ? `p${m[2]}` : `g${m[2]}`));
      if (!n || !center) return;
      const stacked = !!pipeline.steps[n.step].lane;
      const g = groupSize(pipeline.steps[n.step].produces.length, stacked);
      const k = Number(m[3]);
      const dx = m[3] === undefined || stacked ? n.w / 2 : g.pad + k * (g.card + DATA_GAP) + g.card / 2;
      const dy = m[3] !== undefined && stacked ? g.pad + k * (DATA_H + DATA_GAP) + DATA_H / 2 : n.h / 2;
      void flow.setCenter(n.x + dx + 160, n.y + dy, { zoom: Math.max(flow.getZoom(), 0.8), duration: 400 });
    },
    [flow, layout, pipeline],
  );

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && setSelected(null);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  const nodes: Node[] = [
    ...layout.bands.map((b, i) => ({
      id: `band${i}`,
      type: "band",
      position: { x: b.x, y: b.y },
      width: b.w,
      height: b.h,
      data: { band: b.band },
      selectable: false,
      draggable: false,
      zIndex: -1,
    })),
    ...layout.lanes.map((l) => ({
      id: `lane-${l.lane}`,
      type: "lane",
      position: { x: l.x, y: l.y },
      data: { lane: l.lane, optional: pipeline.steps.filter((s) => s.lane === l.lane).every((s) => s.optional) },
      selectable: false,
      draggable: false,
    })),
    ...layout.nodes.map((n) => {
      const step = pipeline.steps[n.step];
      const common = { id: n.id, position: { x: n.x, y: n.y }, width: n.w, height: n.h, draggable: false };
      const dim = !!near && !near.has(n.id);
      const picked = selected?.startsWith(`d${n.step}.`) ? Number(selected.split(".")[1]) : null;
      return n.kind === "process"
        ? { ...common, type: "process", data: { step, badge: badge(step, numbers[n.step]), selected: selected === n.id, dim, live: step.live ? live?.[step.live] : undefined } }
        : { ...common, type: "outputs", selectable: false, data: { step: n.step, entities: step.produces, stacked: !!step.lane, selected: picked, dim, onPick: (id: string) => select(id === selected ? null : id) } };
    }),
  ];
  const edges: Edge[] = layout.edges.map((e) => {
    const lit = !!focus && (e.source === focus || e.target === focus);
    return { id: e.id, source: e.source, target: e.target, type: "flow", data: { lit, dim: !!focus && !lit, centerY: e.centerY } };
  });
  // Open on the top of the graph at a readable size; the rest is a scroll away.
  const first = layout.nodes.filter((n) => n.y < 760).map((n) => ({ id: n.id }));

  return (
    <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-line bg-bg">
      <Markers />
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodeClick={(_, n) => n.type === "process" && select(n.id === selected ? null : n.id)}
        onPaneClick={() => setSelected(null)}
        nodesConnectable={false}
        nodesDraggable={false}
        elementsSelectable={false}
        panOnScroll
        zoomOnScroll={false}
        minZoom={0.25}
        maxZoom={1.6}
        fitView
        fitViewOptions={{ nodes: first, maxZoom: 1, padding: 0.12 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="var(--line)" />
        <Controls showInteractive={false} position="bottom-left" />
      </ReactFlow>
      {selected && <Details pipeline={pipeline} live={live} parents={parents} id={selected} numbers={numbers} onSelect={(id) => select(id, true)} onClose={() => setSelected(null)} />}
      {!selected && (
        <p className="pointer-events-none absolute top-3 right-4 rounded-full border border-line bg-bg/90 px-3 py-1 text-[12px] text-ink-faint">
          Click a step or a data shape for details · scroll to follow the flow down
        </p>
      )}
    </div>
  );
}

function Details({ pipeline, live, parents, id, numbers, onSelect, onClose }: { pipeline: Pipeline; live?: Record<string, LiveStatus>; parents: number[][]; id: string; numbers: number[]; onSelect: (id: string) => void; onClose: () => void }) {
  const [, si, di] = /^[pd](\d+)(?:\.(\d+))?$/.exec(id) ?? [];
  const i = Number(si);
  const step = pipeline.steps[i];
  if (!step) return null;
  const stepLive = step.live ? live?.[step.live] : undefined;
  const label = (k: number) => {
    const s = pipeline.steps[k];
    return s.role === "in" ? "Input" : s.role === "out" ? "Output" : `Step ${numbers[k]}`;
  };
  const chips = (k: number) => pipeline.steps[k]?.produces.map((e, j) => <Chip key={`${k}.${j}`} onClick={() => onSelect(`d${k}.${j}`)} mono>{e.name}</Chip>);
  const readers = parents.flatMap((ps, k) => (ps.includes(i) ? [k] : []));
  const firstOf = (name: string) => {
    for (const [k, s] of pipeline.steps.entries()) {
      const j = s.produces.findIndex((e) => e.name === name && !e.updates);
      if (j >= 0) return `d${k}.${j}`;
    }
    return null;
  };

  return (
    <aside className="absolute inset-y-0 right-0 z-10 flex w-[400px] max-w-full flex-col border-l border-line bg-bg shadow-[-8px_0_24px_rgba(11,16,32,0.06)]">
      <div className="flex items-start justify-between gap-3 border-b border-line px-5 pt-4 pb-3">
        {di === undefined ? (
          <div className="min-w-0">
            <p className="text-[11px] font-semibold tracking-[0.12em] text-ink-faint uppercase">
              {label(i)} · {BAND_LABEL[step.band]}
              {step.lane ? ` · ${LANE_LABEL[step.lane]}` : ""}
            </p>
            <h2 className="mt-1 text-[17px] font-semibold text-ink">{step.title}</h2>
            <p className="mt-1 font-mono text-[11.5px] leading-snug text-ink-faint">{step.runs}</p>
          </div>
        ) : (
          <div className="min-w-0">
            <p className="text-[11px] font-semibold tracking-[0.12em] text-ink-faint uppercase">{step.produces[Number(di)].updates ? "Fields set" : "Data"} · {step.produces[Number(di)].where}</p>
            <h2 className="mt-1 font-mono text-[17px] font-semibold text-ink">{step.produces[Number(di)].name}</h2>
          </div>
        )}
        <button type="button" onClick={onClose} aria-label="Close details" className="-mr-1 rounded-md p-1 text-ink-faint hover:bg-sunk hover:text-ink">
          <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden>
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
        {di === undefined ? (
          <>
            <p className="text-[14px] leading-relaxed text-ink-soft">{step.does}</p>
            {stepLive && (
              <p className="flex items-start gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-[12.5px] leading-snug text-ink tabular-nums">
                <span className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: LIVE_DOT[stepLive.tone] }} />
                <span>{stepLive.line}</span>
              </p>
            )}
            {step.optional && (
              <p className="rounded-lg border border-dashed border-line px-3 py-2 text-[13px] leading-relaxed text-ink-soft">
                <span className="font-semibold text-ink">Optional.</span> {step.optional}
              </p>
            )}
            {parents[i].length > 0 && <Group title="Takes">{parents[i].map((k) => chips(k))}</Group>}
            <Group title="Produces">{chips(i)}</Group>
            {readers.length > 0 && (
              <Group title="Read by">
                {readers.map((k) => (
                  <Chip key={k} onClick={() => onSelect(`p${k}`)}>
                    {pipeline.steps[k].title}
                  </Chip>
                ))}
              </Group>
            )}
          </>
        ) : (
          <>
            {step.produces[Number(di)].updates && <p className="text-[13px] text-ink-soft">This step fills in fields on rows an earlier step made.</p>}
            <ul className="divide-y divide-line rounded-lg border border-line">
              {step.produces[Number(di)].fields.map((f) => {
                const to = f.ref ? firstOf(f.ref) : null;
                return (
                  <li key={f.name} className="px-3 py-2">
                    <div className="flex items-baseline gap-2">
                      <span className="w-5 shrink-0 font-mono text-[9.5px] font-semibold text-ink-faint">{f.key === "pk" ? "PK" : f.key === "fk" ? "FK" : ""}</span>
                      <span className="min-w-0 font-mono text-[13px] break-words text-ink">{f.name}</span>
                      <span className="ml-auto pl-3 text-right font-mono text-[12px] break-words text-ink-soft">
                        {f.type}
                        {f.ref &&
                          (to ? (
                            <button type="button" onClick={() => onSelect(to)} className="ml-1 text-accent hover:underline">
                              → {f.ref}
                            </button>
                          ) : (
                            <span className="ml-1 text-accent">→ {f.ref}</span>
                          ))}
                      </span>
                    </div>
                    {f.note && <p className="mt-0.5 pl-7 text-[12px] text-ink-faint">{f.note}</p>}
                  </li>
                );
              })}
            </ul>
            <Group title="Made by">
              <Chip onClick={() => onSelect(`p${i}`)}>{step.title}</Chip>
            </Group>
            {readers.length > 0 && (
              <Group title="Read by">
                {readers.map((k) => (
                  <Chip key={k} onClick={() => onSelect(`p${k}`)}>
                    {pipeline.steps[k].title}
                  </Chip>
                ))}
              </Group>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="mb-2 text-[11px] font-semibold tracking-[0.12em] text-ink-faint uppercase">{title}</h3>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

function Chip({ children, onClick, mono = false }: { children: React.ReactNode; onClick: () => void; mono?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-md border border-line bg-surface px-2 py-1 text-[12.5px] text-ink hover:border-ink-faint ${mono ? "font-mono" : ""}`}
    >
      {children}
    </button>
  );
}
