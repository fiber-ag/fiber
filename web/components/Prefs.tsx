"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { EMPTY_PREFS, PREFS_COOKIE, parsePrefs, serializePrefs, togglePref, type PrefKey, type Prefs } from "@/lib/prefs";

/** The prefs the server read from the request, so the first render matches the page the server sent. */
const ServerPrefs = createContext<Prefs>(EMPTY_PREFS);

type Notice = { key: PrefKey; id: string; added: boolean; name?: string };
const Notify = createContext<(n: Notice | null) => void>(() => {});

function Confirmation({ notice, dismiss }: { notice: Notice; dismiss: () => void }) {
  const [, toggle] = usePrefs();
  const { key, added, id, name } = notice;
  const saved = key === "saved";
  const text = saved
    ? added ? "Saved in this browser" : "Removed from Saved"
    : key === "stories" ? "Following this story" : `Following ${name}`;
  const [href, action] = saved ? ["/saved", "View saved"]
    : key === "people" ? ["/?tab=following", "People I follow"]
    : key === "topics" ? ["/topics?list=tracked", "Topics I follow"]
    : ["/topics?list=following", "See my stories"];
  return (
    <div role="status" className="fixed inset-x-3 bottom-5 z-50 mx-auto flex w-fit max-w-[calc(100%-1.5rem)] items-center gap-4 rounded-lg bg-ink px-4 py-3 text-[14px] text-bg shadow-lg">
      <span className="line-clamp-2">{text}</span>
      {added ? (
        <Link href={href} onClick={dismiss} className="shrink-0 font-medium underline underline-offset-4">{action}</Link>
      ) : (
        <button type="button" className="font-medium underline underline-offset-4" onClick={() => {
          if (!read().saved.includes(id)) toggle("saved", id);
          else dismiss();
        }}>Undo</button>
      )}
      <button type="button" onClick={dismiss} aria-label="Dismiss notification" className="px-1 text-lg">×</button>
    </div>
  );
}

export function PrefsProvider({ initial, children }: { initial: Prefs; children: React.ReactNode }) {
  const [notice, setNotice] = useState<Notice | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 7000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  return (
    <ServerPrefs.Provider value={initial}>
      <Notify.Provider value={setNotice}>
        {children}
        {notice && <Confirmation notice={notice} dismiss={() => setNotice(null)} />}
      </Notify.Provider>
    </ServerPrefs.Provider>
  );
}

const listeners = new Set<() => void>();
/** Names of people and topics toggled in this tab, so the sidebar lists a new follow before the server refresh lands. */
const named = new Map<string, string>();
let cache = { raw: "\0", prefs: EMPTY_PREFS };

function read(): Prefs {
  const raw = document.cookie.split("; ").find((c) => c.startsWith(`${PREFS_COOKIE}=`))?.slice(PREFS_COOKIE.length + 1) ?? "";
  if (raw !== cache.raw) cache = { raw, prefs: parsePrefs(raw) };
  return cache.prefs;
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The reader's prefs and a toggle; a toggle refreshes the server parts of the page (feeds, sidebar) to match. */
export function usePrefs() {
  const initial = useContext(ServerPrefs);
  const prefs = useSyncExternalStore(subscribe, read, () => initial);
  const router = useRouter();
  const notify = useContext(Notify);
  const toggle = (key: PrefKey, id: string, name?: string, also: string[] = []) => {
    if (name) named.set(id, name);
    const current = read();
    const next = togglePref(current, key, id, also);
    if (next === current) {
      window.alert("Your list is full in this browser. Remove a saved item, person, story or topic before adding more.");
      return;
    }
    document.cookie = `${PREFS_COOKIE}=${serializePrefs(next)}; path=/; max-age=31536000; samesite=lax`;
    if (read()[key].includes(id) !== next[key].includes(id)) {
      window.alert("This browser could not save your change. Check that cookies are enabled.");
      return;
    }
    const added = next[key].includes(id);
    notify(added || key === "saved" ? { key, id, added, name } : null);
    listeners.forEach((l) => l());
    router.refresh();
  };
  return [prefs, toggle] as const;
}

export type Ref = { id: string; name: string; image?: string | null; href?: string };

/**
 * The people or stories the reader follows right now, in their order: the server's refs for what it already knew, the
 * names from this tab's toggles for the rest, so a follow or an unfollow shows at once.
 */
export function useFollowed(key: "people" | "stories", known: Ref[]): Ref[] {
  const [prefs] = usePrefs();
  const by = new Map(known.map((r) => [r.id, r]));
  return prefs[key].flatMap((id) => by.get(id) ?? (named.has(id) ? [{ id, name: named.get(id)! }] : []));
}

const check = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="size-[14px]" aria-hidden>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>
);
const plus = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" className="size-[14px]" aria-hidden>
    <path d="M12 5v14M5 12h14" />
  </svg>
);

