"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { LogLine } from "@/lib/logs";

const hue = (task: string) => [...task].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const BAD = /error|exited \([1-9]|failed|ECONN|timed? ?out/i;
const time = (at: string) => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? at : d.toLocaleTimeString("en-GB", { hour12: false });
};

/** The `pnpm start` terminal in the browser: every task's lines interleaved by time, polled every 2 s while visible. */
export function LiveLogs() {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [at, setAt] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    if (paused) return;
    let live = true;
    const load = async () => {
      if (document.visibilityState !== "visible") return;
      const res = await fetch("/api/logs/live", { cache: "no-store" }).catch(() => null);
      if (!live) return;
      if (!res?.ok) return setError(res ? (((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${res.status}`) : "server unreachable");
      setLines(((await res.json()) as { lines: LogLine[] }).lines);
      setError(null);
      setAt(Date.now());
    };
    load();
    const tick = setInterval(load, 2000);
    return () => {
      live = false;
      clearInterval(tick);
    };
  }, [paused]);

  const tasks = useMemo(() => [...new Set(lines.map((l) => l.task))].sort(), [lines]);
  const q = query.trim().toLowerCase();
  const shown = lines.filter((l) => !hidden.has(l.task) && (!q || l.text.toLowerCase().includes(q)));

  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown.length, lines]);

  const toggle = (t: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (!next.delete(t)) next.add(t);
      return next;
    });

  return (
    <div className="flex h-[calc(100dvh-9rem)] min-h-[420px] flex-col gap-3" data-live-logs>
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        {tasks.map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={!hidden.has(t)}
            onClick={() => toggle(t)}
            className={`rounded-full border border-line px-2.5 py-0.5 font-mono text-[12px] transition-opacity ${hidden.has(t) ? "opacity-40" : ""}`}
            style={{ color: `hsl(${hue(t)} 60% 50%)` }}
          >
            {t}
          </button>
        ))}
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter lines"
          aria-label="Filter lines"
          className="ml-auto w-48 rounded-md border border-line bg-bg px-2 py-1"
        />
        <button type="button" onClick={() => setPaused((p) => !p)} className="rounded-md border border-line px-2.5 py-1 font-semibold">
          {paused ? "Resume" : "Pause"}
        </button>
      </div>
      <div
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="min-h-0 flex-1 overflow-auto rounded-xl border border-line bg-sunk px-3 py-2 font-mono text-[12px] leading-[1.55]"
      >
        {shown.length === 0 && <p className="text-ink-faint">{error ?? (at ? "No lines yet. Is pnpm start running?" : "Loading…")}</p>}
        {shown.map((l, i) => (
          <div key={i} className={`flex gap-2 whitespace-pre-wrap break-all ${BAD.test(l.text) ? "text-bear" : "text-ink-soft"}`}>
            <span className="shrink-0 text-ink-faint tabular-nums" title={l.at}>
              {time(l.at)}
            </span>
            <span className="w-[72px] shrink-0 truncate" style={{ color: `hsl(${hue(l.task)} 60% 50%)` }}>
              {l.task}
            </span>
            <span className="min-w-0">{l.text}</span>
          </div>
        ))}
      </div>
      <p className="text-[12px] text-ink-faint">
        {paused ? "Paused." : error ? `Not updating: ${error}.` : "Live, every 2 s."} Last {lines.length} lines across {tasks.length} tasks, from logs/*.log.
      </p>
    </div>
  );
}
