"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/** Re-runs the page's server queries every `ms` while the tab is visible, and says how fresh the numbers are. */
export function AutoRefresh({ ms = 3000, at }: { ms?: number; at: number }) {
  const router = useRouter();
  const [now, setNow] = useState(at);
  useEffect(() => {
    const tick = setInterval(() => {
      setNow(Date.now());
      if (document.visibilityState === "visible") router.refresh();
    }, ms);
    return () => clearInterval(tick);
  }, [ms, router]);
  const age = Math.max(0, Math.round((now - at) / 1000));
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-[12px] text-ink-soft" suppressHydrationWarning>
      <span className="relative flex size-2">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-bull opacity-60" />
        <span className="relative inline-flex size-2 rounded-full bg-bull" />
      </span>
      Live · {age < 2 ? "just updated" : `updated ${age}s ago`}
    </span>
  );
}
