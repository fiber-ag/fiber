import Link from "next/link";
import { Avatar } from "./Avatar";
import { MarketTags } from "./MarketTags";
import { MoveStrip } from "./MoveStrip";
import { KIND_LABEL, entityHref, formatAgo, idType } from "@/lib/format";
import type { SignalView } from "@/lib/types";

export function SignalCard({ signal: s, fresh = false }: { signal: SignalView; fresh?: boolean }) {
  return (
    <article className={`rounded-xl border border-line bg-surface p-5 ${fresh ? "flash" : ""}`} data-signal={s.id}>
      <header className="flex items-start gap-3">
        <Avatar
          name={s.speaker.name}
          image={s.speaker.image}
          fallback={s.speaker.avatar}
          person={!s.speaker.entityId || idType(s.speaker.entityId) === "person"}
        />
        <div className="min-w-0 flex-1">
          {s.speaker.entityId ? (
            <Link href={entityHref({ id: s.speaker.entityId, type: idType(s.speaker.entityId) })} className="block truncate text-[15px] font-semibold hover:text-accent">
              {s.speaker.name}
            </Link>
          ) : (
            <div className="truncate text-[15px] font-semibold">{s.speaker.name}</div>
          )}
          <div className="truncate text-[13px] text-ink-soft">{s.speaker.detail}</div>
        </div>
        <time dateTime={s.at} title={new Date(s.at).toUTCString()} className="shrink-0 text-[13px] text-ink-faint" suppressHydrationWarning>
          {formatAgo(s.at, Date.now())}
        </time>
      </header>

      <Link href={`/signals/${s.id}`} className="mt-3 block text-[17px] font-medium leading-snug hover:text-accent">
        {s.statement}
      </Link>

      {s.quote && (
        <blockquote className="mt-3 border-l-2 border-line pl-3 text-ink-soft">
          {"“"}
          {s.quote}
          {"”"}
        </blockquote>
      )}

      <MarketTags markets={s.markets} />
      <MoveStrip
        moves={s.moves}
        direct={new Set([...s.markets.map((m) => m.target), ...s.entities.filter((e) => e.id.startsWith("cg:")).map((e) => `coin:${e.id.slice(3)}`)])}
        via={s.markets.filter((m) => !m.target.includes(":")).map((m) => m.target).join(", ")}
      />

      <footer className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]">
        <span className="inline-flex items-center gap-1.5 font-semibold" style={{ color: `var(--kind-${s.kind})` }}>
          <span className="size-1.5 rounded-full bg-current" />
          {KIND_LABEL[s.kind]}
        </span>
        {s.major && <span className="rounded-sm bg-accent-chip px-1.5 py-px text-[11px] font-bold tracking-wider text-accent">MAJOR</span>}
        {s.polarity === "bullish" && <span className="font-medium text-bull">▲ Bullish</span>}
        {s.polarity === "bearish" && <span className="font-medium text-bear">▼ Bearish</span>}
        {s.entities.map((e) => (
          <Link
            key={e.id}
            href={entityHref(e)}
            className="rounded-full border border-line px-2 py-px text-ink-soft hover:border-accent hover:text-accent"
          >
            {e.name}
          </Link>
        ))}
        <span className="ml-auto flex min-w-0 items-center gap-3">
          {s.watch && (
            <a href={s.watch.href} target="_blank" rel="noreferrer" className="shrink-0 font-medium text-accent hover:underline">
              Watch at {s.watch.clock}
            </a>
          )}
          {s.source.kind !== "stream" && (
            <a href={s.url} target="_blank" rel="noreferrer" className="max-w-[22rem] truncate text-ink-faint hover:text-ink" title={s.title}>
              {s.source.name}: {s.title}
            </a>
          )}
        </span>
      </footer>
    </article>
  );
}
