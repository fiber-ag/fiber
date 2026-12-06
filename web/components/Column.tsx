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

/**
 * The two-column frame every reading page shares: the reading column with a sticky tab header, and on wide screens a
 * ruled-off rail beside it, like a changelog in the margin.
 */
export function Column({
  header,
  rail,
  intro,
  children,
}: {
  header: React.ReactNode;
  rail: React.ReactNode;
  /** Shown above the sticky header and scrolls away with the page, like a page's title block. */
  intro?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div data-bleed className="grid lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0 lg:pr-8">
        {intro}
        <div className="sticky top-12 z-20 -mx-4 space-y-4 bg-canvas/95 px-4 pt-6 backdrop-blur lg:top-0 lg:mx-0 lg:px-0">{header}</div>
        <div className="pb-10">{children}</div>
      </div>
      <aside className="hidden border-l border-line lg:block">
        <div className="sticky top-0 flex max-h-dvh flex-col">{rail}</div>
      </aside>
    </div>
  );
}

/** A page's title above its chips. */
export function ColumnTitle({ children }: { children: React.ReactNode }) {
  return <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">{children}</h1>;
}

/** A ruled list of rows: hairlines above and below, no card. */
export function Panel({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`overflow-hidden border-y border-line ${className}`}>{children}</div>;
}

/** The scrolling part of the rail: sections ruled off by hairlines. (The CoinGecko credit moved to the sidebar.) */
export function RailCards({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-0 divide-y divide-line overflow-y-auto pb-6 [scrollbar-width:none]">{children}</div>
  );
}
