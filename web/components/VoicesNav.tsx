"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRef, type ReactNode } from "react";
import { SECTIONS, currentSection, headerShellTheme, type VoicesTheme } from "@/lib/nav";
import { SearchField } from "./TopBar";

const THEMES: Record<VoicesTheme, string> = {
  white: "bg-white [--nav-ink:#171923] [--nav-muted:#737681] [--nav-edge:#e6e6eb] [--nav-well:#f5f6f8] [--nav-accent:#4054db]",
  dark: "bg-[#121619] [color-scheme:dark] [--nav-ink:#faf9f6] [--nav-muted:#a1a8ac] [--nav-edge:#31363a] [--nav-well:#252b30] [--nav-accent:#b6efcd]",
  warm: "bg-[#fbfaf7] [--nav-ink:#171923] [--nav-muted:#737681] [--nav-edge:#dfddd8] [--nav-well:#eeece7] [--nav-accent:#674db0]",
};

export function VoicesNav({ theme }: { theme: VoicesTheme }) {
  const path = usePathname();
  const section = currentSection(path)?.id;
  const overflow = useRef<HTMLDetailsElement>(null);

  return (
    <header
      className={`sticky top-0 z-40 border-b border-[var(--nav-edge)] px-4 text-[var(--nav-ink)] sm:px-[4%] ${THEMES[theme]}`}
    >
      <div className="flex min-h-[76px] flex-wrap items-center gap-x-5 gap-y-2 py-3 xl:flex-nowrap xl:gap-x-8">
        <Link
          href="/"
          aria-label="Fiber home"
          className="mr-auto flex shrink-0 items-center gap-2 text-[26px] font-semibold tracking-[-0.04em] xl:mr-5"
        >
          <Image src="/fiber-logo.png" alt="" width={32} height={32} priority />
          Fiber
        </Link>
        <nav
          aria-label="Sections"
          className="order-last flex w-full items-center gap-6 overflow-x-auto text-[14px] font-medium xl:order-none xl:w-auto xl:gap-7"
        >
          {SECTIONS.filter((s) => s.placement === "primary").map((s) => (
            <Link
              key={s.id}
              href={s.href}
              aria-current={section === s.id ? "page" : undefined}
              className={`shrink-0 py-2 transition-colors hover:text-[var(--nav-accent)] ${section === s.id ? "font-semibold text-[var(--nav-accent)]" : "text-[var(--nav-muted)]"}`}
            >
              {s.label}
            </Link>
          ))}
        </nav>
        <SearchField themed className="order-last w-full sm:order-none sm:ml-auto sm:w-[250px] xl:w-[280px]" />
        <details
          ref={overflow}
          className="relative shrink-0"
          onKeyDown={(event) => {
            if (event.key === "Escape" && overflow.current) {
              overflow.current.open = false;
              overflow.current.querySelector("summary")?.focus();
            }
          }}
        >
          <summary
            aria-label="More sections"
            className="flex size-9 cursor-pointer list-none items-center justify-center rounded-lg bg-[var(--nav-well)] text-[var(--nav-muted)] hover:text-[var(--nav-ink)] [&::-webkit-details-marker]:hidden"
          >
            <svg viewBox="0 0 24 24" className="size-5" fill="currentColor" aria-hidden>
              <circle cx="5" cy="12" r="1.6" />
              <circle cx="12" cy="12" r="1.6" />
              <circle cx="19" cy="12" r="1.6" />
            </svg>
          </summary>
          <nav
            aria-label="More sections"
            className={`absolute top-11 right-0 z-50 min-w-40 rounded-lg border border-[var(--nav-edge)] p-1.5 shadow-lg ${THEMES[theme]}`}
          >
            {SECTIONS.filter((s) => s.placement === "overflow").map((s) => (
              <Link
                key={s.id}
                href={s.href}
                onClick={() => {
                  if (overflow.current) overflow.current.open = false;
                }}
                className="block rounded-md px-3 py-2 text-[14px] text-[var(--nav-muted)] hover:bg-[var(--nav-well)] hover:text-[var(--nav-ink)]"
              >
                {s.label}
              </Link>
            ))}
          </nav>
        </details>
      </div>
    </header>
  );
}

export function NavigationShell({ sidebar, children }: { sidebar: ReactNode; children: ReactNode }) {
  const theme = headerShellTheme(usePathname());
  if (theme) {
    return (
      <div className="min-h-dvh w-full">
        <VoicesNav theme={theme} />
        <main className="min-w-0 w-full">{children}</main>
      </div>
    );
  }
  return (
    <div className="lg:flex">
      {sidebar}
      <main className="mx-auto min-w-0 max-w-[1180px] flex-1 px-4 py-6 sm:px-8 [&:has(>[data-bleed])]:py-0 lg:[&:has(>[data-bleed])]:pr-0 [&:has(>[data-full])]:max-w-none [&:has(>[data-fill])]:h-[calc(100dvh-3rem)] lg:[&:has(>[data-fill])]:h-dvh">
        {children}
      </main>
    </div>
  );
}
