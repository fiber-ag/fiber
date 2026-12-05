"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const icon = (d: string) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className="size-[26px] shrink-0" aria-hidden>
    <path d={d} />
  </svg>
);

const LINKS = [
  { href: "/", label: "Home", icon: icon("M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z") },
  { href: "/companies", label: "Explore", icon: icon("M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm9 16-4-4") },
  { href: "/people", label: "Voices", icon: icon("M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 9a7 7 0 0 1 14 0") },
  { href: "/monitor", label: "Monitor", icon: icon("M4 5h16v11H4zM8 20h8M12 16v4") },
  { href: "/status", label: "Status", icon: icon("M3 12h4l3-8 4 16 3-8h4") },
];

/** X-style navigation: a vertical icon rail on wide screens, a row of icons on narrow ones. */
export function Nav() {
  const path = usePathname();
  return (
    <nav className="flex gap-1 lg:flex-col">
      {LINKS.map(({ href, label, icon }) => {
        const active = href === "/" ? path === "/" : path.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            title={label}
            className={`flex w-fit items-center gap-4 rounded-full p-2.5 text-[19px] transition-colors hover:bg-sunk xl:pr-6 ${
              active ? "font-bold text-ink" : "text-ink"
            }`}
          >
            {icon}
            <span className="hidden xl:inline">{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
