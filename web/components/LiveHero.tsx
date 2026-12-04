"use client";

import { useEffect, useState } from "react";
import { Evidence } from "./Evidence";
import { formatClock } from "@/lib/format";
import { minutesAgo } from "@/lib/live";
import type { StreamSnapshot } from "@/lib/types";

const POLL_MS = 5000;
const TURN_CHARS = 240;

// Long monologues would push the player off screen; the newest words are the ones worth reading.
function tail(text: string): string {
  if (text.length <= TURN_CHARS) return text;
  const cut = text.slice(-TURN_CHARS);
  return `…${cut.slice(cut.indexOf(" ") + 1)}`;
}

/** Live only while the transcript keeps arriving (see lib/live.ts); a live session gone quiet is Reconnecting. */
export function StatusBadge({ session }: { session: Pick<StreamSnapshot["session"], "state" | "lastSegmentAt"> }) {
  if (session.state === "live") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-sunk px-2.5 py-0.5 text-[13px] font-semibold text-live" data-live-state="live">
        <LiveDot />
        Live
      </span>
    );
  }
  if (session.state === "reconnecting") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-sunk px-2.5 py-0.5 text-[13px] font-semibold text-warn" data-live-state="reconnecting">
        <span className="size-2 rounded-full bg-warn" />
        Reconnecting
        <span className="font-normal text-ink-faint" suppressHydrationWarning>
          {session.lastSegmentAt ? `· last update ${minutesAgo(session.lastSegmentAt, Date.now())}` : "· no transcript yet"}
        </span>
      </span>
    );
  }
  return (
    <span className="rounded-full bg-sunk px-2.5 py-0.5 text-[13px] font-semibold text-ink-soft" data-live-state={session.state}>
      {session.state === "starting" ? "Starting" : "Ended"}
    </span>
  );
}

function LiveDot() {
  return (
    <span className="relative flex size-2">
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-live opacity-70" />
      <span className="relative inline-flex size-2 rounded-full bg-live" />
    </span>
  );
}

export function LiveHero({ initial }: { initial: StreamSnapshot[] }) {
  const [streams, setStreams] = useState(initial);
  const [picked, setPicked] = useState(initial[0].session.id);

  useEffect(() => {
    const ctrl = new AbortController();
    const id = setInterval(async () => {
      try {
        const res = await fetch("/api/streams", { signal: ctrl.signal, cache: "no-store" });
        const next: StreamSnapshot[] = await res.json();
        if (next.length) setStreams(next);
      } catch {}
    }, POLL_MS);
    return () => {
      clearInterval(id);
      ctrl.abort();
    };
  }, []);

  // A broadcast that ends drops out of the list; fall back to the newest one still on air.
  const { session, turns, voices } = streams.find((s) => s.session.id === picked) ?? streams[0];
  const watch = `https://www.youtube.com/watch?v=${session.videoId}`;

  return (
    <section className="grid gap-6 rounded-2xl border border-line bg-surface p-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
      {streams.length > 1 && (
        <div role="tablist" aria-label="Live streams" className="order-first -mx-1 flex gap-2 overflow-x-auto px-1 pb-1 lg:order-none lg:col-span-2">
          {streams.map((s) => {
            const on = s.session.id === session.id;
            return (
              <button
                key={s.session.id}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => setPicked(s.session.id)}
                className={`inline-flex shrink-0 items-center gap-2 rounded-full border px-3 py-1 text-sm font-medium ${
                  on ? "border-accent bg-accent-chip text-accent" : "border-line bg-surface text-ink-soft hover:text-ink"
                }`}
              >
                {s.session.state === "live" && <LiveDot />}
                {s.session.state === "reconnecting" && <span className="size-2 rounded-full bg-warn" aria-label="reconnecting" />}
                {s.session.sourceName}
              </button>
            );
          })}
        </div>
      )}

      <div className="flex min-w-0 flex-col">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight">{session.sourceName}</h1>
          <StatusBadge session={session} />
        </div>
        {session.startedAt && (
          <p className="mt-1 text-[13px] text-ink-faint" suppressHydrationWarning>
            Started{" "}
            {new Date(session.startedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
          </p>
        )}

        <ol className="mt-4 flex-1 space-y-3">
          {turns.length === 0 && <li className="text-ink-soft">Waiting for the first words…</li>}
          {turns.map((t) => (
            <li key={`${t.t0}-${t.speaker}`} className="relative flex gap-3">
              <div className="flex w-12 shrink-0 flex-col items-start gap-1">
                {!t.name && (
                  <span className="rounded-md bg-sunk px-1.5 py-px text-[12px] font-semibold text-ink-soft">{t.speaker ?? "—"}</span>
                )}
                <span className="text-[12px] tabular-nums text-ink-faint">{formatClock(t.t0)}</span>
              </div>
              <div className="min-w-0">
                {t.name && (
                  <p className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                    {t.name}
                    <span className="text-[11px] font-normal text-ink-faint">{t.speaker}</span>
                    {t.speaker && voices[t.speaker] && <Evidence evidence={voices[t.speaker].evidence} role={voices[t.speaker].role} />}
                  </p>
                )}
                <p className="text-[14px] leading-relaxed text-ink-soft">{tail(t.text)}</p>
              </div>
            </li>
          ))}
        </ol>

        <a
          href={watch}
          target="_blank"
          rel="noreferrer"
          className="mt-5 inline-flex w-fit items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-bg hover:opacity-90"
        >
          Watch live ↗
        </a>
      </div>

      <div className="order-first min-w-0 lg:order-none">
        <div className="aspect-video overflow-hidden rounded-xl border border-line bg-sunk">
          <iframe
            className="size-full"
            src={`https://www.youtube.com/embed/${session.videoId}?autoplay=0`}
            title={`${session.sourceName} stream`}
            allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
          />
        </div>
      </div>
    </section>
  );
}
