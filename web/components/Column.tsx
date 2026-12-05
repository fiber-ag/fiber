import Link from "next/link";

export type Tab = { href: string; label: string; on: boolean };

/** X-style tabs: equal-width, the active one bold with a short accent bar under its label. */
export function Tabs({ tabs, label }: { tabs: Tab[]; label: string }) {
  return (
    <nav className="flex overflow-x-auto [scrollbar-width:none]" aria-label={label}>
      {tabs.map((t) => (
        <Link
          key={t.label}
          href={t.href}
          aria-current={t.on ? "page" : undefined}
          className="flex min-w-fit flex-1 justify-center px-4 transition-colors hover:bg-sunk/70"
        >
          <span className={`relative py-4 text-[15px] ${t.on ? "font-bold text-ink" : "font-medium text-ink-faint"}`}>
            {t.label}
            {t.on && <span className="absolute inset-x-0 bottom-0 h-1 rounded-full bg-accent" />}
          </span>
        </Link>
      ))}
    </nav>
  );
}

/**
 * The timeline frame every reading page shares: a 600px column with a sticky header (title, tabs) and,
 * on wide screens, a sticky sidebar beside it.
 */
export function Column({ header, rail, children }: { header: React.ReactNode; rail: React.ReactNode; children: React.ReactNode }) {
  return (
    <div data-bleed className="flex justify-center gap-8 lg:justify-start">
      <div className="min-h-dvh w-full max-w-[600px] border-line sm:border-x">
        <div className="sticky top-[53px] z-20 border-b border-line bg-bg/85 backdrop-blur lg:top-0">{header}</div>
        {children}
      </div>
      <aside className="hidden w-[350px] shrink-0 lg:block">
        <div className="sticky top-0 flex max-h-dvh flex-col gap-4 py-2">{rail}</div>
      </aside>
    </div>
  );
}

/** A column header's title line, as X heads Explore and Follow. */
export function ColumnTitle({ children }: { children: React.ReactNode }) {
  return <h1 className="px-4 pt-3 text-[20px] font-extrabold tracking-tight text-ink">{children}</h1>;
}

/** The scrolling part of the sidebar, closed by the CoinGecko credit. */
export function RailCards({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-0 space-y-4 overflow-y-auto pb-6 [scrollbar-width:none]">
      {children}
      <p className="px-4 text-[13px] leading-relaxed text-ink-faint">
        Prices by{" "}
        <a href="https://www.coingecko.com/" className="hover:underline">
          CoinGecko
        </a>
        . Moves are what the market did after a claim, not what the claim caused.
      </p>
    </div>
  );
}
