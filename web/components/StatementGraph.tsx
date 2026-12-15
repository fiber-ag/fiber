"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { StatementGraph as Graph } from "@/lib/analogs";

type Sim = { x: number; y: number; vx: number; vy: number; r: number; held: boolean };
const SPREAD = 900;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/**
 * Statements as a force graph on a canvas, in the manner of a notes graph: each links to the few closest to it in
 * meaning, and "now" links to the past days it most resembles. Drag a node to move it, drag the background to pan,
 * scroll or use the buttons to zoom, hover to light a statement's neighbours, click to open it.
 */
export function StatementGraph({ graph, labels }: { graph: Graph; labels: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const controls = useRef({ zoom: (_f: number) => {}, reset: () => {} });
  const router = useRouter();
  const [tip, setTip] = useState<{ i: number; x: number; y: number } | null>(null);

  useEffect(() => {
    const el = canvas.current!;
    const ctx = el.getContext("2d")!;
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => css.getPropertyValue(name).trim();
    const C = { bullish: v("--bull"), bearish: v("--bear"), neutral: v("--ink-faint"), accent: v("--accent"), bg: v("--bg"), ink: v("--ink"), line: v("--ink-faint") };
    const N = graph.nodes.length;
    const HUB = N; // "now", the centre of the current statements
    const sim: Sim[] = graph.nodes.map((n) => ({ x: (n.x - 0.5) * SPREAD, y: (n.y - 0.5) * SPREAD * 0.7, vx: 0, vy: 0, r: n.rank && n.rank <= labels ? 11 : n.rank ? 6 : n.now ? 4.5 : 3.5, held: false }));
    sim.push({ x: (graph.center.x - 0.5) * SPREAD, y: (graph.center.y - 0.5) * SPREAD * 0.7, vx: 0, vy: 0, r: 12, held: false });
    const spokes = graph.nodes.flatMap((n, i) => (n.rank && n.rank <= labels ? [[HUB, i] as [number, number]] : []));
    const edges = [...graph.links, ...spokes];
    // Unlinked current statements still belong around "now": an undrawn pull keeps them from drifting to the rim.
    const tethers = graph.nodes.flatMap((n, i) => (n.now ? [i] : []));
    const near = sim.map(() => new Set<number>());
    for (const [a, b] of edges) { near[a].add(b); near[b].add(a); }

    const view = { x: 0, y: 0, k: 1 };
    let w = 0, h = 0, alpha = 1, frame = 0, hover: number | null = null;
    let drag: { node: number | null; sx: number; sy: number; vx: number; vy: number; moved: boolean } | null = null;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

    function tick() {
      // ponytail: every pair repels, fine for the ~600 nodes the server sends; a quadtree past a few thousand.
      for (let i = 0; i <= N; i++) {
        const a = sim[i];
        for (let j = i + 1; j <= N; j++) {
          const b = sim[j];
          let dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
          if (d2 > 40000) continue;
          if (d2 < 0.01) { dx = (i % 7) - 3; dy = (j % 5) - 2; d2 = 1; }
          const f = (140 * alpha) / d2;
          a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
        }
      }
      for (const [i, j] of edges) {
        const a = sim[i], b = sim[j];
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
        const f = ((d - (i === HUB ? 120 : 30)) / d) * (i === HUB ? 0.01 : 0.05) * alpha;
        a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
      }
      for (const i of tethers) {
        const a = sim[i], b = sim[HUB];
        a.vx += (b.x - a.x) * 0.012 * alpha; a.vy += (b.y - a.y) * 0.012 * alpha;
      }
      for (const s of sim) {
        if (s.held) { s.vx = s.vy = 0; continue; }
        s.vx -= s.x * 0.004 * alpha; s.vy -= s.y * 0.006 * alpha;
        s.vx *= 0.6; s.vy *= 0.6;
        s.x += s.vx; s.y += s.vy;
      }
      alpha = Math.max(alpha * 0.985, 0.015);
    }

    // Numbered days and "now" keep their size on screen so they stay readable zoomed out; the rest scale with the graph.
    const fixed = (i: number) => i === HUB || !!(graph.nodes[i].rank && graph.nodes[i].rank! <= labels);
    const rad = (i: number) => (fixed(i) ? sim[i].r / Math.min(Math.max(view.k, 0.65), 1.4) : sim[i].r);

    function draw() {
      ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.translate(w / 2 + view.x, h / 2 + view.y);
      ctx.scale(view.k, view.k);
      const lit = hover === null ? null : near[hover];
      const on = (i: number) => lit === null || i === hover || lit.has(i);
      ctx.lineWidth = 1 / view.k;
      for (const [i, j] of edges) {
        const hot = hover !== null && (i === hover || j === hover);
        ctx.strokeStyle = hot || i === HUB ? C.accent : C.line;
        ctx.lineWidth = (hot || i === HUB ? 1.4 : 0.8) / view.k;
        ctx.globalAlpha = hot ? 0.9 : lit ? 0.04 : i === HUB ? 0.4 : 0.16;
        ctx.beginPath(); ctx.moveTo(sim[i].x, sim[i].y); ctx.lineTo(sim[j].x, sim[j].y); ctx.stroke();
      }
      graph.nodes.forEach((n, i) => {
        const s = sim[i];
        const color = C[n.stance ?? "neutral"];
        const r = rad(i) + (i === hover ? 2 / view.k : 0);
        ctx.globalAlpha = on(i) ? (n.now || n.rank ? 1 : 0.55) : 0.1;
        ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, 6.2832);
        if (n.rank) {
          ctx.fillStyle = C.bg; ctx.fill();
          ctx.lineWidth = r * 0.24; ctx.strokeStyle = color; ctx.stroke();
          if (n.rank <= labels) {
            ctx.fillStyle = C.ink; ctx.font = `600 ${r}px system-ui`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
            ctx.fillText(String(n.rank), s.x, s.y + r * 0.06);
          }
        } else {
          ctx.fillStyle = n.now ? C.accent : color; ctx.fill();
        }
        // Names appear once there is room for them, as a notes graph does on zooming in.
        if (n.who && view.k > 1.7 && on(i)) {
          ctx.fillStyle = C.ink; ctx.globalAlpha *= 0.8; ctx.font = "5px system-ui"; ctx.textAlign = "center"; ctx.textBaseline = "top";
          ctx.fillText(n.who, s.x, s.y + s.r + 2);
        }
      });
      const hub = sim[HUB], hr = rad(HUB);
      ctx.globalAlpha = 0.16; ctx.fillStyle = C.accent; ctx.beginPath(); ctx.arc(hub.x, hub.y, hr * 2.1, 0, 6.2832); ctx.fill();
      ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(hub.x, hub.y, hr, 0, 6.2832); ctx.fill();
      ctx.lineWidth = hr * 0.3; ctx.strokeStyle = C.bg; ctx.stroke();
      ctx.font = `700 ${hr * 1.15}px system-ui`; ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.lineWidth = hr * 0.45;
      ctx.strokeText("NOW", hub.x + hr * 1.7, hub.y); ctx.fillStyle = C.ink; ctx.fillText("NOW", hub.x + hr * 1.7, hub.y);
    }

    function loop() {
      if (alpha > 0.016 || drag) tick();
      draw();
      frame = requestAnimationFrame(loop);
    }

    const toWorld = (px: number, py: number) => ({ x: (px - w / 2 - view.x) / view.k, y: (py - h / 2 - view.y) / view.k });
    function pick(px: number, py: number): number | null {
      const p = toWorld(px, py);
      let best: number | null = null, bd = Infinity;
      for (let i = 0; i <= N; i++) {
        const d = Math.hypot(sim[i].x - p.x, sim[i].y - p.y) - rad(i);
        if (d < 6 / view.k && d < bd) { bd = d; best = i; }
      }
      return best;
    }
    const at = (e: PointerEvent | WheelEvent) => { const b = el.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top] as const; };
    function zoomAt(px: number, py: number, f: number) {
      const k = Math.min(6, Math.max(0.35, view.k * f)), p = toWorld(px, py);
      view.x = px - w / 2 - p.x * k; view.y = py - h / 2 - p.y * k; view.k = k;
    }

    function down(e: PointerEvent) {
      const [px, py] = at(e);
      const node = pick(px, py);
      drag = { node, sx: px, sy: py, vx: view.x, vy: view.y, moved: false };
      if (node !== null) sim[node].held = true;
      el.setPointerCapture(e.pointerId);
    }
    function move(e: PointerEvent) {
      const [px, py] = at(e);
      if (!drag) {
        hover = pick(px, py);
        el.style.cursor = hover === null ? "grab" : hover === HUB ? "default" : "pointer";
        setTip(hover !== null && hover !== HUB ? { i: hover, x: px, y: py } : null);
        return;
      }
      if (Math.hypot(px - drag.sx, py - drag.sy) > 4) drag.moved = true;
      if (!drag.moved) return;
      setTip(null);
      if (drag.node === null) { view.x = drag.vx + px - drag.sx; view.y = drag.vy + py - drag.sy; }
      else { const p = toWorld(px, py); sim[drag.node].x = p.x; sim[drag.node].y = p.y; alpha = Math.max(alpha, 0.3); }
    }
    function up() {
      if (!drag) return;
      if (drag.node !== null) {
        sim[drag.node].held = false;
        if (!drag.moved && drag.node !== HUB) router.push(`/claims/${graph.nodes[drag.node].id}`);
      }
      drag = null;
    }
    function leave() { if (!drag) { hover = null; setTip(null); } }
    function wheel(e: WheelEvent) {
      e.preventDefault();
      const [px, py] = at(e);
      zoomAt(px, py, Math.exp(-e.deltaY * 0.0015));
    }
    function fit() {
      const xs = sim.map((s) => s.x), ys = sim.map((s) => s.y);
      const bw = Math.max(...xs) - Math.min(...xs) + 80, bh = Math.max(...ys) - Math.min(...ys) + 80;
      view.k = Math.min(1.6, w / bw, h / bh);
      view.x = -((Math.max(...xs) + Math.min(...xs)) / 2) * view.k; view.y = -((Math.max(...ys) + Math.min(...ys)) / 2) * view.k;
    }
    controls.current = { zoom: (f) => zoomAt(w / 2, h / 2, f), reset: fit };

    const sized = new ResizeObserver(() => {
      const first = w === 0;
      w = el.clientWidth; h = el.clientHeight;
      el.width = w * devicePixelRatio; el.height = h * devicePixelRatio;
      if (first) fit();
    });
    sized.observe(el);
    // Settle before the first paint so the graph does not arrive as an explosion (and not at all with reduced motion).
    for (let i = 0; i < (still ? 400 : 120); i++) tick();
    if (still) alpha = 0.015;
    el.addEventListener("pointerdown", down); el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up); el.addEventListener("pointerleave", leave);
    el.addEventListener("wheel", wheel, { passive: false });
    frame = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(frame); sized.disconnect();
      el.removeEventListener("pointerdown", down); el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); el.removeEventListener("pointerleave", leave);
      el.removeEventListener("wheel", wheel);
    };
  }, [graph, labels, router]);

  const n = tip && graph.nodes[tip.i];
  const button = "grid size-8 place-items-center rounded-md border border-line bg-bg text-[15px] text-ink-soft hover:border-accent hover:text-accent";
  return (
    <div className="relative min-h-[420px] flex-1 bg-surface/60 sm:min-h-[620px]">
      <canvas ref={canvas} className="absolute inset-0 block size-full touch-none" role="img" aria-label="Graph of statements linked by similarity of meaning. The list of closest past days below holds the same matches." />
      <div className="absolute top-3 right-3 flex gap-1.5">
        <button type="button" aria-label="Zoom in" className={button} onClick={() => controls.current.zoom(1.4)}>+</button>
        <button type="button" aria-label="Zoom out" className={button} onClick={() => controls.current.zoom(1 / 1.4)}>−</button>
        <button type="button" aria-label="Fit graph" className={`${button} w-auto px-2.5 text-[12.5px]`} onClick={() => controls.current.reset()}>Fit</button>
      </div>
      {n && tip && (
        <div className="pointer-events-none absolute z-10 w-72 rounded-xl border border-line bg-bg p-3 text-[13px] shadow-lg"
          style={{ left: Math.max(8, Math.min(tip.x + 14, (canvas.current?.clientWidth ?? 0) - 296)), top: tip.y + 16 }}>
          <p className="text-xs text-ink-soft">
            {n.rank ? `#${n.rank} closest · ` : n.now ? "Said now · " : ""}{n.who ?? "Reported"} · {day(n.at)}
          </p>
          <p className="mt-1 leading-snug text-ink">{n.text}</p>
          <p className="mt-1.5 text-xs text-ink-soft">{Math.round(n.match * 100)}% match to now{n.stance ? ` · ${n.stance}` : ""}</p>
        </div>
      )}
    </div>
  );
}
