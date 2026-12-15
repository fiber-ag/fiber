"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { EMPTY_PREFS, PREFS_COOKIE, parsePrefs, serializePrefs, togglePref, type Prefs } from "@/lib/prefs";

/** The prefs the server read from the request, so the first render matches the page the server sent. */
const ServerPrefs = createContext<Prefs>(EMPTY_PREFS);

type Notice = { id: string; added: boolean };
const Notify = createContext<(n: Notice | null) => void>(() => {});

function Confirmation({ notice, dismiss }: { notice: Notice; dismiss: () => void }) {
  const [, toggle] = usePrefs();
  const { added, id } = notice;
  const text = added ? "Saved in this browser" : "Removed from Saved";
  return (
    <div role="status" className="fixed inset-x-3 bottom-5 z-50 mx-auto flex w-fit max-w-[calc(100%-1.5rem)] items-center gap-4 rounded-lg bg-ink px-4 py-3 text-[14px] text-bg shadow-lg">
      <span className="line-clamp-2">{text}</span>
      {added ? (
        <Link href="/saved" onClick={dismiss} className="shrink-0 font-medium underline underline-offset-4">View saved</Link>
      ) : (
        <button type="button" className="font-medium underline underline-offset-4" onClick={() => {
          if (!read().saved.includes(id)) toggle(id);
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

/** The reader's prefs and a toggle; a toggle refreshes the server parts of the page to match. */
export function usePrefs() {
  const initial = useContext(ServerPrefs);
  const prefs = useSyncExternalStore(subscribe, read, () => initial);
  const router = useRouter();
  const notify = useContext(Notify);
  const toggle = (id: string) => {
    const current = read();
    const next = togglePref(current, id);
    if (next === current) {
      window.alert("Your list is full in this browser. Remove a saved item before adding more.");
      return;
    }
    document.cookie = `${PREFS_COOKIE}=${serializePrefs(next)}; path=/; max-age=31536000; samesite=lax`;
    if (read().saved.includes(id) !== next.saved.includes(id)) {
      window.alert("This browser could not save your change. Check that cookies are enabled.");
      return;
    }
    const added = next.saved.includes(id);
    notify({ id, added });
    listeners.forEach((l) => l());
    router.refresh();
  };
  return [prefs, toggle] as const;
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
        toggle(id);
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
