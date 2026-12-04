import Link from "next/link";
import { Avatar } from "./Avatar";
import { Evidence } from "./Evidence";
import { MoveStrip } from "./MoveStrip";
import { StoryImage } from "./StoryImage";
import { KIND_LABEL, entityHref, idType } from "@/lib/format";
import type { SignalView } from "@/lib/types";

const time = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/**
 * One claim in a reading feed: who said it, what they said, the verbatim quote, then one quiet line of context.
 * Reviewer tools (labels, classification) live on the claim page, not here.
 */
export function ClaimItem({ signal: s, fresh = false, owner }: { signal: SignalView; fresh?: boolean; owner?: string }) {
  // On the page of the person or thing speaking, their name on every claim is noise; show only when and where.
  const ownSpeaker = !!owner && s.speaker.entityId === owner;
  const speakerHref = s.speaker.entityId ? entityHref({ id: s.speaker.entityId, type: idType(s.speaker.entityId) }) : null;
  const others = s.entities.filter((e) => e.id !== s.speaker.entityId && e.id !== owner).slice(0, 3);

  return (
    <article className={`py-5 ${fresh ? "flash" : ""}`} data-signal={s.id}>
      {ownSpeaker ? (
        <p className="flex items-center gap-2 text-[12px] text-ink-faint">
          <time dateTime={s.at} title={new Date(s.at).toUTCString()} className="tabular-nums" suppressHydrationWarning>
            {time(s.at)}
          </time>
          <span>·</span>
          <span className="truncate">{s.source.name}</span>
        </p>
      ) : (
        <header className="flex items-center gap-3">
          <Avatar name={s.speaker.name} image={s.speaker.image} fallback={s.speaker.avatar} className="size-9 text-[12px]" />
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-1.5 text-[14px]">
              {speakerHref ? (
                <Link href={speakerHref} className="truncate font-semibold text-ink hover:text-accent">
                  {s.speaker.name}
                </Link>
              ) : (
                <span className="truncate font-semibold text-ink">{s.speaker.name}</span>
              )}
              {s.speaker.evidence && <Evidence evidence={s.speaker.evidence} role={s.speaker.role} />}
            </p>
            <p className="truncate text-[12px] text-ink-faint">{s.speaker.detail}</p>
          </div>
          <time
            dateTime={s.at}
            title={new Date(s.at).toUTCString()}
            className="shrink-0 self-start text-[12px] text-ink-faint tabular-nums"
            suppressHydrationWarning
          >
            {time(s.at)}
          </time>
        </header>
      )}

      <div className="flex gap-4">
        <div className="min-w-0 flex-1">
          <Link
            href={`/signals/${s.id}`}
            className={`${ownSpeaker ? "mt-1.5" : "mt-3"} block text-[16px] leading-relaxed font-medium text-ink hover:text-accent`}
          >
            {s.statement}
          </Link>

          {s.quote && s.quote !== s.statement && (
            <blockquote className="mt-2 border-l-2 border-line pl-3 text-[14px] leading-relaxed text-ink-soft">“{s.quote}”</blockquote>
          )}
        </div>
        {s.image && (
          <Link href={`/signals/${s.id}`} className={`${ownSpeaker ? "mt-1.5" : "mt-3"} hidden w-32 shrink-0 sm:block`}>
            <StoryImage src={s.image} className="aspect-[4/3]" />
          </Link>
        )}
      </div>

      <MoveStrip moves={s.moves} />

      <footer className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-ink-faint">
        <span className="inline-flex items-center gap-1.5 font-semibold" style={{ color: `var(--kind-${s.kind})` }}>
          <span className="size-1.5 rounded-full bg-current" />
          {KIND_LABEL[s.kind]}
        </span>
        {s.polarity === "bullish" && <span className="text-bull">▲ Bullish</span>}
        {s.polarity === "bearish" && <span className="text-bear">▼ Bearish</span>}
        {s.watch ? (
          <a href={s.watch.href} target="_blank" rel="noreferrer" className="font-medium text-accent hover:underline">
            Watch at {s.watch.clock}
          </a>
        ) : (
          <a href={s.url} target="_blank" rel="noreferrer" title={s.title} className="max-w-full truncate hover:text-ink hover:underline sm:max-w-[28rem]">
            {s.source.name}
            {s.title ? `: ${s.title}` : ""}
          </a>
        )}
        {others.map((e) => (
          <Link key={e.id} href={entityHref(e)} className="rounded-full border border-line px-2 py-px text-ink-soft hover:border-accent hover:text-accent">
            {e.name}
          </Link>
        ))}
        {s.alsoReportedBy.length > 0 && (
          <span>
            +{s.alsoReportedBy.length} more outlet{s.alsoReportedBy.length === 1 ? "" : "s"}
          </span>
        )}
      </footer>
    </article>
  );
}
