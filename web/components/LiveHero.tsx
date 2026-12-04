"use client";

import { useEffect, useState } from "react";
import { formatClock } from "@/lib/format";
import type { StreamSnapshot } from "@/lib/types";

const POLL_MS = 5000;
const TURN_CHARS = 240;

// Long monologues would push the player off screen; the newest words are the ones worth reading.
function tail(text: string): string {
  if (text.length <= TURN_CHARS) return text;
  const cut = text.slice(-TURN_CHARS);
  return `…${cut.slice(cut.indexOf(" ") + 1)}`;
}

function StatusBadge({ status }: { status: StreamSnapshot["session"]["status"] }) {
  if (status === "live") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-sunk px-2.5 py-0.5 text-[13px] font-semibold text-live">
        <span className="relative flex size-2">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-live opacity-70" />
          <span className="relative inline-flex size-2 rounded-full bg-live" />
        </span>
        Live
      </span>
    );
  }
  return (
    <span className="rounded-full bg-sunk px-2.5 py-0.5 text-[13px] font-semibold text-ink-soft">
      {status === "starting" ? "Starting" : "Ended"}
    </span>
  );
}

export function LiveHero({ initial }: { initial: StreamSnapshot }) {
  const [snap, setSnap] = useState(initial);

  useEffect(() => {
    const ctrl = new AbortController();
    const id = setInterval(async () => {
      try {
        const res = await fetch("/api/stream/latest", { signal: ctrl.signal, cache: "no-store" });
        const next: StreamSnapshot | null = await res.json();
        if (next) setSnap(next);
      } catch {}
    }, POLL_MS);
    return () => {
      clearInterval(id);
      ctrl.abort();
    };
  }, []);

  const { session, turns } = snap;
  const watch = `https://www.youtube.com/watch?v=${session.videoId}`;

  return (
    <section className="grid gap-6 rounded-2xl border border-line bg-surface p-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
      <div className="flex min-w-0 flex-col">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight">Bloomberg Live</h1>
          <StatusBadge status={session.status} />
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
            <li key={`${t.t0}-${t.speaker}`} className="flex gap-3">
              <div className="flex w-12 shrink-0 flex-col items-start gap-1">
                {!t.name && (
                  <span className="rounded-md bg-sunk px-1.5 py-px text-[12px] font-semibold text-ink-soft">{t.speaker ?? "—"}</span>
                )}
                <span className="text-[12px] tabular-nums text-ink-faint">{formatClock(t.t0)}</span>
              </div>
              <div className="min-w-0">
                {t.name && (
                  <p className="text-[13px] font-semibold text-ink">
                    {t.name}
                    <span className="ml-1.5 text-[11px] font-normal text-ink-faint">{t.speaker}</span>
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
            title="Bloomberg Live stream"
            allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
          />
        </div>
      </div>
    </section>
  );
}
