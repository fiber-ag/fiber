"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { SECTIONS, currentSection, headerShellTheme, type VoicesTheme } from "@/lib/nav";
import { DeveloperMenu } from "./DeveloperMenu";
import { SearchField } from "./TopBar";

const THEMES: Record<VoicesTheme, string> = {
  white: "bg-white [--nav-ink:#171923] [--nav-muted:#737681] [--nav-edge:#e6e6eb] [--nav-well:#f5f6f8] [--nav-accent:#4054db]",
  warm: "bg-[#fbfaf7] [--nav-ink:#171923] [--nav-muted:#737681] [--nav-edge:#dfddd8] [--nav-well:#eeece7] [--nav-accent:#674db0]",
};

export function VoicesNav({ theme }: { theme: VoicesTheme }) {
  const path = usePathname();
  const section = currentSection(path)?.id;

  return (
    <header
      className={`sticky top-0 z-40 border-b border-[var(--nav-edge)] px-4 text-[var(--nav-ink)] sm:px-[4%] ${THEMES[theme]}`}
    >
      <div className="flex min-h-[76px] flex-wrap items-center gap-x-2 gap-y-2 py-3 md:flex-nowrap md:gap-x-5 lg:gap-x-8">
        <Link
          href="/"
          aria-label="Fiber home"
          className="mr-auto flex shrink-0 items-center gap-1 sm:gap-2 text-xl sm:text-[26px] font-semibold tracking-[-0.04em] md:mr-5"
        >
          <Image src="/fiber-logo.png" alt="" width={32} height={32} priority />
          Fiber
        </Link>
        <nav
          aria-label="Sections"
          className="flex items-center gap-3 text-sm font-medium sm:gap-6 lg:gap-7"
        >
          {SECTIONS.map((s) => (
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
        <div className="flex w-full min-w-0 items-center gap-2 md:ml-auto md:w-[348px] lg:w-[410px] lg:gap-4">
          <SearchField themed className="flex-1 max-sm:[&_kbd]:hidden max-sm:[&_input]:pr-2" />
          <DeveloperMenu />
        </div>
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
