"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar } from "./Avatar";
import { formatClock } from "@/lib/format";
import { activeParagraph, type Paragraph } from "@/lib/video-transcript";
import { PLAYER_FRAME_ID, seekTo, watchPlayer } from "@/lib/youtube-player";

/** A voice of the video as the page shows it; the server resolves merges, names and proofs. */
export type VideoPerson = {
  name: string;
  avatar: string;
  image: string | null;
  role: string | null;
  href: string | null;
  named: boolean;
  promo: boolean;
  /** Seconds of talk, its share of all talk, and the second the voice is first heard. */
  talkS: number;
  share: number;
  firstAt: number;
  /** How the name was given, in a word and in a sentence; the words or caption crop it rests on; what to double-check. */
  method: string | null;
  proof: string | null;
  evidence: string | null;
  caption: string | null;
  flags: string[];
};

/** `who` indexes the people list; null where the transcript does not tell voices apart. */
export type VideoTurn = { who: number | null; start: number; paragraphs: Paragraph[] };

/** A scroll this soon after we scrolled the page is ours, not the reader's. */
const OWN_SCROLL_MS = 1200;
/** Below this the player is not pinned, so scrolling to a paragraph would lose it. */
const PINNED_PLAYER = "(min-width: 64rem)";

/** Scrolls so the paragraph sits just under the pinned player. */
function scrollUnderPlayer(paragraph: Element): void {
  const dock = document.getElementById(PLAYER_FRAME_ID)?.closest("[data-player-dock]");
  if (!dock) return;
  const pinnedBottom = parseFloat(getComputedStyle(dock).top) + dock.getBoundingClientRect().height;
  const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  window.scrollBy({ top: paragraph.getBoundingClientRect().top - pinnedBottom - 16, behavior: smooth ? "smooth" : "auto" });
}

/** A timestamp that jumps the player to it. */
export function SeekButton({ at, className = "", children }: { at: number; className?: string; children?: React.ReactNode }) {
  return (
    <button type="button" onClick={() => seekTo(at)} title="Play from here" className={`font-mono tabular-nums text-ink-faint transition-colors hover:text-accent hover:underline ${className}`}>
      {children ?? formatClock(at)}
    </button>
  );
}

/**
 * The transcript beside the player: each turn with who spoke, each paragraph with the time it starts. Clicking a time
 * seeks the player; while it plays, the paragraph being said is marked and kept in view until the reader scrolls away.
 */
