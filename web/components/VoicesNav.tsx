"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { SECTIONS, type SectionId, currentSection, isUnder } from "@/lib/nav";
import { DeveloperMenu, developerLinks } from "./DeveloperMenu";
import { SearchField } from "./SearchField";

/** Line icons for the phone tab bar, on a 24px grid. */
const ICON: Record<SectionId, string> = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z",
  stories: "M5 3h14v18H5zM9 7h6M9 12h6M9 16h4",
  people: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.8c1.9.7 3.1 2.4 3.5 5.2",
  topics: "M9 4 7 20M17 4l-2 16M4 9h17M3 15h17",
};

/**
 * On phones the sections move to a floating pill at the thumb, clear of the home indicator; the header keeps the logo,
 * search and the developer menu on one row.
 */
function TabBar({ section }: { section: string | undefined }) {
  return (
    <nav
      aria-label="Sections"
      className="fixed inset-x-0 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40 mx-auto flex w-fit gap-1 rounded-full border border-[#e6e6eb] bg-white/90 p-1.5 shadow-[0_8px_30px_#17192326] backdrop-blur-md md:hidden"
    >
      {SECTIONS.map((s) => {
        const on = section === s.id;
        return (
          <Link
            key={s.id}
            href={s.href}
            aria-current={on ? "page" : undefined}
            className={`flex h-12 min-w-[68px] flex-col items-center justify-center gap-0.5 rounded-full px-3 text-[11px] font-medium transition-colors ${on ? "bg-[#eef1ff] text-[#4054db]" : "text-[#686c79] active:bg-[#f5f6f8]"}`}
          >
            <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={on ? 2 : 1.7} strokeLinecap="round" strokeLinejoin="round" className="size-[22px]">
              <path d={ICON[s.id]} />
            </svg>
            {s.label}
          </Link>
        );
      })}
    </nav>
  );
}

function VoicesNav({ path, showDeveloper, canLogout }: { path: string; showDeveloper: boolean; canLogout: boolean }) {
  const section = currentSection(path)?.id;

  return (
    <header
      className="sticky top-0 z-40 border-b border-[var(--nav-edge)] bg-white text-[var(--nav-ink)] [--nav-ink:#171923] [--nav-muted:#686c79] [--nav-edge:#e6e6eb] [--nav-well:#f5f6f8] [--nav-accent:#4054db]"
    >
      <div className="mx-auto flex min-h-[60px] max-w-[1490px] items-center px-4 sm:px-[4%] gap-x-3 py-2.5 md:min-h-[76px] md:gap-x-5 md:py-3 lg:gap-x-8">
        <Link
          href="/"
          aria-label="Fiber home"
          className="flex shrink-0 items-center gap-1 sm:gap-2 text-xl sm:text-[26px] font-semibold tracking-[-0.04em] md:mr-5"
        >
          <Image src="/fiber-logo.png" alt="" width={32} height={32} priority />
          Fiber
        </Link>
        <nav
          aria-label="Sections"
          className="hidden items-center gap-6 text-sm font-medium md:flex lg:gap-7"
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
        <div className="ml-auto flex min-w-0 flex-1 items-center gap-2 md:max-w-[348px] lg:w-[410px] lg:max-w-none lg:flex-none lg:gap-4">
          <SearchField />
          {showDeveloper && <DeveloperMenu path={path} canLogout={canLogout} />}
        </div>
      </div>
    </header>
  );
}

export function NavigationShell({
  children,
  showDeveloper = false,
  canLogout = false,
}: {
  children: ReactNode;
  showDeveloper?: boolean;
  canLogout?: boolean;
}) {
  const path = usePathname();
  const developer = developerLinks.some(link => isUnder(path, link.href));
  return (
    <>
      <VoicesNav path={path} showDeveloper={showDeveloper} canLogout={canLogout} />
      {/* Room under the last row for the floating tab bar. */}
      <main className={`max-md:pb-24 ${developer ? "developer-page" : "min-w-0 w-full"}`}>{children}</main>
      <TabBar section={currentSection(path)?.id} />
    </>
  );
}
