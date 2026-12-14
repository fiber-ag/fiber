"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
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

const I = {
  live: "M12 12h.01M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8",
  following: "M3 5h18M3 12h13M3 19h16",
  people: "M3 21v-2a6 6 0 0 1 12 0v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17 4q6 4 0 8M18 15q4 1 3 6",
  topics: "M10 3 6 21M18 3l-4 18M3 9h18M2 15h18",
  talks: "M3 7h13v12H3zM16 11l6-4v12l-6-4",
  saved: "M5 3h14v18l-7-5-7 5z",
  predictions: "M4 20V10M10 20V4M16 20v-7M22 20H2M14 7l3-3 3 3M17 4v6",
  videos: "M4 6h16v12H4zM10 9.5v5l4.5-2.5z",
  x: "M4 4l16 16M20 4L4 20",
  memory:
    "M6 6a2 2 0 1 0 0 .01M18 6a2 2 0 1 0 0 .01M12 18a2 2 0 1 0 0 .01M7.5 7.5l3.5 9M16.5 7.5l-3.5 9M8 6h8",
  monitor: "M4 5h16v11H4zM8 20h8M12 16v4",
  status: "M3 12h4l3-8 4 16 3-8h4",
  pipeline: "M6 5a2 2 0 1 0 0 .01M18 12a2 2 0 1 0 0 .01M6 19a2 2 0 1 0 0 .01M8 5h4a4 4 0 0 1 4 4v1M8 19h4a4 4 0 0 0 4-4v-1",
  profiles:
    "M4 5h16v14H4zM9 10a2 2 0 1 0 0 .01M7 16c.5-2 3.5-2 4 0M14 10h4M14 14h3",
  database:
    "M4 6c0-2 16-2 16 0v12c0 2-16 2-16 0zM4 6c0 2 16 2 16 0M4 12c0 2 16 2 16 0",
  logs: "M5 4h14v16H5zM8 9l2 2-2 2M12 15h4",
  agents:
    "M12 3v3M8 9h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM10 13h.01M14 13h.01M3 13v2M21 13v2",
};

type Item = { href: string; label: string; icon: string };
const SECTION_ICON: Record<SectionId, string> = {
  voices: I.people,
  compare: "M4 4v16M20 4v16M8 8h8M8 16h8M10 6 8 8l2 2M14 14l2 2-2 2",
  topics: I.topics,
  feed: I.following,
  people: I.people,
  talks: I.talks,
  predictions: I.predictions,
  saved: I.saved,
};
/** The reader's own sections: the people they follow, topics, talks, predictions and what they saved. */
const MAIN: Item[] = SECTIONS.map((s) => ({ href: s.href, label: s.label, icon: SECTION_ICON[s.id] }));
const DEV: Item[] = [
  { href: "/monitor", label: "Monitor", icon: I.monitor },
  { href: "/streams", label: "Streams", icon: I.live },
  { href: "/videos", label: "Videos", icon: I.videos },
  { href: "/x", label: "X", icon: I.x },
  { href: "/pipeline", label: "Pipeline", icon: I.pipeline },
  { href: "/agents", label: "Agents", icon: I.agents },
  { href: "/status", label: "Status", icon: I.status },
  { href: "/logs", label: "Logs", icon: I.logs },
  { href: "/memory", label: "Memory", icon: I.memory },
  { href: "/profiles", label: "Profiles", icon: I.profiles },
  { href: "/database", label: "Database", icon: I.database },
];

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
  const [devOpen, setDevOpen] = useState(() => DEV.some((i) => isUnder(path, i.href)));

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
            {DEV.map((item) => (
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
