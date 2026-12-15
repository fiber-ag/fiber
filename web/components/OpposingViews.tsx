"use client";

import Link from "next/link";
import { useState } from "react";
import type { Side } from "@/lib/voices";
import { Avatar } from "./Avatar";
import { Rope, SIDES, SIDE_ORDER } from "./StanceSplit";

type Voice = { id: string; name: string; image: string | null; headline: string | null; excerpt: string };
export type DebateCard = { id: string; topic: string; href: string; counts: Record<Side, number> } & Record<Side, Voice[]>;

const CLAIMS = 4;

export function OpposingViews({ debates }: { debates: DebateCard[] }) {
  const [selected, setSelected] = useState(debates[0]?.id);
  const debate = debates.find(d => d.id === selected) ?? debates[0];
  if (!debate) return <p className="rounded-2xl border border-line bg-surface p-6 text-sm text-ink-soft">No opposing views yet.</p>;
  const total = debate.counts.bullish + debate.counts.bearish;
  return (
    <section aria-labelledby="debate-heading" className="min-w-0">
      <div role="group" aria-label="Debated topics" className="flex flex-wrap gap-x-6 gap-y-2 font-mono text-sm tracking-wide uppercase">
        {debates.map(d => (
          <button key={d.id} type="button" aria-pressed={d === debate} onClick={() => setSelected(d.id)}
            className={`cursor-pointer py-1 uppercase focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${d === debate ? "text-accent underline underline-offset-8" : "text-[#686c79] hover:underline hover:underline-offset-8"}`}>
            {d.topic}
          </button>
        ))}
      </div>
      <div className="mt-5 mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <h1 id="debate-heading" className="text-[34px] leading-[1.1] font-semibold tracking-tight sm:text-[46px]">
          What’s next for {debate.topic}?
        </h1>
        <Link href={debate.href} className="pb-1.5 font-medium text-accent hover:underline">
          See all {total} claims on {debate.topic} →
        </Link>
      </div>
      <Rope counts={debate.counts} faces={debate} />
      <div className="mt-5 grid gap-x-7 gap-y-5 md:grid-cols-2">
        {SIDE_ORDER.map(side => (
          <ul key={side} aria-label={`${SIDES[side].label} claims`} className="grid content-start gap-2.5 sm:grid-cols-2">
            {debate[side].slice(0, CLAIMS).map(voice => (
              <li key={voice.id} className="min-w-0">
                <Link href={`/claims/${voice.id}`}
                  className={`group block h-full rounded-2xl border px-4 py-3.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${SIDES[side].panel}`}>
                  <span className="flex items-center gap-2.5">
                    <Avatar name={voice.name} image={voice.image} className="size-7 text-[10px]" />
                    <span className="min-w-0">
                      <span className="block truncate text-[15px] font-semibold">{voice.name}</span>
                      {voice.headline && <span className="block truncate text-xs text-ink-faint">{voice.headline}</span>}
                    </span>
                  </span>
                  <span className="mt-2 line-clamp-4 block font-[Georgia,serif] text-[15.5px] leading-[1.35] tracking-[-0.01em] wrap-anywhere decoration-1 underline-offset-4 group-hover:underline">
                    {voice.excerpt}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ))}
      </div>
    </section>
  );
}
