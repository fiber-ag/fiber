"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

const icon = (d: string) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" className="size-[15px] shrink-0" aria-hidden>
    <path d={d} />
  </svg>
);

const I = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z",
  news: "M5 4h11v16H6a1 1 0 0 1-1-1zM16 8h3v11a1 1 0 0 1-2 0M8 8h5M8 12h5M8 16h3",
  macro: "M4 20h16M6 20V10M10 20V10M14 20V10M18 20V10M3 10l9-6 9 6z",
  live: "M12 12h.01M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8",
  treasury: "M4 7h16v12H4zM4 11h16M8 15h3",
  claims: "M4 6h16M4 12h16M4 18h10",
  voices: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 9a7 7 0 0 1 14 0",
  explore: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm9 16-4-4",
  memory: "M6 6a2 2 0 1 0 0 .01M18 6a2 2 0 1 0 0 .01M12 18a2 2 0 1 0 0 .01M7.5 7.5l3.5 9M16.5 7.5l-3.5 9M8 6h8",
  monitor: "M4 5h16v11H4zM8 20h8M12 16v4",
  status: "M3 12h4l3-8 4 16 3-8h4",
  profiles: "M4 5h16v14H4zM9 10a2 2 0 1 0 0 .01M7 16c.5-2 3.5-2 4 0M14 10h4M14 14h3",
};

type Item = { href: string; label: string; icon: string };
const TREE: { title: string; items: Item[] }[] = [
  {
    title: "Feed",
    items: [
      { href: "/?source=crypto", label: "News", icon: I.news },
      { href: "/?source=macro", label: "Macro & regulators", icon: I.macro },
      { href: "/?source=live", label: "Live broadcasts", icon: I.live },
      { href: "/?source=treasury", label: "Treasury", icon: I.treasury },
      { href: "/claims", label: "All claims", icon: I.claims },
    ],
  },
  {
    title: "Graph",
    items: [
      { href: "/people", label: "Voices", icon: I.voices },
      { href: "/companies", label: "Explore", icon: I.explore },
      { href: "/memory", label: "Memory", icon: I.memory },
    ],
  },
  {
    title: "Pipeline",
    items: [
      { href: "/monitor", label: "Monitor", icon: I.monitor },
      { href: "/status", label: "Status", icon: I.status },
      { href: "/profiles", label: "Profiles", icon: I.profiles },
    ],
  },
];

function useActive() {
  const path = usePathname();
  const source = useSearchParams().get("source");
  return (href: string) => {
    const url = new URL(href, "http://x");
    if (url.pathname === "/") return path === "/" && source === url.searchParams.get("source");
    return path.startsWith(url.pathname);
  };
}

function Row({ item, active }: { item: Item; active: boolean }) {
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      className={`flex items-center gap-2 rounded-md px-2 py-[5px] text-[14.5px] transition-colors ${
        active ? "bg-sunk text-ink" : "text-ink-soft hover:bg-sunk/60 hover:text-ink"
      }`}
    >
      {icon(item.icon)}
      {item.label}
    </Link>
  );
}

/** The left column: what Fiber is, then the site as a tree of sections, each group folding like a folder. */
export function Sidebar({ footer }: { footer: React.ReactNode }) {
  const active = useActive();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [path]);

  const body = (
    <div className="flex h-full flex-col gap-6 px-5 py-6">
      <div className="space-y-3">
        <Link href="/" className="flex items-center gap-2">
          <Image src="/fiber-logo.png" alt="" width={22} height={22} priority className="grayscale" />
          <span className="text-[15px] font-medium tracking-tight text-ink">Fiber</span>
        </Link>
        <p className="text-[14.5px] leading-snug text-ink-soft">
          <span className="text-ink">Fiber</span> listens to news, regulators and live broadcasts, and turns what people say about markets into
          claims you can check against what prices did next.
        </p>
      </div>

      <nav className="space-y-1" aria-label="Sections">
        <Row item={{ href: "/", label: "Home", icon: I.home }} active={active("/")} />
        {TREE.map((g) => (
          <details key={g.title} open className="group">
            <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-2 py-[5px] text-[14.5px] text-ink-faint select-none hover:text-ink [&::-webkit-details-marker]:hidden">
              <svg viewBox="0 0 16 16" className="size-[13px] shrink-0" fill="none" stroke="currentColor" strokeWidth={1.2} aria-hidden>
                <rect x="1.5" y="1.5" width="13" height="13" rx="1.5" />
                <path d="M5 8h6" />
                <path d="M8 5v6" className="group-open:hidden" />
              </svg>
              {g.title}
            </summary>
            <div className="ml-[13px] space-y-0.5 border-l border-line pl-2">
              {g.items.map((item) => (
                <Row key={item.href} item={item} active={active(item.href)} />
              ))}
            </div>
          </details>
        ))}
      </nav>

      <div className="mt-auto space-y-2 text-[12.5px] leading-relaxed text-ink-faint">{footer}</div>
    </div>
  );

  return (
    <>
      <div className="sticky top-0 z-40 flex h-12 items-center justify-between border-b border-line bg-bg/95 px-4 backdrop-blur lg:hidden">
        <Link href="/" className="flex items-center gap-2 text-[15px] font-medium">
          <Image src="/fiber-logo.png" alt="" width={20} height={20} className="grayscale" />
          Fiber
        </Link>
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="rounded-md border border-line px-2.5 py-1 text-[13px] text-ink-soft">
          {open ? "Close" : "Menu"}
        </button>
      </div>
      {open && <div className="fixed inset-x-0 top-12 bottom-0 z-40 overflow-y-auto bg-bg lg:hidden">{body}</div>}
      <aside className="sticky top-0 hidden h-dvh w-[260px] shrink-0 overflow-y-auto border-r border-line lg:block">{body}</aside>
    </>
  );
}
