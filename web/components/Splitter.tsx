"use client";

import { useEffect, useRef, useState } from "react";

type Bounds = { key: string; initial: number; min: number; max: number };

/** A pane size in px the viewer drags, kept in this browser only. */
export function usePaneSize({ key, initial, min, max }: Bounds) {
  const clamp = (n: number) => Math.round(Math.min(max, Math.max(min, n)));
  const [size, setSize] = useState(initial);
  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(key));
      if (saved) setSize(clamp(saved));
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const set = (n: number) => {
    const next = clamp(n);
    setSize(next);
    try {
      localStorage.setItem(key, String(next));
    } catch {}
  };
  return { size, set, reset: () => set(initial), min, max };
}

type Props = {
  /** "x" resizes a pane to the right of the handle (width), "y" a pane below it (height). */
  axis: "x" | "y";
  pane: ReturnType<typeof usePaneSize>;
  label: string;
};

/**
 * A drag handle on the leading edge of a pane. The pane's far edge stays put while dragging,
 * so its size is that edge minus the pointer. Arrow keys nudge it by 24px; double-click resets.
 */
export function Splitter({ axis, pane, label }: Props) {
  const far = useRef(0);
  const [dragging, setDragging] = useState(false);
  const x = axis === "x";
  const at = (e: { clientX: number; clientY: number }) => (x ? e.clientX : e.clientY);

  return (
    <div
      role="separator"
      aria-orientation={x ? "vertical" : "horizontal"}
      aria-label={label}
      aria-valuemin={pane.min}
      aria-valuemax={pane.max}
      aria-valuenow={pane.size}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        far.current = at(e) + pane.size;
        setDragging(true);
      }}
      onPointerMove={(e) => dragging && pane.set(far.current - at(e))}
      onPointerUp={() => setDragging(false)}
      onDoubleClick={pane.reset}
      onKeyDown={(e) => {
        const grow = x ? "ArrowLeft" : "ArrowUp";
        const shrink = x ? "ArrowRight" : "ArrowDown";
        if (e.key === grow) pane.set(pane.size + 24);
        if (e.key === shrink) pane.set(pane.size - 24);
      }}
      className={`group relative z-30 shrink-0 touch-none focus-visible:outline-none ${x ? "w-px cursor-col-resize" : "h-px cursor-row-resize"} bg-line`}
    >
      {/* A 12px grab area around the 1px line, lit on hover, drag and keyboard focus. */}
      <span
        className={`absolute ${x ? "inset-y-0 -left-1.5 w-3" : "inset-x-0 -top-1.5 h-3"} transition-colors ${
          dragging ? "bg-accent/50" : "group-hover:bg-accent/30 group-focus-visible:bg-accent/30"
        }`}
      />
      {/* A grip in the middle so the handle is findable without hunting for the line. */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-line bg-surface transition-colors ${
          x ? "h-9 w-1.5" : "h-1.5 w-9"
        } ${dragging ? "border-accent bg-accent" : "group-hover:border-accent group-hover:bg-accent"}`}
      />
    </div>
  );
}
