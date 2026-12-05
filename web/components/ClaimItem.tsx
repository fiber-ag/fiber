import Link from "next/link";
import { Avatar } from "./Avatar";
import { Evidence } from "./Evidence";
import { MoveStrip } from "./MoveStrip";
import { StoryImage } from "./StoryImage";
import { KIND_LABEL, entityHref, formatAgo, idType } from "@/lib/format";
import type { SignalView } from "@/lib/types";

const ago = (iso: string) => formatAgo(iso, Date.now()).replace(" ago", "");

/**
 * One claim as a post: who said it, what they said, the verbatim quote as a quoted card with its source,
 * then a quiet action row. Reviewer tools (labels, classification) live on the claim page, not here.
 */
export function ClaimItem({ signal: s, fresh = false, owner }: { signal: SignalView; fresh?: boolean; owner?: string }) {
  // On the page of the person or thing speaking, their name on every claim is noise.
  const ownSpeaker = !!owner && s.speaker.entityId === owner;
  const speakerHref = s.speaker.entityId ? entityHref({ id: s.speaker.entityId, type: idType(s.speaker.entityId) }) : null;
  const others = s.entities.filter((e) => e.id !== s.speaker.entityId && e.id !== owner).slice(0, 3);
  const hasQuote = !!s.quote && s.quote !== s.statement;
  const outlets = s.alsoReportedBy.length;

  return (
    <article className={`flex gap-3 px-4 py-3 transition-colors hover:bg-surface ${fresh ? "flash" : ""}`} data-signal={s.id}>
      {!ownSpeaker && (
        <Link href={speakerHref ?? `/signals/${s.id}`} className="shrink-0">
          <Avatar name={s.speaker.name} image={s.speaker.image} fallback={s.speaker.avatar} className="size-10 text-[13px]" />
        </Link>
      )}
      <div className="min-w-0 flex-1">
        <header className="flex items-center gap-1 text-[15px] leading-5">
          {!ownSpeaker &&
            (speakerHref ? (
              <Link href={speakerHref} className="truncate font-bold text-ink hover:underline">
                {s.speaker.name}
              </Link>
            ) : (
              <span className="truncate font-bold text-ink">{s.speaker.name}</span>
            ))}
          {!ownSpeaker && s.speaker.evidence && <Evidence evidence={s.speaker.evidence} role={s.speaker.role} />}
          <span className="min-w-0 truncate text-ink-faint">{ownSpeaker ? s.source.name : s.speaker.detail}</span>
          <span className="text-ink-faint">·</span>
          <Link href={`/signals/${s.id}`} className="shrink-0 text-ink-faint hover:underline">
            <time dateTime={s.at} title={new Date(s.at).toUTCString()} suppressHydrationWarning>
              {ago(s.at)}
            </time>
          </Link>
          {s.major && <span className="ml-auto shrink-0 rounded-full bg-accent-chip px-2 py-px text-[11px] font-semibold text-accent">Major</span>}
        </header>

        <Link href={`/signals/${s.id}`} className="mt-0.5 block text-[15px] leading-[1.4] text-ink">
          {s.statement}
        </Link>

        {hasQuote && (
          <a
            href={s.watch?.href ?? s.url}
            target="_blank"
            rel="noreferrer"
            className="mt-3 block rounded-2xl border border-line px-3.5 py-3 transition-colors hover:bg-sunk/60"
          >
            <p className="flex items-center gap-1.5 text-[13px] text-ink-faint">
              <span className="shrink-0 font-semibold text-ink">{s.source.name}</span>
              {s.watch ? <span className="shrink-0">· at {s.watch.clock}</span> : s.title && <span className="min-w-0 truncate">· {s.title}</span>}
            </p>
            <p className="mt-1 line-clamp-4 text-[14px] leading-relaxed text-ink-soft">“{s.quote}”</p>
          </a>
        )}

        {s.image && (
          <Link href={`/signals/${s.id}`} className="mt-3 block">
            <StoryImage src={s.image} className="aspect-[16/9] rounded-2xl border border-line" />
          </Link>
        )}

        <MoveStrip moves={s.moves} />

        <footer className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px] text-ink-faint">
          <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: `var(--kind-${s.kind})` }}>
            <span className="size-1.5 rounded-full bg-current" />
            {KIND_LABEL[s.kind]}
          </span>
          {s.polarity === "bullish" && <span className="font-medium text-bull">▲ Bullish</span>}
          {s.polarity === "bearish" && <span className="font-medium text-bear">▼ Bearish</span>}
          {others.map((e) => (
            <Link key={e.id} href={entityHref(e)} className="text-accent hover:underline">
              {e.symbol ? `$${e.symbol}` : e.name}
            </Link>
          ))}
          {!hasQuote && (
            <a href={s.watch?.href ?? s.url} target="_blank" rel="noreferrer" className="hover:text-ink hover:underline">
              {s.watch ? `Watch at ${s.watch.clock}` : s.source.name} ↗
            </a>
          )}
          {outlets > 0 && (
            <span className="ml-auto" title={s.alsoReportedBy.map((o) => o.name).join(", ")}>
              +{outlets} outlet{outlets === 1 ? "" : "s"}
            </span>
          )}
        </footer>
      </div>
    </article>
  );
}