/** Follow or unfollow a person. Following shows filled; hovering it offers the unfollow. */
export function FollowButton({ id, name, size = "md" }: { id: string; name: string; size?: "sm" | "md" }) {
  const [prefs, toggle] = usePrefs();
  const on = prefs.people.includes(id);
  const pad = size === "sm" ? "h-7 px-2.5 text-[13px]" : "h-8 px-3 text-[14px]";
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        toggle("people", id, name);
      }}
      aria-pressed={on}
      aria-label={on ? `Unfollow ${name}` : `Follow ${name}`}
      className={`group inline-flex shrink-0 items-center gap-1.5 rounded-lg font-medium transition-colors ${pad} ${
        on ? "bg-accent text-white hover:bg-ink" : "border border-accent/30 bg-bg text-accent hover:border-accent hover:bg-accent-chip"
      }`}
    >
      {on ? check : plus}
      {on ? (
        <>
          <span className="group-hover:hidden">Following</span>
          <span className="hidden group-hover:inline">Unfollow</span>
        </>
      ) : (
        "Follow"
      )}
    </button>
  );
}

/** Track or stop tracking a topic. */
export function TrackButton({ id, name, compact = false }: { id: string; name: string; compact?: boolean }) {
  const [prefs, toggle] = usePrefs();
  const on = prefs.topics.includes(id);
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        toggle("topics", id, name);
      }}
      aria-pressed={on}
      aria-label={on ? `Unfollow ${name}` : `Follow ${name}`}
      className={`group inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium transition-colors ${
        on ? "bg-accent-chip text-accent hover:bg-sunk" : "border border-line bg-bg text-ink-soft hover:border-accent hover:text-accent"
      }`}
    >
      {on ? check : plus}
      {on ? (
        <>
          <span className="group-hover:hidden">Following</span>
          <span className="hidden group-hover:inline">Unfollow</span>
        </>
      ) : (
        compact ? "Follow" : <span className="max-w-[200px] truncate">Follow {name}</span>
      )}
    </button>
  );
}

/**
 * Follow or unfollow a story, apart from any topic it is about. `also` names the reader's older ids for it (a story they
 * followed that merged into this one): any of them shows it followed, and unfollowing drops them all.
 */
export function StoryFollowButton({ id, title, also = [], compact = false }: { id: string; title: string; also?: string[]; compact?: boolean }) {
  const [prefs, toggle] = usePrefs();
  const on = prefs.stories.includes(id) || also.some((x) => prefs.stories.includes(x));
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        toggle("stories", id, title, also);
      }}
      aria-pressed={on}
      aria-label={on ? `Unfollow story: ${title}` : `Follow story: ${title}`}
      className={`group relative z-10 inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium transition-colors ${
        on ? "bg-accent-chip text-accent hover:bg-sunk" : "border border-line bg-bg text-ink-soft hover:border-accent hover:text-accent"
      }`}
    >
      {on ? check : plus}
      {on ? (
        <>
          <span className="group-hover:hidden">Following</span>
          <span className="hidden group-hover:inline">Unfollow</span>
        </>
      ) : (
        compact ? "Follow" : "Follow story"
      )}
    </button>
  );
}

/** Save or unsave a claim or clip; saved ones fill the bookmark. */
export function SaveButton({ id, label = false }: { id: string; label?: boolean }) {
  const [prefs, toggle] = usePrefs();
  const on = prefs.saved.includes(id);
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        toggle("saved", id);
      }}
      aria-pressed={on}
      aria-label={on ? "Remove from saved" : "Save"}
      title={on ? "Saved" : "Save"}
      className={`inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-md text-[13px] transition-colors ${label ? "px-2" : "w-8"} hover:bg-canvas ${on ? "text-accent" : "text-ink"}`}
    >
      <svg viewBox="0 0 24 24" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth={1.7} strokeLinejoin="round" className="size-[17px]" aria-hidden>
        <path d="M6 3.5h12v17l-6-4.3-6 4.3z" />
      </svg>
      {label && (on ? "Saved" : "Save")}
    </button>
  );
}
