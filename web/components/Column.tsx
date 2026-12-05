import Link from "next/link";

export type Tab = { href: string; label: string; on: boolean };

/** Topic chips: a row of pills that scrolls sideways on phones, the current one filled with ink. */
export function Tabs({ tabs, label }: { tabs: Tab[]; label: string }) {
  return (
    <nav className="flex gap-2 overflow-x-auto [scrollbar-width:none]" aria-label={label}>
      {tabs.map((t) => (
        <Link
          key={t.label}
          href={t.href}
          aria-current={t.on ? "page" : undefined}
          className={`shrink-0 rounded-full border px-3.5 py-1.5 text-[14px] transition-colors ${
            t.on ? "border-ink bg-ink font-semibold text-white" : "border-line bg-bg font-medium text-ink-soft hover:border-ink-faint hover:text-ink"
          }`}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

/**
 * The two-column frame every reading page shares: the feed with a sticky chip header on the canvas, and on wide
 * screens a sticky sidebar of cards beside it.
 */
export function Column({ header, rail, children }: { header: React.ReactNode; rail: React.ReactNode; children: React.ReactNode }) {
  return (
    <div data-bleed className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0">
        <div className="sticky top-14 z-20 -mx-4 space-y-3 bg-canvas/90 px-4 pt-4 pb-3 backdrop-blur lg:mx-0 lg:px-0">{header}</div>
        <div className="pb-10">{children}</div>
      </div>
      <aside className="hidden lg:block">
        <div className="sticky top-14 flex max-h-[calc(100dvh-56px)] flex-col gap-3 pt-4">{rail}</div>
      </aside>
    </div>
  );
}

/** A page's title above its chips. */
export function ColumnTitle({ children }: { children: React.ReactNode }) {
  return <h1 className="text-[24px] font-semibold tracking-tight text-ink">{children}</h1>;
}

/** A white card on the canvas holding a list of rows. */
export function Panel({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`overflow-hidden rounded-2xl border border-line bg-bg ${className}`}>{children}</div>;
}

/** The scrolling part of the sidebar, closed by the CoinGecko credit. */
export function RailCards({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-0 space-y-3 overflow-y-auto pb-6 [scrollbar-width:none]">
      {children}
      <p className="px-2 text-[12px] leading-relaxed text-ink-faint">
        Prices by{" "}
        <a href="https://www.coingecko.com/" className="hover:underline">
          CoinGecko
        </a>
        . Moves are what the market did after a claim, not what the claim caused.
      </p>
    </div>
  );
}
