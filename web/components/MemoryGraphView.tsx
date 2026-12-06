"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { GraphKind, MemoryGraph } from "@/lib/memory-graph";

const KINDS: { kind: GraphKind; label: string; color: string }[] = [
  { kind: "asset", label: "Tokens", color: "#e5e7eb" },
  { kind: "org", label: "Organizations", color: "#a1a1aa" },
  { kind: "person", label: "People", color: "#a78bfa" },
  { kind: "claim", label: "Claims", color: "#60a5fa" },
  { kind: "event", label: "Events", color: "#fbbf24" },
  { kind: "lesson", label: "Lessons", color: "#34d399" },
];
const COLOR = Object.fromEntries(KINDS.map((k) => [k.kind, k.color])) as Record<GraphKind, string>;
const ACCENT = "#8b5cf6";
const BG = "#18181b";

type Sim = { x: number; y: number; vx: number; vy: number; r: number; fixed: boolean };
type View = { x: number; y: number; k: number };

const short = (s: string, n = 48) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/**
 * Fiber's memory as an Obsidian-style force graph on a canvas. Entities are hubs sized by how much links to them;
 * claims, events and lessons hang off them. Hover lights a node's neighbours, drag moves a node or pans, the wheel
 * zooms, and a click opens the node's details.
 */
