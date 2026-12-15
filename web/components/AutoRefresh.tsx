"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition, useEffectEvent } from "react";

/** Re-runs the page's server queries every `ms` while the tab is visible, and says how fresh the numbers are. */
export function AutoRefresh({ ms = 3000, at }: { ms?: number; at: number }) {
  const router = useRouter();
  const [now, setNow] = useState(at);
  const [pending, startTransition] = useTransition();
  const refresh = useEffectEvent(() => {
    setNow(Date.now());
    if (!pending && document.visibilityState === "visible") startTransition(() => router.refresh());
  });
  useEffect(() => {
    const tick = setInterval(refresh, ms);
    return () => clearInterval(tick);
  }, [ms]);
  const age = Math.max(0, Math.round((now - at) / 1000));
  const stale = age * 1000 >= ms * 3;
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-bg px-2.5 py-1 text-[12px] text-ink-soft" suppressHydrationWarning>
      <span className="relative flex size-2">
        {!stale && <span className="absolute inline-flex size-full motion-safe:animate-ping rounded-full bg-bull opacity-60" />}
        <span className={`relative inline-flex size-2 rounded-full ${stale ? "bg-warn" : "bg-bull"}`} />
      </span>
      {stale ? "Stats stale" : "Stats"} · {age < 2 ? "just updated" : `updated ${age}s ago`}
    </span>
  );
}
