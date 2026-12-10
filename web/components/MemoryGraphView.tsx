"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { clusterMemory } from "@/lib/graph-clusters";
import type { GraphKind, MemoryGraph } from "@/lib/memory-graph";

const KINDS: { kind: GraphKind; label: string; color: string }[] = [
  { kind: "asset", label: "Tokens", color: "#1d2827" },
  { kind: "org", label: "Organizations", color: "#7d7a73" },
  { kind: "person", label: "People", color: "#5d5470" },
  { kind: "claim", label: "Claims", color: "#a39d93" },
  { kind: "event", label: "Events", color: "#93661f" },
  { kind: "lesson", label: "Lessons", color: "#3b7350" },
];
const COLOR = Object.fromEntries(KINDS.map((k) => [k.kind, k.color])) as Record<GraphKind, string>;
const ACCENT = "#a3433a";
const BG = "#ffffff";

type Sim = { x: number; y: number; vx: number; vy: number; r: number; fixed: boolean };
type Disc = { x: number; y: number; r: number };
type View = { x: number; y: number; k: number };

const short = (s: string, n = 48) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const tint = (c: number, a: number) => `hsla(${(c * 137.5 + 20) % 360}, 32%, 42%, ${a})`;
// Below this many nodes a cluster is a stray island, not a topic worth a disc or a name.
const TOPIC = 6;

/**
 * Fiber's memory as clustered force graph on a canvas. Louvain groups the graph into topics; each topic settles inside
 * its own tinted disc and the discs pack against each other, so links between topics read as faint bridges. Entities
 * are hubs sized by how much links to them. Hover lights a node's neighbours, drag moves a node or pans, the wheel
 * zooms, a click opens the node's details, and a click on a disc or a topic in the list flies to that topic.
 */
