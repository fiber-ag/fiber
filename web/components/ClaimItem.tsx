import Link from "next/link";
import { Avatar } from "./Avatar";
import { Evidence } from "./Evidence";
import { MoveStrip } from "./MoveStrip";
import { StoryImage } from "./StoryImage";
import { KIND_LABEL, entityHref, formatAgo, idType } from "@/lib/format";
import type { SignalView } from "@/lib/types";

const ago = (iso: string) => formatAgo(iso, Date.now()).replace(" ago", "");

/**
 * One claim as a post card: who said it and when, what they said, the verbatim quote with its source, then chips
 * for its kind, its lean and what it names. Reviewer tools (labels, classification) live on the claim page, not here.
 */
export function ClaimItem({ signal: s, fresh = false, owner }: { signal: SignalView; fresh?: boolean; owner?: string }) {
  // On the page of the person or thing speaking, their name on every claim is noise.
  const ownSpeaker = !!owner && s.speaker.entityId === owner;
  const speakerHref = s.speaker.entityId ? entityHref({ id: s.speaker.entityId, type: idType(s.speaker.entityId) }) : null;
  const others = s.entities.filter((e) => e.id !== s.speaker.entityId && e.id !== owner).slice(0, 3);
  const hasQuote = !!s.quote && s.quote !== s.statement;
  const outlets = s.alsoReportedBy.length;

  return (
    <article className={`rounded-2xl border border-line bg-bg p-4 transition-shadow hover:shadow-[0_2px_12px_rgba(11,16,32,0.06)] ${fresh ? "flash" : ""}`} data-signal={s.id}>
      <header className="flex items-center gap-3">
        {!ownSpeaker && (
          <Link href={speakerHref ?? `/signals/${s.id}`} className="shrink-0">
            <Avatar name={s.speaker.name} image={s.speaker.image} fallback={s.speaker.avatar} className="size-10 text-[13px]" />
          </Link>
        )}
        <div className="min-w-0 flex-1 leading-5">
          <p className="flex items-center gap-1 text-[15px]">
            {ownSpeaker ? (
              <span className="truncate font-semibold text-ink">{s.source.name}</span>
            ) : speakerHref ? (
              <Link href={speakerHref} className="truncate font-semibold text-ink hover:underline">
                {s.speaker.name}
              </Link>
            ) : (
              <span className="truncate font-semibold text-ink">{s.speaker.name}</span>
            )}
            {!ownSpeaker && s.speaker.evidence && <Evidence evidence={s.speaker.evidence} role={s.speaker.role} />}
          </p>
          <p className="flex items-center gap-1 text-[13px] text-ink-faint">
            {!ownSpeaker && <span className="min-w-0 truncate">{s.speaker.detail}</span>}
            {!ownSpeaker && <span>·</span>}
            <Link href={`/signals/${s.id}`} className="shrink-0 hover:underline">
              <time dateTime={s.at} title={new Date(s.at).toUTCString()} suppressHydrationWarning>
                {ago(s.at)}
              </time>
            </Link>
          </p>
        </div>
        {s.major && <span className="shrink-0 rounded-full bg-accent-chip px-2.5 py-0.5 text-[12px] font-semibold text-accent">Major</span>}
      </header>

      <Link href={`/signals/${s.id}`} className="mt-3 block text-[16px] leading-[1.45] font-medium text-ink">
        {s.statement}
      </Link>

      {hasQuote && (
        <a
          href={s.watch?.href ?? s.url}
          target="_blank"
          rel="noreferrer"
          className="mt-3 block rounded-xl border-l-[3px] border-accent/40 bg-surface px-3.5 py-2.5 transition-colors hover:bg-sunk"
        >
          <p className="line-clamp-4 text-[14px] leading-relaxed text-ink-soft">“{s.quote}”</p>
          <p className="mt-1.5 flex items-center gap-1.5 text-[12px] text-ink-faint">
            <span className="shrink-0 font-semibold text-ink-soft">{s.source.name}</span>
            {s.watch ? <span className="shrink-0">· at {s.watch.clock}</span> : s.title && <span className="min-w-0 truncate">· {s.title}</span>}
          </p>
        </a>
      )}

      {s.image && (
        <Link href={`/signals/${s.id}`} className="mt-3 block">
          <StoryImage src={s.image} className="aspect-[16/9] rounded-xl" />
        </Link>
      )}

      <MoveStrip moves={s.moves} />

      <footer className="mt-3 flex flex-wrap items-center gap-1.5 text-[12px]">
        <span
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-semibold"
          style={{ color: `var(--kind-${s.kind})`, backgroundColor: `color-mix(in srgb, var(--kind-${s.kind}) 10%, transparent)` }}
        >
          <span className="size-1.5 rounded-full bg-current" />
          {KIND_LABEL[s.kind]}
        </span>
        {s.polarity === "bullish" && <span className="rounded-full bg-bull/10 px-2.5 py-1 font-semibold text-bull">▲ Bullish</span>}
        {s.polarity === "bearish" && <span className="rounded-full bg-bear/10 px-2.5 py-1 font-semibold text-bear">▼ Bearish</span>}
        {others.map((e) => (
          <Link
            key={e.id}
            href={entityHref(e)}
            className="rounded-full border border-line px-2.5 py-[3px] font-medium text-ink-soft transition-colors hover:border-accent hover:text-accent"
          >
            {e.symbol ? `$${e.symbol}` : e.name}
          </Link>
        ))}
        <span className="ml-auto flex items-center gap-3 text-ink-faint">
          {outlets > 0 && (
            <span title={s.alsoReportedBy.map((o) => o.name).join(", ")}>
              +{outlets} outlet{outlets === 1 ? "" : "s"}
            </span>
          )}
          {!hasQuote && (
            <a href={s.watch?.href ?? s.url} target="_blank" rel="noreferrer" className="hover:text-ink hover:underline">
              {s.watch ? `Watch at ${s.watch.clock}` : s.source.name} ↗
            </a>
          )}
        </span>
      </footer>
    </article>
  );
}