export function VideoTranscript({ turns, people }: { turns: VideoTurn[]; people: VideoPerson[] }) {
  const starts = useMemo(() => turns.flatMap((t) => t.paragraphs.map((p) => p.start)), [turns]);
  const [active, setActive] = useState(-1);
  const [playing, setPlaying] = useState(false);
  const [following, setFollowing] = useState(true);
  const [only, setOnly] = useState<number | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const ownScrollUntil = useRef(0);

  // The player reports its time; nothing is marked until it first plays. It reports its state only on a change, so a
  // panel opened mid-playback learns it is playing from the time moving on.
  useEffect(() => {
    let started = false, stateKnown = false;
    let lastTime: number | undefined;
    return watchPlayer(({ currentTime, playerState }) => {
      if (playerState !== undefined) {
        const moving = playerState === 1 || playerState === 3;
        stateKnown = true;
        started ||= moving;
        setPlaying(moving);
      }
      if (currentTime === undefined) return;
      if (!stateKnown && lastTime !== undefined && currentTime !== lastTime) {
        started = true;
        setPlaying(true);
      }
      lastTime = currentTime;
      if (started) setActive(activeParagraph(starts, currentTime));
    });
  }, [starts]);

  useEffect(() => {
    if (active < 0 || !playing || !following || !window.matchMedia(PINNED_PLAYER).matches) return;
    const paragraph = list.current?.querySelector(`[data-paragraph="${active}"]`);
    if (!paragraph) return;
    ownScrollUntil.current = Date.now() + OWN_SCROLL_MS;
    scrollUnderPlayer(paragraph);
  }, [active, playing, following]);

  // Scrolling the page while it plays means the reader wants to look elsewhere.
  useEffect(() => {
    if (!playing || !following) return;
    const onScroll = () => {
      if (Date.now() > ownScrollUntil.current) setFollowing(false);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [playing, following]);

  const voices = people.filter((p) => !p.promo);
  let number = 0;
  return (
    <div className="space-y-4" data-video-transcript>
      {voices.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[12px]" role="group" aria-label="Show one speaker">
          <button type="button" onClick={() => setOnly(null)} aria-pressed={only === null} className={`rounded-full border px-2.5 py-1 font-medium ${only === null ? "border-ink text-ink" : "border-line text-ink-soft hover:text-ink"}`}>
            Everyone
          </button>
          {people.map((p, i) =>
            p.promo ? null : (
              <button key={i} type="button" onClick={() => setOnly(only === i ? null : i)} aria-pressed={only === i} className={`rounded-full border px-2.5 py-1 font-medium ${only === i ? "border-ink text-ink" : "border-line text-ink-soft hover:text-ink"}`}>
                {p.name}
              </button>
            ),
          )}
        </div>
      )}
      <ol ref={list} className="space-y-5">
        {turns.map((turn, i) => {
          const who = turn.who === null ? null : people[turn.who];
          const first = number;
          number += turn.paragraphs.length;
          if (only !== null && turn.who !== only) return null;
          return (
            <li key={i} className={`grid gap-x-4 gap-y-1 ${who ? "sm:grid-cols-[10.5rem_minmax(0,1fr)]" : ""} ${who?.promo ? "opacity-60" : ""}`} data-turn-who={turn.who ?? undefined}>
              {who && (
                <div className="flex items-start gap-2 text-[13px] leading-5 sm:pt-1">
                  <Avatar name={who.name} image={who.image} fallback={who.avatar} className="size-6 text-[10px]" />
                  <span className="min-w-0">
                    {who.href ? (
                      <Link href={who.href} className="block truncate font-semibold text-ink hover:underline">
                        {who.name}
                      </Link>
                    ) : (
                      <span className={`block truncate ${who.named ? "font-semibold text-ink" : "font-medium text-ink-soft"}`}>{who.name}</span>
                    )}
                    {who.role && <span className="block truncate text-[12px] text-ink-faint">{who.role}</span>}
                  </span>
                </div>
              )}
              <div className="max-w-[72ch] space-y-1">
                {turn.paragraphs.map((p, j) => {
                  const n = first + j;
                  const current = n === active;
                  return (
                    <div key={j} data-paragraph={n} aria-current={current ? "true" : undefined} className={`flex items-start gap-3 rounded-md px-2 py-1 transition-colors ${current ? "bg-accent-chip" : ""}`}>
                      <button
                        type="button"
                        onClick={() => {
                          setFollowing(true);
                          seekTo(p.start);
                        }}
                        title="Play from here"
                        className="w-14 shrink-0 pt-0.5 text-left font-mono text-[12px] tabular-nums text-ink-faint transition-colors hover:text-accent hover:underline"
                      >
                        {formatClock(p.start)}
                      </button>
                      <p className="min-w-0 flex-1 text-[15px] leading-[1.6] text-ink">{p.text}</p>
                    </div>
                  );
                })}
              </div>
            </li>
          );
        })}
      </ol>
      {!following && playing && (
        <div className="sticky bottom-4 z-[1] flex justify-center">
          <button type="button" onClick={() => setFollowing(true)} className="rounded-full bg-ink px-4 py-2 text-[13px] font-medium text-bg shadow-md transition-opacity hover:opacity-90">
            Back to what is playing
          </button>
        </div>
      )}
    </div>
  );
}

/** Who speaks in the video, most talk first: how much each says, where they first appear, and what their name rests on. */
export function VideoSpeakers({ people }: { people: VideoPerson[] }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <ul className="divide-y divide-line" data-video-speakers>
      {people.map((p, i) => (
        <li key={i} className={`px-4 py-3 ${p.promo ? "opacity-60" : ""}`}>
          <div className="flex items-center gap-3">
            <Avatar name={p.name} image={p.image} fallback={p.avatar} className="size-8 text-[11px]" />
            <div className="min-w-0 flex-1 text-[13px] leading-5">
              {p.href ? (
                <Link href={p.href} className="block truncate font-semibold text-ink hover:underline">
                  {p.name}
                </Link>
              ) : (
                <span className={`block truncate ${p.named ? "font-semibold text-ink" : "font-medium text-ink-soft"}`}>{p.name}</span>
              )}
              <span className="block truncate text-[12px] text-ink-faint">{p.promo ? "Promo or channel ident" : (p.role ?? (p.named ? p.flags[0] : "Not named"))}</span>
            </div>
            {p.method && (
              <button type="button" onClick={() => setOpen(open === i ? null : i)} aria-expanded={open === i} className="shrink-0 rounded-full border border-line px-2 py-0.5 text-[11px] font-medium text-ink-soft hover:text-ink">
                {p.method}
              </button>
            )}
          </div>
          <div className="mt-2 flex items-center gap-2 text-[12px] text-ink-faint">
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-line" role="img" aria-label={`${Math.round(p.share * 100)}% of the talk`}>
              <div className="h-full bg-ink-faint" style={{ width: `${Math.max(1, p.share * 100)}%` }} />
            </div>
            <span className="tabular-nums">{Math.round(p.share * 100)}%</span>
            <span>·</span>
            <SeekButton at={p.firstAt} className="text-[12px]">
              first at {formatClock(p.firstAt)}
            </SeekButton>
          </div>
          {open === i && (
            <div className="mt-2 space-y-2 rounded-lg bg-sunk p-3 text-[12px] leading-5">
              {p.proof && <p className="text-ink-soft">{p.proof}</p>}
              {p.caption && (
                // eslint-disable-next-line @next/next/no-img-element -- a small crop served from our own route; no resizing wanted
                <img src={p.caption} alt={`The broadcast picture whose caption names ${p.name}`} className="w-full rounded-md border border-line" />
              )}
              {p.evidence && !p.caption && <blockquote className="border-l-2 border-line pl-2.5 text-ink">{p.evidence}</blockquote>}
              {p.flags.length > 0 && <p className="text-warn">{p.flags.join(" · ")}</p>}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
