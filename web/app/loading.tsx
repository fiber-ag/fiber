"use client";

import { usePathname } from "next/navigation";
import { headerShellTheme } from "@/lib/nav";
import { Page } from "@/components/Page";

export default function Loading() {
  const theme = headerShellTheme(usePathname());
  const content = (
    <div role="status" aria-label="Loading" className="mx-auto max-w-[1080px] animate-pulse">
      <div className="mb-5 h-8 w-56 rounded-md bg-line" />
      <div className="space-y-3">
        {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-20 rounded-xl border border-line bg-bg" />)}
      </div>
    </div>
  );
  if (!theme) return <Page>{content}</Page>;
  return <div className={`min-h-screen p-8 ${theme === "dark" ? "bg-[#121619] [--bg:#1b2624] [--line:#31363a]" : "bg-white"}`}>{content}</div>;
}
