"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/", label: "Monitor" },
  { href: "/companies", label: "Companies" },
  { href: "/treasuries", label: "Treasuries" },
  { href: "/people", label: "People" },
  { href: "/status", label: "Status" },
];

export function Nav() {
  const path = usePathname();
  return (
    <nav className="flex min-w-0 gap-1 overflow-x-auto">
      {LINKS.map(({ href, label }) => {
        const active = href === "/" ? path === "/" : path.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            className={`shrink-0 rounded-md px-3 py-1.5 text-sm ${
              active ? "bg-sunk font-medium text-ink" : "text-ink-soft hover:text-ink"
            }`}
          >
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