export function MemoryGraphView({ graph }: { graph: MemoryGraph }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hidden, setHidden] = useState<Set<GraphKind>>(new Set());
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const live = useRef({ hover: null as string | null, hidden, query, selected, flyTo: (_c: number) => {} });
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

  const { of: clusterOf, clusters } = useMemo(() => clusterMemory(graph), [graph]);
  const topics = clusters.filter((c) => c.size >= TOPIC);

  const counts = useMemo(() => {
    const c = {} as Record<GraphKind, number>;
    for (const n of graph.nodes) c[n.kind] = (c[n.kind] ?? 0) + 1;
    return c;
  }, [graph]);

  useEffect(() => {
    const el = canvas.current!;
    const ctx = el.getContext("2d")!;
    const N = graph.nodes.length;
    const members: number[][] = clusters.map(() => []);
    clusterOf.forEach((c, i) => members[c].push(i));
    // Discs and their members are seeded on golden spirals, biggest topic in the middle, so every load settles alike.
    const disc: Disc[] = clusters.map((_, c) => {
      const a = c * 2.399963, d = 60 * Math.sqrt(c);
      return { x: Math.cos(a) * d, y: Math.sin(a) * d, r: 0 };
    });
    const sim: Sim[] = new Array(N);
    for (const [c, m] of members.entries())
      m.forEach((i, rank) => {
        const a = rank * 2.399963, d = 8 * Math.sqrt(rank);
        sim[i] = { x: disc[c].x + Math.cos(a) * d, y: disc[c].y + Math.sin(a) * d, vx: 0, vy: 0, r: 2.5 + Math.sqrt(degree[i]) * 1.9, fixed: false };
      });
    const edges = graph.links.map((l) => [index.get(l.source)!, index.get(l.target)!] as const);
    const inner = edges.filter(([i, j]) => clusterOf[i] === clusterOf[j]);
    const view: View = { x: 0, y: 0, k: 0.9 };
    let alpha = 1, w = 0, h = 0, frame = 0, framed = false, fly: View | null = null, hoverDisc: number | null = null;
    let drag: { node: number | null; sx: number; sy: number; vx: number; vy: number; moved: boolean } | null = null;

    const visible = (i: number) => !live.current.hidden.has(graph.nodes[i].kind);

    function tick() {
      // Nodes only push against their own topic; the discs keep topics apart. ponytail: O(size²) per topic, fine while
      // the biggest topic is a few thousand nodes; Barnes-Hut if one outgrows that.
      for (const m of members)
        for (let p = 0; p < m.length; p++) {
          const i = m[p];
          if (!visible(i)) continue;
          const a = sim[i];
          for (let q = p + 1; q < m.length; q++) {
            const j = m[q];
            if (!visible(j)) continue;
            const b = sim[j];
            let dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
            if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 0.5; }
            if (d2 > 90000) continue;
            const f = (220 * alpha) / d2;
            a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
          }
        }
      for (const [i, j] of inner) {
        if (!visible(i) || !visible(j)) continue;
        const a = sim[i], b = sim[j];
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
        const rest = 26 + a.r + b.r;
        const f = ((d - rest) / d) * 0.06 * alpha;
        const wa = degree[j] / (degree[i] + degree[j]);
        a.vx += dx * f * wa; a.vy += dy * f * wa; b.vx -= dx * f * (1 - wa); b.vy -= dy * f * (1 - wa);
      }
      for (let i = 0; i < N; i++) {
        const s = sim[i], c = disc[clusterOf[i]];
        if (s.fixed) { s.vx = s.vy = 0; continue; }
        s.vx -= (s.x - c.x) * 0.03 * alpha; s.vy -= (s.y - c.y) * 0.03 * alpha;
        s.vx *= 0.6; s.vy *= 0.6;
        s.x += s.vx; s.y += s.vy;
      }
      packDiscs();
      alpha = Math.max(alpha * 0.985, 0.02);
    }

    // Each disc wraps its visible members, drifts to the middle and is shoved out of its neighbours' way, carrying its
    // members along rigidly so a topic never smears into the next one.
    function packDiscs() {
      for (const [c, m] of members.entries()) {
        let r = 0;
        for (const i of m) if (visible(i)) r = Math.max(r, Math.hypot(sim[i].x - disc[c].x, sim[i].y - disc[c].y) + sim[i].r);
        disc[c].r = r && r + 10;
      }
      for (const [c, d] of disc.entries()) {
        const pull = { x: -d.x * 0.02 * alpha, y: -d.y * 0.02 * alpha };
        shiftDisc(c, pull.x, pull.y);
      }
      for (let pass = 0; pass < 3; pass++)
        for (let a = 0; a < disc.length; a++) {
          if (!disc[a].r) continue;
          for (let b = a + 1; b < disc.length; b++) {
            if (!disc[b].r) continue;
            let dx = disc[b].x - disc[a].x, dy = disc[b].y - disc[a].y;
            const d = Math.hypot(dx, dy) || 1, gap = disc[a].r + disc[b].r + 16 - d;
            if (gap <= 0) continue;
            if (d === 1) { dx = 1; dy = 0; }
            const ma = disc[a].r ** 2, mb = disc[b].r ** 2, push = gap / d;
            shiftDisc(a, -dx * push * (mb / (ma + mb)), -dy * push * (mb / (ma + mb)));
            shiftDisc(b, dx * push * (ma / (ma + mb)), dy * push * (ma / (ma + mb)));
          }
        }
    }

    function shiftDisc(c: number, x: number, y: number) {
      disc[c].x += x; disc[c].y += y;
      for (const i of members[c]) if (!sim[i].fixed) { sim[i].x += x; sim[i].y += y; }
    }

    function hitDisc(px: number, py: number) {
      const p = toWorld(px, py);
      let best: number | null = null;
      for (const [c, d] of disc.entries())
        if (clusters[c].size >= TOPIC && d.r && Math.hypot(d.x - p.x, d.y - p.y) < d.r && (best === null || d.r < disc[best].r)) best = c;
      return best;
    }

    function flyTo(c: number) {
      const d = disc[c];
      if (!d.r || !w) return;
      const k = Math.min(4, Math.min(w - 32, h - 72) / (2 * d.r));
      fly = { k, x: -d.x * k, y: -d.y * k + 12 };
      framed = true;
    }
    live.current.flyTo = flyTo;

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

      const quiet = focus !== null || match !== null;
      for (const [c, d] of disc.entries()) {
        if (!d.r || clusters[c].size < TOPIC) continue;
        ctx.beginPath();
        ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
        ctx.fillStyle = tint(c, quiet ? 0.025 : 0.06);
        ctx.fill();
        ctx.strokeStyle = tint(c, c === hoverDisc ? 0.7 : quiet ? 0.1 : 0.28);
        ctx.lineWidth = (c === hoverDisc ? 1.6 : 1) / view.k;
        ctx.stroke();
      }

      for (const [i, j] of edges) {
        if (!visible(i) || !visible(j)) continue;
        const on = focus !== null && (i === focus || j === focus);
        const bridge = clusterOf[i] !== clusterOf[j];
        ctx.strokeStyle = on ? ACCENT : quiet ? "rgba(29,40,39,0.04)" : bridge ? "rgba(29,40,39,0.05)" : "rgba(29,40,39,0.16)";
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
        ctx.fillStyle = i === focus ? "#1d2827" : "#4d5350";
        ctx.fillText(short(n.label, i === focus ? 90 : hub ? 32 : 40), s.x, s.y + s.r + 3 / view.k);
      }

      // Topic names sit on top of their disc, sized with it on screen, and step back once node names take over.
      ctx.textBaseline = "bottom";
      for (const [c, d] of disc.entries()) {
        const screen = d.r * view.k;
        if (!d.r || clusters[c].size < TOPIC || screen < 28) continue;
        const px = Math.min(17, Math.max(10.5, screen * 0.09));
        ctx.globalAlpha = (quiet ? 0.35 : 1) * Math.min(1, Math.max(0.3, 2.6 - view.k));
        ctx.font = `600 ${px / view.k}px ui-sans-serif, system-ui, sans-serif`;
        ctx.fillStyle = tint(c, 1);
        ctx.fillText(short(clusters[c].name, Math.max(14, Math.round(screen / 5))), d.x, d.y - d.r - 4 / view.k);
      }
      ctx.globalAlpha = 1;
    }

    // Until the reader pans or zooms, the view follows the layout so the whole graph stays framed while it settles.
    function frameAll() {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const d of disc) {
        if (!d.r) continue;
        x0 = Math.min(x0, d.x - d.r); y0 = Math.min(y0, d.y - d.r); x1 = Math.max(x1, d.x + d.r); y1 = Math.max(y1, d.y + d.r);
      }
      if (!w || x0 === Infinity) return;
      // Screen-space margin so the topmost disc keeps room for its name.
      view.k = Math.min(2, Math.min((w - 32) / (x1 - x0), (h - 72) / (y1 - y0)));
      view.x = (-(x0 + x1) / 2) * view.k;
      view.y = (-(y0 + y1) / 2) * view.k + 12;
    }

    function loop() {
      if (alpha > 0.021 || drag?.node != null) tick();
      if (fly) {
        view.x += (fly.x - view.x) * 0.16; view.y += (fly.y - view.y) * 0.16; view.k += (fly.k - view.k) * 0.16;
        if (Math.abs(fly.k - view.k) < 0.002 && Math.hypot(fly.x - view.x, fly.y - view.y) < 0.5) fly = null;
      }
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
      fly = null;
      if (node !== null) { sim[node].fixed = true; alpha = Math.max(alpha, 0.3); }
      el.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      const { px, py } = pos(e);
      if (!drag) {
        const i = hit(px, py);
        live.current.hover = i === null ? null : graph.nodes[i].id;
        hoverDisc = i === null ? hitDisc(px, py) : null;
        el.style.cursor = i === null && hoverDisc === null ? "grab" : "pointer";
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
      if (!drag.moved) {
        setSelected(drag.node === null ? null : graph.nodes[drag.node].id);
        const c = drag.node === null ? hitDisc(drag.sx, drag.sy) : null;
        if (c !== null) flyTo(c);
      }
      drag = null;
      el.style.cursor = "grab";
    };
    const leave = () => { live.current.hover = null; hoverDisc = null; };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      framed = true;
      fly = null;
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
  }, [graph, index, neighbours, degree, clusterOf, clusters]);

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

      <div className="absolute top-3 left-3 rounded-md border border-line bg-bg/85 p-2.5 font-mono text-[11.5px] text-ink-soft backdrop-blur">
        {KINDS.map(({ kind, label, color }) => (
          <button
            key={kind}
            type="button"
            onClick={() => toggle(kind)}
            className={`flex w-full items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-sunk ${hidden.has(kind) ? "opacity-35" : ""}`}
          >
            <span className="size-2.5 rounded-full" style={{ background: color }} />
            <span className="flex-1">{label}</span>
            <span className="text-ink-faint tabular-nums">{counts[kind] ?? 0}</span>
          </button>
        ))}
        <p className="mt-2.5 mb-1 border-t border-line px-1 pt-2 text-[10.5px] tracking-wide text-ink-faint uppercase">
          {topics.length} topics
        </p>
        <div className="max-h-[38vh] overflow-y-auto">
          {topics.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => live.current.flyTo(c.id)}
              className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-sunk"
            >
              <span className="size-2.5 shrink-0 rounded-sm" style={{ background: tint(c.id, 0.75) }} />
              <span className="max-w-44 flex-1 truncate">{c.name}</span>
              <span className="text-ink-faint tabular-nums">{c.size}</span>
            </button>
          ))}
        </div>
      </div>

      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search memory…"
        className="absolute top-3 right-3 w-56 rounded-md border border-line bg-bg/85 px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-faint outline-none backdrop-blur focus:border-ink-faint"
      />

      {sel && (
        <aside className="absolute right-3 bottom-3 max-h-[55%] w-80 overflow-y-auto rounded-md border border-line bg-bg/95 p-4 text-ink backdrop-blur">
          <div className="flex items-start gap-2">
            <span className="mt-1.5 size-2.5 shrink-0 rounded-full" style={{ background: COLOR[sel.kind] }} />
            <p className="flex-1 text-[14px] leading-snug font-medium">{sel.label}</p>
            <button type="button" onClick={() => setSelected(null)} className="text-ink-faint hover:text-ink" aria-label="Close">
              ×
            </button>
          </div>
          {sel.detail && <p className="mt-1 pl-[18px] text-[12px] text-ink-faint">{sel.detail}</p>}
          {clusters[clusterOf[index.get(sel.id)!]].size >= TOPIC && (
            <button
              type="button"
              onClick={() => live.current.flyTo(clusterOf[index.get(sel.id)!])}
              className="mt-1 pl-[18px] text-left text-[12px] hover:underline"
              style={{ color: tint(clusterOf[index.get(sel.id)!], 1) }}
            >
              in {clusters[clusterOf[index.get(sel.id)!]].name}
            </button>
          )}
          {sel.href && (
            <Link href={sel.href} className="mt-2 inline-block pl-[18px] text-[12px] text-accent underline decoration-line underline-offset-2">
              Open page →
            </Link>
          )}
          <p className="mt-3 text-[11px] tracking-wide text-ink-faint uppercase">{selNeighbours.length} linked</p>
          <ul className="mt-1 space-y-1">
            {selNeighbours.map((n) => (
              <li key={n.id}>
                <button type="button" onClick={() => setSelected(n.id)} className="flex w-full items-start gap-2 text-left text-[12.5px] text-ink-soft hover:text-ink">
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
