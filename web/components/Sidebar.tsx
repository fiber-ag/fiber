"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { developerLinks } from "./DeveloperMenu";
import { Avatar } from "./Avatar";
import { SECTIONS, currentSection, isUnder, type SectionId } from "@/lib/nav";
import type { PersonRef } from "@/lib/people";
import { useFollowed, usePrefs, type Ref } from "./Prefs";

const icon = (d: string, size = "size-[15px]") => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.6}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={`${size} shrink-0`}
    aria-hidden
  >
    <path d={d} />
  </svg>
);

type Item = { href: string; label: string; icon: string };
const SECTION_ICON: Record<SectionId, string> = {
  voices: "M3 5h18M3 12h13M3 19h16",
  company: "M4 21V4h11v17M15 10h5v11M2 21h20M8 8h3M8 12h3M8 16h3",
  people: "M3 21v-2a6 6 0 0 1 12 0v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17 4q6 4 0 8M18 15q4 1 3 6",
};
const MAIN: Item[] = SECTIONS.map((s) => ({ href: s.href, label: s.label, icon: SECTION_ICON[s.id] }));
const fade = (hidden: boolean) =>
  `whitespace-nowrap transition-opacity duration-200 motion-reduce:transition-none ${hidden ? "pointer-events-none opacity-0" : "opacity-100"}`;

/** A main section: compact 14px rows, the current one on a faint grey chip. */
function MainRow({ item, active, mini }: { item: Item; active: boolean; mini: boolean }) {
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      title={mini ? item.label : undefined}
      className={`flex items-center gap-2.5 overflow-hidden rounded-md px-3 py-[7px] text-[14px] transition-colors max-lg:py-2.5 ${
        active ? "bg-surface font-medium text-ink" : "text-ink-soft hover:bg-surface hover:text-ink"
      }`}
    >
      {icon(item.icon)}
      <span className={fade(mini)}>{item.label}</span>
    </Link>
  );
}

// Icons sit at the same x in both states (12px body + 12px row padding), so collapsing only clips and fades the labels.
function Row({
  item,
  active,
  mini,
}: {
  item: Item;
  active: boolean;
  mini: boolean;
}) {
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      title={mini ? item.label : undefined}
      className={`flex items-center gap-2.5 overflow-hidden rounded-md px-3 py-[6px] text-[14px] transition-colors ${
        active
          ? "bg-surface font-medium text-ink"
          : "text-ink-soft hover:bg-surface hover:text-ink"
      }`}
    >
      {icon(item.icon)}
      <span className={fade(mini)}>{item.label}</span>
    </Link>
  );
}