export function MemoryGraphView({ graph }: { graph: MemoryGraph }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hidden, setHidden] = useState<Set<GraphKind>>(new Set());
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const live = useRef({ hover: null as string | null, hidden, query, selected });
  live.current.hidden = hidden;
  live.current.query = query.trim().toLowerCase();
  live.current.selected = selected;

  const { index, neighbours, degree } = useMemo(() => {
    const index = new Map(graph.nodes.map((n, i) => [n.id, i]));
    const neighbours = graph.nodes.map(() => new Set<number>());
    for (const l of graph.links) {
      const a = index.get(l.source)!, b = index.get(l.target)!;
      neighbours[a].add(b);
      neighbours[b].add(a);
    }
    return { index, neighbours, degree: neighbours.map((s) => s.size) };
  }, [graph]);

  const counts = useMemo(() => {
    const c = {} as Record<GraphKind, number>;
    for (const n of graph.nodes) c[n.kind] = (c[n.kind] ?? 0) + 1;
    return c;
  }, [graph]);

  useEffect(() => {
    const el = canvas.current!;
    const ctx = el.getContext("2d")!;
    const N = graph.nodes.length;
    // Seeded on a spiral so every load settles into the same picture.
    const sim: Sim[] = graph.nodes.map((_, i) => {
      const a = i * 2.399963, d = 12 * Math.sqrt(i + 1);
      return { x: Math.cos(a) * d, y: Math.sin(a) * d, vx: 0, vy: 0, r: 2.5 + Math.sqrt(degree[i]) * 1.9, fixed: false };
    });
    const edges = graph.links.map((l) => [index.get(l.source)!, index.get(l.target)!] as const);
    const view: View = { x: 0, y: 0, k: 0.9 };
    let alpha = 1, w = 0, h = 0, frame = 0, framed = false;
    let drag: { node: number | null; sx: number; sy: number; vx: number; vy: number; moved: boolean } | null = null;

    const visible = (i: number) => !live.current.hidden.has(graph.nodes[i].kind);

    function tick() {
      // ponytail: O(n²) repulsion, fine to a few thousand nodes; Barnes-Hut if the graph outgrows that.
      for (let i = 0; i < N; i++) {
        if (!visible(i)) continue;
        const a = sim[i];
        for (let j = i + 1; j < N; j++) {
          if (!visible(j)) continue;
          const b = sim[j];
          let dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
          if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 0.5; }
          if (d2 > 90000) continue;
          const f = (220 * alpha) / d2;
          a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
        }
      }
      for (const [i, j] of edges) {
        if (!visible(i) || !visible(j)) continue;
        const a = sim[i], b = sim[j];
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
        const rest = 26 + a.r + b.r;
        const f = ((d - rest) / d) * 0.06 * alpha;
        const wa = degree[j] / (degree[i] + degree[j]);
        a.vx += dx * f * wa; a.vy += dy * f * wa; b.vx -= dx * f * (1 - wa); b.vy -= dy * f * (1 - wa);
      }
      for (let i = 0; i < N; i++) {
        const s = sim[i];
        if (s.fixed) { s.vx = s.vy = 0; continue; }
        s.vx -= s.x * 0.004 * alpha; s.vy -= s.y * 0.004 * alpha;
        s.vx *= 0.6; s.vy *= 0.6;
        s.x += s.vx; s.y += s.vy;
      }
      alpha = Math.max(alpha * 0.985, 0.02);
    }

    const toWorld = (px: number, py: number) => ({ x: (px - w / 2 - view.x) / view.k, y: (py - h / 2 - view.y) / view.k });
    function hit(px: number, py: number) {
      const p = toWorld(px, py);
      let best: number | null = null, bestD = Infinity;
      for (let i = 0; i < N; i++) {
        if (!visible(i)) continue;
        const d = Math.hypot(sim[i].x - p.x, sim[i].y - p.y);
        if (d < Math.max(sim[i].r + 3, 7 / view.k) && d < bestD) { best = i; bestD = d; }
      }
      return best;
    }

    function draw() {
      const { hover, query, selected } = live.current;
      const focus = hover !== null ? index.get(hover)! : selected !== null ? index.get(selected) ?? null : null;
      const lit = focus !== null ? neighbours[focus] : null;
      const match = query ? new Set(graph.nodes.flatMap((n, i) => (n.label.toLowerCase().includes(query) ? [i] : []))) : null;
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = BG;
      ctx.fillRect(0, 0, w, h);
      ctx.setTransform(dpr * view.k, 0, 0, dpr * view.k, dpr * (w / 2 + view.x), dpr * (h / 2 + view.y));

      ctx.lineWidth = 0.8 / view.k;
      for (const [i, j] of edges) {
        if (!visible(i) || !visible(j)) continue;
        const on = focus !== null && (i === focus || j === focus);
        ctx.strokeStyle = on ? ACCENT : focus !== null || match ? "rgba(161,161,170,0.07)" : "rgba(161,161,170,0.28)";
        ctx.lineWidth = (on ? 1.6 : 0.8) / view.k;
        ctx.beginPath();
        ctx.moveTo(sim[i].x, sim[i].y);
        ctx.lineTo(sim[j].x, sim[j].y);
        ctx.stroke();
      }

      for (let i = 0; i < N; i++) {
        if (!visible(i)) continue;
        const s = sim[i], n = graph.nodes[i];
        const dim = (focus !== null && i !== focus && !lit!.has(i)) || (match !== null && !match.has(i));
        ctx.globalAlpha = dim ? 0.15 : 1;
        ctx.fillStyle = i === focus ? ACCENT : COLOR[n.kind];
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
        if (n.id === selected) {
          ctx.strokeStyle = ACCENT;
          ctx.lineWidth = 2 / view.k;
          ctx.stroke();
        }
      }

      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (let i = 0; i < N; i++) {
        if (!visible(i)) continue;
        const s = sim[i], n = graph.nodes[i];
        const hub = n.kind !== "claim" && n.kind !== "lesson";
        // A big hub's claims would bury each other's names, so they wait for a closer zoom.
        const near = focus !== null && (i === focus || (lit!.has(i) && (hub || lit!.size <= 12 || view.k > 1.6)));
        // Labels fade in with zoom, hubs first, the way Obsidian shows more names as you lean in.
        const shown = near || (match?.has(i) ?? false) ? 1 : hub ? Math.min(1, Math.max(0, (view.k * s.r - 2.5) / 3)) : Math.min(1, Math.max(0, view.k - 2.2));
        const dim = (focus !== null && !near) || (match !== null && !match.has(i));
        if (shown <= 0 || dim) continue;
        ctx.globalAlpha = shown;
        ctx.font = `${(i === focus ? 12.5 : 11) / view.k}px ui-sans-serif, system-ui, sans-serif`;
        ctx.fillStyle = i === focus ? "#fafafa" : "#d4d4d8";
        ctx.fillText(short(n.label, i === focus ? 90 : hub ? 32 : 40), s.x, s.y + s.r + 3 / view.k);
      }
      ctx.globalAlpha = 1;
    }

    // Until the reader pans or zooms, the view follows the layout so the whole graph stays framed while it settles.
    function frameAll() {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < N; i++) {
        if (!visible(i)) continue;
        x0 = Math.min(x0, sim[i].x); y0 = Math.min(y0, sim[i].y); x1 = Math.max(x1, sim[i].x); y1 = Math.max(y1, sim[i].y);
      }
      if (!w || x0 === Infinity) return;
      view.k = Math.min(2, Math.min(w / (x1 - x0 + 80), h / (y1 - y0 + 80)));
      view.x = (-(x0 + x1) / 2) * view.k;
      view.y = (-(y0 + y1) / 2) * view.k;
    }

    function loop() {
      if (alpha > 0.021 || drag?.node != null) tick();
      if (!framed) frameAll();
      draw();
      frame = requestAnimationFrame(loop);
    }

    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      w = r.width; h = r.height;
      const dpr = window.devicePixelRatio || 1;
      el.width = Math.round(w * dpr); el.height = Math.round(h * dpr);
    });
    ro.observe(el);

    const pos = (e: PointerEvent | WheelEvent) => { const r = el.getBoundingClientRect(); return { px: e.clientX - r.left, py: e.clientY - r.top }; };
    const down = (e: PointerEvent) => {
      const { px, py } = pos(e);
      const node = hit(px, py);
      drag = { node, sx: px, sy: py, vx: view.x, vy: view.y, moved: false };
      if (node !== null) { sim[node].fixed = true; alpha = Math.max(alpha, 0.3); }
      el.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      const { px, py } = pos(e);
      if (!drag) {
        const i = hit(px, py);
        live.current.hover = i === null ? null : graph.nodes[i].id;
        el.style.cursor = i === null ? "grab" : "pointer";
        return;
      }
      if (Math.hypot(px - drag.sx, py - drag.sy) > 3) drag.moved = true;
      if (drag.node !== null) {
        const p = toWorld(px, py);
        sim[drag.node].x = p.x; sim[drag.node].y = p.y;
        alpha = Math.max(alpha, 0.3);
      } else {
        view.x = drag.vx + px - drag.sx; view.y = drag.vy + py - drag.sy;
        framed = true;
        el.style.cursor = "grabbing";
      }
    };
    const up = () => {
      if (!drag) return;
      if (drag.node !== null) sim[drag.node].fixed = false;
      if (!drag.moved) setSelected(drag.node === null ? null : graph.nodes[drag.node].id);
      drag = null;
      el.style.cursor = "grab";
    };
    const leave = () => { live.current.hover = null; };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      framed = true;
      const { px, py } = pos(e);
      const before = toWorld(px, py);
      view.k = Math.min(8, Math.max(0.15, view.k * Math.exp(-e.deltaY * 0.0015)));
      view.x = px - w / 2 - before.x * view.k;
      view.y = py - h / 2 - before.y * view.k;
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointerleave", leave);
    el.addEventListener("wheel", wheel, { passive: false });
    frame = requestAnimationFrame(loop);
    const reheat = () => { alpha = Math.max(alpha, 0.5); framed = false; };
    el.addEventListener("fiber:reheat", reheat);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointerleave", leave);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("fiber:reheat", reheat);
    };
  }, [graph, index, neighbours, degree]);

  const toggle = (kind: GraphKind) => {
    setHidden((cur) => {
      const next = new Set(cur);
      if (!next.delete(kind)) next.add(kind);
      return next;
    });
    canvas.current?.dispatchEvent(new Event("fiber:reheat"));
  };

  const sel = selected !== null ? graph.nodes[index.get(selected)!] : null;
  const selNeighbours = sel ? [...neighbours[index.get(sel.id)!]].map((i) => graph.nodes[i]) : [];

  return (
    <div className="relative h-[calc(100vh-190px)] min-h-[520px] overflow-hidden rounded-2xl border border-line" style={{ background: BG }}>
      <canvas ref={canvas} className="block size-full cursor-grab touch-none" aria-label="Memory graph" />

      <div className="absolute top-3 left-3 rounded-lg border border-white/10 bg-black/50 p-2.5 font-mono text-[11.5px] text-zinc-300 backdrop-blur">
        {KINDS.map(({ kind, label, color }) => (
          <button
            key={kind}
            type="button"
            onClick={() => toggle(kind)}
            className={`flex w-full items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-white/5 ${hidden.has(kind) ? "opacity-35" : ""}`}
          >
            <span className="size-2.5 rounded-full" style={{ background: color }} />
            <span className="flex-1">{label}</span>
            <span className="text-zinc-500 tabular-nums">{counts[kind] ?? 0}</span>
          </button>
        ))}
      </div>

      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search memory…"
        className="absolute top-3 right-3 w-56 rounded-lg border border-white/10 bg-black/50 px-3 py-1.5 text-[13px] text-zinc-200 placeholder:text-zinc-500 outline-none backdrop-blur focus:border-violet-400/60"
      />

      {sel && (
        <aside className="absolute right-3 bottom-3 max-h-[55%] w-80 overflow-y-auto rounded-xl border border-white/10 bg-black/70 p-4 text-zinc-200 backdrop-blur">
          <div className="flex items-start gap-2">
            <span className="mt-1.5 size-2.5 shrink-0 rounded-full" style={{ background: COLOR[sel.kind] }} />
            <p className="flex-1 text-[14px] leading-snug font-medium">{sel.label}</p>
            <button type="button" onClick={() => setSelected(null)} className="text-zinc-500 hover:text-zinc-200" aria-label="Close">
              ×
            </button>
          </div>
          {sel.detail && <p className="mt-1 pl-[18px] text-[12px] text-zinc-400">{sel.detail}</p>}
          {sel.href && (
            <Link href={sel.href} className="mt-2 inline-block pl-[18px] text-[12px] text-violet-300 hover:underline">
              Open page →
            </Link>
          )}
          <p className="mt-3 text-[11px] tracking-wide text-zinc-500 uppercase">{selNeighbours.length} linked</p>
          <ul className="mt-1 space-y-1">
            {selNeighbours.map((n) => (
              <li key={n.id}>
                <button type="button" onClick={() => setSelected(n.id)} className="flex w-full items-start gap-2 text-left text-[12.5px] text-zinc-300 hover:text-white">
                  <span className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: COLOR[n.kind] }} />
                  <span className="line-clamp-2">{n.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
      )}
    </div>
  );
}
