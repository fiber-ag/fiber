import Link from "next/link";
import { KIND_LABEL, entityHref, formatAgo, initials } from "@/lib/format";
import type { SignalView } from "@/lib/types";

export function SignalCard({ signal: s, fresh = false }: { signal: SignalView; fresh?: boolean }) {
  return (
    <article className={`rounded-xl border border-line bg-surface p-5 ${fresh ? "flash" : ""}`} data-signal={s.id}>
      <header className="flex items-start gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-full bg-sunk text-[13px] font-semibold text-ink-soft">
          {initials(s.speaker.name)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold">{s.speaker.name}</div>
          <div className="truncate text-[13px] text-ink-soft">{s.speaker.detail}</div>
        </div>
        <time dateTime={s.at} title={new Date(s.at).toUTCString()} className="shrink-0 text-[13px] text-ink-faint" suppressHydrationWarning>
          {formatAgo(s.at, Date.now())}
        </time>
      </header>

      <p className="mt-3 text-[17px] font-medium leading-snug">{s.statement}</p>

      <blockquote className="mt-3 border-l-2 border-line pl-3 text-ink-soft">
        {"“"}
        {s.quote}
        {"”"}
      </blockquote>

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
          {s.source.kind === "rss" && (
            <a href={s.url} target="_blank" rel="noreferrer" className="max-w-[22rem] truncate text-ink-faint hover:text-ink" title={s.title}>
              {s.source.name}: {s.title}
            </a>
          )}
        </span>
      </footer>
    </article>
  );
}
