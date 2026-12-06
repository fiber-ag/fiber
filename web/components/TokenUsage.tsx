"use client";

import { useState } from "react";
import type { TokenSplit, TokenUsage as Usage } from "@/lib/monitor";

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const tok = (x: number) => compact.format(x);
const usd = (x: number) => `$${x.toFixed(x >= 100 ? 0 : 2)}`;
const sum = (t: TokenSplit) => t.input + t.cacheWrite + t.cacheRead + t.output;

// Parts of one whole, so one hue stepped dark to light; every part is also named with its count in the legend.
const PARTS = [
  { key: "input", label: "Input", color: "var(--ink)" },
  { key: "cacheWrite", label: "Cache write", color: "var(--accent)" },
  { key: "cacheRead", label: "Cache read", color: "#8fa49e" },
  { key: "output", label: "Output", color: "#c9d3cd" },
] as const;

const W = 720, H = 160;

/** Tokens per hour as an area, with a crosshair and a tooltip for the hovered hour. */
function HourlyChart({ points }: { points: Usage["hourly"] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...points.map((p) => p.tokens));
  const x = (i: number) => (i / Math.max(1, points.length - 1)) * W;
  const y = (v: number) => H - (v / max) * (H - 8);
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.tokens).toFixed(1)}`).join("");
  const hp = hover === null ? null : points[hover];
  const label = (iso: string) => new Date(iso).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" });

  return (
    <div className="relative">
      <div className="flex">
        <div className="flex h-[160px] w-12 shrink-0 flex-col justify-between pr-2 text-right text-[11px] text-ink-faint tabular-nums">
          <span>{tok(max)}</span>
          <span>{tok(max / 2)}</span>
          <span>0</span>
        </div>
        <div
          className="relative h-[160px] flex-1"
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setHover(Math.round(((e.clientX - r.left) / r.width) * (points.length - 1)));
          }}
          onMouseLeave={() => setHover(null)}
        >
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible" aria-label="Tokens per hour">
            {[0, 0.5, 1].map((f) => (
              <line key={f} x1={0} x2={W} y1={y(max * f)} y2={y(max * f)} stroke="var(--line)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            ))}
            <path d={`${line}L${W},${H}L0,${H}Z`} fill="var(--accent)" opacity={0.12} />
            <path d={line} fill="none" stroke="var(--accent)" strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
            {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} stroke="var(--ink-faint)" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
          </svg>
          {hp && hover !== null && (
            <>
              <span
                className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-bg bg-accent"
                style={{ left: `${(x(hover) / W) * 100}%`, top: `${(y(hp.tokens) / H) * 100}%` }}
              />
              <div
                className="pointer-events-none absolute top-0 z-10 rounded-md border border-line bg-bg px-2.5 py-1.5 text-[12px] whitespace-nowrap"
                style={hover > points.length / 2 ? { right: `${100 - (x(hover) / W) * 100}%`, marginRight: 10 } : { left: `${(x(hover) / W) * 100}%`, marginLeft: 10 }}
              >
                <div className="text-ink-faint" suppressHydrationWarning>{label(hp.at)}</div>
                <div className="font-medium text-ink tabular-nums">{hp.tokens.toLocaleString("en-US")} tokens</div>
                <div className="text-ink-soft tabular-nums">{usd(hp.cost)}</div>
              </div>
            </>
          )}
        </div>
      </div>
      <div className="mt-1 ml-12 flex justify-between text-[11px] text-ink-faint" suppressHydrationWarning>
        <span>{points[0] && label(points[0].at)}</span>
        <span>{points.at(-1) && label(points.at(-1)!.at)}</span>
      </div>
    </div>
  );
}

type Line = TokenSplit & { step: string; model: string };

/** Breakdown rows grouped under their model, biggest model first, each with its agents' subtotal. */
function byModel(rows: Line[]) {
  const groups = new Map<string, TokenSplit & { model: string; agents: Line[] }>();
  for (const r of rows) {
    const g = groups.get(r.model) ?? { model: r.model, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0, calls: 0, agents: [] };
    for (const k of ["input", "cacheWrite", "cacheRead", "output", "cost", "calls"] as const) g[k] += r[k];
    g.agents.push(r);
    groups.set(r.model, g);
  }
  return [...groups.values()].sort((a, b) => sum(b) - sum(a));
}

function Row({ name, t, total, strong }: { name: React.ReactNode; t: TokenSplit; total: number; strong?: boolean }) {
  const share = total ? sum(t) / total : 0;
  return (
    <tr className={strong ? "bg-sunk/50" : ""}>
      <td className="py-2 pr-3 pl-2">{name}</td>
      <td className="py-2 pr-3 text-right tabular-nums">{t.calls.toLocaleString("en-US")}</td>
      <td className={`py-2 pr-3 text-right tabular-nums ${strong ? "font-medium" : ""}`}>{tok(sum(t))}</td>
      <td className="py-2 pr-3">
        <span className="flex items-center gap-2">
          <span className="h-1.5 w-24 overflow-hidden rounded-sm bg-sunk">
            <span className={`block h-full ${strong ? "bg-ink" : "bg-accent"}`} style={{ width: `${share * 100}%` }} />
          </span>
          <span className="text-[12px] text-ink-faint tabular-nums">{(share * 100).toFixed(1)}%</span>
        </span>
      </td>
      <td className={`py-2 pr-2 text-right tabular-nums ${strong ? "font-medium" : ""}`}>{usd(t.cost)}</td>
    </tr>
  );
}

/** Model tokens the agents have used: a headline total, an hourly chart, the split by token type, and a table by agent. */
export function TokenUsage({ usage }: { usage: Usage }) {
  const t = usage.totals;
  const total = sum(t);
  const untracked = usage.breakdown.filter((r) => sum(r) === 0).reduce((a, r) => a + r.calls, 0);
  return (
    <div className="space-y-6 p-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="text-[34px] leading-none font-light tracking-tight text-ink tabular-nums">{tok(total)}</div>
          <div className="mt-1 text-[13px] text-ink-faint">
            tokens across {t.calls.toLocaleString("en-US")} model calls · {usd(t.cost)}
          </div>
        </div>
        <dl className="grid grid-cols-2 gap-x-8 gap-y-2 text-[12px] sm:grid-cols-4">
          {PARTS.map((p) => (
            <div key={p.key}>
              <dt className="text-ink-faint">{p.label}</dt>
              <dd className="text-[15px] text-ink tabular-nums">{tok(t[p.key])}</dd>
            </div>
          ))}
        </dl>
      </div>

      <div>
        <h3 className="mb-2 text-[13px] font-medium text-ink">Tokens per hour, last 3 days</h3>
        <HourlyChart points={usage.hourly} />
      </div>

      <div>
        <h3 className="mb-2 text-[13px] font-medium text-ink">Tokens by type</h3>
        <div className="flex h-2.5 gap-[2px] overflow-hidden rounded-sm">
          {PARTS.map((p) =>
            t[p.key] > 0 ? <div key={p.key} title={`${p.label}: ${t[p.key].toLocaleString("en-US")}`} style={{ flexGrow: t[p.key], background: p.color }} /> : null,
          )}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-[12px] text-ink-soft">
          {PARTS.map((p) => (
            <span key={p.key} className="flex items-center gap-1.5">
              <span className="size-2 rounded-[2px]" style={{ background: p.color }} />
              {p.label} <span className="text-ink tabular-nums">{tok(t[p.key])}</span>
              <span className="text-ink-faint tabular-nums">{total ? `${((100 * t[p.key]) / total).toFixed(1)}%` : ""}</span>
            </span>
          ))}
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-[13px] font-medium text-ink">By model</h3>
        <table className="w-full text-[14px]">
          <thead className="border-b border-line">
            <tr className="text-[12px] text-ink-faint">
              <th className="py-2 pr-3 text-left font-semibold">Model / agent</th>
              <th className="py-2 pr-3 text-right font-semibold">Calls</th>
              <th className="py-2 pr-3 text-right font-semibold">Tokens</th>
              <th className="py-2 pr-3 text-left font-semibold">Share</th>
              <th className="py-2 text-right font-semibold">Cost</th>
            </tr>
          </thead>
          {byModel(usage.breakdown).filter((g) => sum(g) > 0).map((g) => (
            <tbody key={g.model} className="border-b border-line">
              <Row name={<span className="font-mono text-[13px] font-medium text-ink">{g.model}</span>} t={g} total={total} strong />
              {g.agents.map((r) => (
                <Row key={r.step} name={<span className="pl-4 text-ink-soft">{r.step}</span>} t={r} total={total} />
              ))}
            </tbody>
          ))}
        </table>
        {untracked > 0 && (
          <p className="mt-2 text-[12px] text-ink-faint">
            {untracked.toLocaleString("en-US")} older calls logged no token counts and are left out of the table.
          </p>
        )}
      </div>
    </div>
  );
}
