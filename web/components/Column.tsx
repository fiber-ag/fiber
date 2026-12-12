import Link from "next/link";

export type Tab = { href: string; label: string; on: boolean };

/** Section tabs: plain words on a hairline, the current one underlined in ink; scrolls sideways on phones. */
export function Tabs({ tabs, label }: { tabs: Tab[]; label: string }) {
  return (
    <nav className="flex gap-5 overflow-x-auto border-b border-line [scrollbar-width:none]" aria-label={label}>
      {tabs.map((t) => (
        <Link
          key={t.label}
          href={t.href}
          aria-current={t.on ? "page" : undefined}
          className={`-mb-px shrink-0 border-b px-0.5 pb-2 text-[14px] transition-colors ${
            t.on ? "border-ink text-ink" : "border-transparent text-ink-faint hover:text-ink"
          }`}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

/** A ruled list of rows: hairlines above and below, no card. */
export function Panel({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`mt-4 overflow-hidden rounded-xl border border-line bg-bg ${className}`}>{children}</div>;
}

/** The scrolling part of the rail: sections ruled off by hairlines. (The CoinGecko credit moved to the sidebar.) */
export function RailCards({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-0 divide-y divide-line overflow-y-auto pb-6 [scrollbar-width:none]">{children}</div>
  );
}
