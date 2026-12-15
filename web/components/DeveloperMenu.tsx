"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { isUnder } from "@/lib/nav";

export const developerLinks = [
  { href: "/monitor", label: "Monitor", icon: "M4 5h16v11H4zM8 20h8M12 16v4" },
  { href: "/streams", label: "Streams", icon: "M12 12h.01M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8" },
  { href: "/videos", label: "Videos", icon: "M4 6h16v12H4zM10 9.5v5l4.5-2.5z" },
  { href: "/x", label: "X", icon: "M4 4l16 16M20 4L4 20" },
  { href: "/pipeline", label: "Pipeline", icon: "M6 5a2 2 0 1 0 0 .01M18 12a2 2 0 1 0 0 .01M6 19a2 2 0 1 0 0 .01M8 5h4a4 4 0 0 1 4 4v1M8 19h4a4 4 0 0 0 4-4v-1" },
  { href: "/agents", label: "Agents", icon: "M12 3v3M8 9h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM10 13h.01M14 13h.01M3 13v2M21 13v2" },
  { href: "/status", label: "Status", icon: "M3 12h4l3-8 4 16 3-8h4" },
  { href: "/logs", label: "Logs", icon: "M5 4h14v16H5zM8 9l2 2-2 2M12 15h4" },
  { href: "/memory/graph", label: "Memory graph", icon: "M6 6a2 2 0 1 0 0 .01M18 6a2 2 0 1 0 0 .01M12 18a2 2 0 1 0 0 .01M7.5 7.5l3.5 9M16.5 7.5l-3.5 9M8 6h8" },
  { href: "/memory", label: "Lookback", icon: "M4 12a8 8 0 1 0 2.4-5.7M4 5v4h4M12 8v4l3 2" },
  { href: "/profiles", label: "Profiles", icon: "M4 5h16v14H4zM9 10a2 2 0 1 0 0 .01M7 16c.5-2 3.5-2 4 0M14 10h4M14 14h3" },
  { href: "/database", label: "Database", icon: "M4 6c0-2 16-2 16 0v12c0 2-16 2-16 0zM4 6c0 2 16 2 16 0M4 12c0 2 16 2 16 0" },
];

export function DeveloperMenu({ path, canLogout = false }: { path: string; canLogout?: boolean }) {
  const router = useRouter();
  const active = developerLinks.find(link => isUnder(path, link.href));
  return (
    <details
      className="group relative shrink-0"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }}
    >
      <summary data-active={!!active} className="data-[active=true]:text-accent flex h-9 cursor-pointer list-none items-center gap-1.5 rounded-lg border border-[var(--nav-edge)] px-3 text-sm font-medium hover:bg-[var(--nav-well)] group-open:bg-[var(--nav-well)] [&::-webkit-details-marker]:hidden">
        <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="size-4 sm:hidden">
          <path d="m8 7-5 5 5 5M16 7l5 5-5 5" />
        </svg>
        <span className="max-sm:sr-only">Developer</span>
        <svg aria-hidden viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-3 group-open:rotate-180 max-sm:hidden">
          <path d="m3 6 5 5 5-5" />
        </svg>
      </summary>
      <nav
        aria-label="Developer tools"
        className="absolute right-0 mt-2 max-h-[calc(100dvh-132px)] w-52 overflow-y-auto rounded-xl border border-[var(--nav-edge)] bg-white p-1.5 shadow-[0_8px_30px_#1719231a]"
      >
        {developerLinks.map(({ href, label, icon }) => (
          <Link
            key={href}
            href={href}
            prefetch={false}
            aria-current={active?.href === href ? "page" : undefined}
            onClick={event => event.currentTarget.closest("details")?.removeAttribute("open")}
            className="aria-[current=page]:bg-accent-chip aria-[current=page]:text-accent flex items-center gap-3 rounded-md px-3 py-2.5 text-sm hover:bg-[var(--nav-well)] focus-visible:bg-[var(--nav-well)]"
          >
            <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" className="size-4 text-[var(--nav-muted)]">
              <path d={icon} />
            </svg>
            {label}
          </Link>
        ))}
        {canLogout && (
          <>
            <div className="my-1.5 border-t border-[var(--nav-edge)]" />
            <button
              type="button"
              onClick={async (event) => {
                event.currentTarget.closest("details")?.removeAttribute("open");
                await fetch("/api/admin/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
                router.refresh();
              }}
              className="flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm text-[var(--nav-muted)] hover:bg-[var(--nav-well)] hover:text-[var(--nav-ink)]"
            >
              <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" className="size-4">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
              </svg>
              Log out
            </button>
          </>
        )}
      </nav>
    </details>
  );
}
