import Link from "next/link";
import type { Side } from "@/lib/voices";
import { Avatar } from "./Avatar";

export const SIDES = {
  bullish: { label: "Bullish", arrow: "↗", panel: "border-[#cce6dc] bg-[#f1faf6]", text: "text-emerald-800", bar: "bg-emerald-600" },
  bearish: { label: "Bearish", arrow: "↘", panel: "border-[#f1d6d1] bg-[#fff6f4]", text: "text-red-800", bar: "bg-red-500" },
} as const satisfies Record<Side, object>;

export const SIDE_ORDER = ["bullish", "bearish"] as const;

type Face = { id: string; name: string; image: string | null; headline: string | null; excerpt: string };
const FACES = 6;

/** Each side's people standing on a rope whose knot sits at the bullish share. With `anchors`, each count jumps to that side's column. */
export function Rope({ counts, faces, anchors = false, small = false }: { counts: Record<Side, number>; faces: Record<Side, Face[]>; anchors?: boolean; small?: boolean }) {
  const total = counts.bullish + counts.bearish;
  const share = total ? Math.round((counts.bullish / total) * 100) : 50;
  const labels = { bullish: `↗ ${counts.bullish} bullish · ${share}%`, bearish: `${100 - share}% · ${counts.bearish} bearish ↘` };
  return (
    <div>
      <div className="flex items-end justify-between gap-3">
        {SIDE_ORDER.map(side => {
          const more = counts[side] - Math.min(faces[side].length, FACES);
          return (
            <div key={side} className={`flex min-w-0 items-center gap-1 sm:gap-1.5 ${side === "bearish" ? "flex-row-reverse" : ""}`}>
              {faces[side].slice(0, FACES).map((face, i) => (
                <Link key={face.id} href={`/claims/${face.id}`} aria-label={`${face.name}, ${side}: ${face.excerpt}`}
                  className={`group relative rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${i >= 3 ? "hidden md:block" : ""}`}>
                  <Avatar name={face.name} image={face.image} className={`size-9 text-xs transition-transform group-hover:-translate-y-0.5 ${small ? "" : "sm:size-[52px] sm:text-base"}`} />
                  <span aria-hidden="true" className={`invisible absolute top-full z-20 mt-2.5 hidden w-80 max-w-[80vw] sm:block rounded-2xl border bg-white p-4 text-left opacity-0 shadow-[0_10px_30px_rgb(23_25_35/0.14)] transition-opacity group-hover:visible group-hover:opacity-100 group-focus-visible:visible group-focus-visible:opacity-100 ${side === "bullish" ? "left-0 border-[#cce6dc]" : "right-0 border-[#f1d6d1]"}`}>
                    <span className="block truncate font-semibold">{face.name}</span>
                    {face.headline && <span className="block truncate text-[13px] text-ink-faint">{face.headline}</span>}
                    <span className="mt-2 line-clamp-5 block font-[Georgia,serif] text-[17px] leading-[1.35] tracking-[-0.01em] wrap-anywhere">{face.excerpt}</span>
                    <span className="mt-3 flex items-center justify-between text-[13px]">
                      <span className={`font-mono text-[11px] font-semibold tracking-widest uppercase ${SIDES[side].text}`}>{SIDES[side].arrow} {SIDES[side].label}</span>
                      <span className="font-medium text-accent">Read claim →</span>
                    </span>
                  </span>
                </Link>
              ))}
              {more > 0 && <span className={`mx-1.5 hidden font-mono text-xs font-semibold md:inline ${SIDES[side].text}`}>+{more}</span>}
            </div>
          );
        })}
      </div>
      <div role="img" aria-label={`${counts.bullish} bullish, ${counts.bearish} bearish`}
        className="relative my-3.5 h-1.5 rounded-full"
        style={{ background: `linear-gradient(to right, #0fa36c ${share}%, #ef4444 ${share}%)` }}>
        <span className="absolute -top-2 size-[22px] -translate-x-1/2 rounded-full border-4 border-white bg-[#171923] shadow" style={{ left: `clamp(11px, ${share}%, calc(100% - 11px))` }} />
      </div>
      <div className="flex justify-between gap-3 font-mono text-xs font-semibold tracking-wider uppercase sm:text-[13px]">
        {SIDE_ORDER.map(side => anchors && counts[side]
          ? <a key={side} href={`#${side}`} className={`hover:underline ${SIDES[side].text}`}>{labels[side]}</a>
          : <span key={side} className={SIDES[side].text}>{labels[side]}</span>)}
      </div>
    </div>
  );
}
