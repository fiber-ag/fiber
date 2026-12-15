"use client";

import { useEffect, useState } from "react";
import { formatAgo } from "@/lib/format";

export function PostTime({ at }: { at: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const age = now - Date.parse(at);
    if (age >= 7 * 86400000) return;
    const unit = age < 3600000 ? 60000 : age < 86400000 ? 3600000 : 86400000;
    const timer = setTimeout(() => setNow(Date.now()), unit - Math.max(0, age) % unit);
    return () => clearTimeout(timer);
  }, [at, now]);
  return (
    <time dateTime={at} title={new Date(at).toUTCString()} suppressHydrationWarning>
      {formatAgo(at, now)}
    </time>
  );
}