/** The left column: the brand, the main sections, then developer tools folded away at the foot. */
export function Sidebar({ following: knownPeople, stories: knownStories }: { following: PersonRef[]; stories: Ref[] }) {
  const path = usePathname();
  const section = currentSection(path)?.href;
  const following = useFollowed("people", knownPeople);
  // A followed story that merged opens its survivor, which another followed id may open too: each story once.
  const stories = [...new Map(useFollowed("stories", knownStories).map((r) => [r.href ?? `/stories/${r.id}`, r.name])).entries()];
  const [prefs] = usePrefs();
  const follows = stories.length > 0 || prefs.topics.length > 0;
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [path]);
  const [mini, setMini] = useState(false);
  // No width animation until the saved state is applied, so a collapsed sidebar does not slide shut on every load.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    try {
      setMini(localStorage.getItem("sidebar:mini") === "1");
    } catch {}
    requestAnimationFrame(() => setReady(true));
  }, []);
  const toggle = () =>
    setMini((m) => {
      try {
        localStorage.setItem("sidebar:mini", m ? "0" : "1");
      } catch {}
      return !m;
    });
  const [devOpen, setDevOpen] = useState(() => developerLinks.some((i) => isUnder(path, i.href)));

  const body = (m: boolean) => (
    <div className="flex min-h-full flex-col gap-5 px-3 pt-3 pb-4">
      <Link
        href="/"
        className="flex h-8 items-center gap-2.5 px-1.5"
        aria-label="Fiber home"
      >
        <Image
          src="/fiber-logo.png"
          alt=""
          width={28}
          height={28}
          priority
          className="shrink-0"
        />
        <span
          className={`text-[24px] leading-none font-light tracking-tight text-ink ${fade(m)}`}
        >
          Fiber
        </span>
      </Link>

      <nav className="space-y-px" aria-label="Sections">
        {MAIN.map((item) => (
          <MainRow key={item.href} item={item} active={item.href === section} mini={m} />
        ))}
      </nav>

      <nav className="border-t border-line pt-4" aria-label="People you follow">
        <p className={`mb-1.5 px-3 text-[11.5px] font-medium tracking-wide text-ink-faint uppercase ${fade(m)}`}>People you follow</p>
        <div className="space-y-px">
          {following.map((p) => {
            const href = `/people/${encodeURIComponent(p.id)}`;
            const on = path === href || decodeURIComponent(path) === `/people/${p.id}`;
            return (
              <Link
                key={p.id}
                href={href}
                aria-current={on ? "page" : undefined}
                title={m ? p.name : undefined}
                className={`flex items-center gap-2 overflow-hidden rounded-md px-[10px] py-[5px] text-[14px] transition-colors max-lg:py-2 ${
                  on ? "bg-surface font-medium text-ink" : "text-ink-soft hover:bg-surface hover:text-ink"
                }`}
              >
                <Avatar name={p.name} image={p.image ?? null} className="size-[19px] text-[8px]" />
                <span className={`truncate ${fade(m)}`}>{p.name}</span>
              </Link>
            );
          })}
          <Link
            href="/people"
            title={m ? "Add person" : undefined}
            className="flex items-center gap-2.5 overflow-hidden rounded-md px-3 py-[6px] text-[14px] text-ink-faint hover:bg-surface hover:text-ink"
          >
            {icon("M12 5v14M5 12h14")}
            <span className={fade(m)}>{following.length ? "Add person" : "Follow people"}</span>
          </Link>
        </div>
      </nav>

      <nav className="border-t border-line pt-4" aria-label="Stories you follow">
        <p className={`mb-1.5 px-3 text-[11.5px] font-medium tracking-wide text-ink-faint uppercase ${fade(m)}`}>Stories you follow</p>
        <div className="space-y-px">
          {stories.map(([href, title]) => {
            const on = path === href;
            return (
              <Link
                key={href}
                href={href}
                aria-current={on ? "page" : undefined}
                title={m ? title : undefined}
                className={`flex items-center gap-2.5 overflow-hidden rounded-md px-3 py-[6px] text-[14px] transition-colors max-lg:py-2 ${
                  on ? "bg-surface font-medium text-ink" : "text-ink-soft hover:bg-surface hover:text-ink"
                }`}
              >
                <span aria-hidden className="grid w-[15px] shrink-0 place-items-center"><span className="size-[5px] rounded-full bg-ink-faint" /></span>
                <span className={`line-clamp-2 break-words ${fade(m)}`}>{title}</span>
              </Link>
            );
          })}
          <Link
            href={follows ? "/topics?list=following" : "/topics"}
            title={m ? (follows ? "All followed stories" : "Find stories") : undefined}
            className="flex items-center gap-2.5 overflow-hidden rounded-md px-3 py-[6px] text-[14px] text-ink-faint hover:bg-surface hover:text-ink"
          >
            {icon(follows ? "M5 12h14M13 6l6 6-6 6" : "M12 5v14M5 12h14")}
            <span className={fade(m)}>{follows ? "All followed stories" : "Find stories"}</span>
          </Link>
        </div>
      </nav>

      <div className="mt-auto border-t border-line pt-4">
        <button
          type="button"
          onClick={() => setDevOpen((o) => !o)}
          aria-expanded={m || devOpen}
          disabled={m}
          className={`flex w-full items-center justify-between rounded-md px-3 py-[5px] text-[11.5px] font-medium tracking-wide text-ink-faint uppercase hover:text-ink ${fade(m)}`}
        >
          Developer
          <svg
            viewBox="0 0 16 16"
            className={`size-[12px] shrink-0 transition-transform ${devOpen ? "rotate-180" : ""}`}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.4}
            aria-hidden
          >
            <path d="M4 6l4 4 4-4" />
          </svg>
        </button>
        <div
          className={`grid transition-[grid-template-rows] duration-300 ease-out motion-reduce:transition-none ${m || devOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}
        >
          <nav
            className="space-y-0.5 overflow-hidden"
            inert={!(m || devOpen)}
            aria-label="Developer tools"
          >
            {developerLinks.map((item) => (
              <Row
                key={item.href}
                item={item}
                active={isUnder(path, item.href)}
                mini={m}
              />
            ))}
          </nav>
        </div>
        <button
          type="button"
          onClick={toggle}
          aria-label={m ? "Expand sidebar" : "Collapse sidebar"}
          title={m ? "Expand sidebar" : undefined}
          className="mt-2 hidden w-full items-center gap-2.5 rounded-md px-3 py-[6px] text-[14px] text-ink-faint hover:bg-surface hover:text-ink lg:flex"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`size-[15px] shrink-0 transition-transform duration-300 ${m ? "rotate-180" : ""}`}
            aria-hidden
          >
            <path d="M4 4h16v16H4zM9 4v16M16 10l-2 2 2 2" />
          </svg>
          <span className={fade(m)}>Collapse</span>
        </button>
      </div>
    </div>
  );

  return (
    <>
      <div className="sticky top-0 z-40 flex h-12 items-center justify-between border-b border-line bg-bg/95 px-4 backdrop-blur lg:hidden">
        <Link
          href="/"
          className="flex items-center gap-2 text-[15px] font-medium"
        >
          <Image src="/fiber-logo.png" alt="" width={20} height={20} />
          Fiber
        </Link>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="rounded-md border border-line px-2.5 py-1 text-[13px] text-ink-soft"
        >
          {open ? "Close" : "Menu"}
        </button>
      </div>
      {open && (
        <div
          className="fixed inset-x-0 top-12 bottom-0 z-40 overflow-y-auto bg-bg lg:hidden"
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("a")) setOpen(false);
          }}
        >
          {body(false)}
        </div>
      )}
      <aside
        className={`sticky top-0 hidden h-dvh shrink-0 overflow-x-hidden overflow-y-auto border-r border-line bg-bg lg:block ${ready ? "transition-[width] duration-300 ease-out motion-reduce:transition-none" : ""} ${mini ? "w-[64px]" : "w-[212px]"}`}
      >
        {body(mini)}
      </aside>
    </>
  );
}
