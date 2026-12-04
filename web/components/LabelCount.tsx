"use client";

import { useEffect, useState } from "react";
import { LABELS_EVENT } from "./SignalCard";

const GOAL = 50;

/** Labels written so far, updated by each card's label click. */
export function LabelCount({ initial }: { initial: number }) {
  const [n, setN] = useState(initial);
  useEffect(() => {
    const on = (e: Event) => setN((e as CustomEvent<number>).detail);
    window.addEventListener(LABELS_EVENT, on);
    return () => window.removeEventListener(LABELS_EVENT, on);
  }, []);
  return (
    <span className="shrink-0 text-[13px] tabular-nums text-ink-faint" title={`Labels toward the first ${GOAL}`} data-label-count={n}>
      <span className={n >= GOAL ? "text-bull" : "text-ink-soft"}>{n}</span> labelled
    </span>
  );
}
