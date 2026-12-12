import Link from "next/link";
import { TopBar } from "./TopBar";

/** A reader page: the search bar across the top, then the page itself in a centred column. */
export function Page({ q, children }: { q?: string | null; children: React.ReactNode }) {
  return (
    <div data-bleed data-full className="-mx-4 sm:-mx-8 lg:mr-0">
      <TopBar q={q} />
      <div className="mx-auto max-w-[1580px] px-4 pt-5 pb-12 sm:px-6">{children}</div>
    </div>
  );
}

export function PageTitle({ children }: { children: React.ReactNode }) {
  return <h1 className="text-[26px] leading-tight font-light tracking-[-0.02em] text-ink sm:text-[28px]">{children}</h1>;
}

/** A section or card heading under the page title. */
export function SubTitle({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <h2 className={`text-[16px] font-medium tracking-[-0.01em] text-ink ${className}`}>{children}</h2>;
}

/** The reading column beside a rail; the rail drops below the feed until xl so a 1024px window never squeezes the feed. */
export const SPLIT = "grid gap-6 xl:grid-cols-[minmax(0,1fr)_288px]";

/** The ruled box an empty list shows in place of its rows. */
export function Empty({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <p className={`rounded-xl border border-line bg-bg px-5 py-10 text-center text-[15px] text-ink-soft ${className}`}>{children}</p>;
}

/** Small caps in mono, the label over a card or a breadcrumb. */
export function Label({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <p className={`font-mono text-[11.5px] tracking-[0.06em] text-ink-soft uppercase ${className}`}>{children}</p>;
}

/** A white card with a hairline and soft corners. */
export function Box({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <section className={`overflow-hidden rounded-xl border border-line bg-bg ${className}`}>{children}</section>;
}

export type TabLink = { href: string; label: string; on: boolean };

/** Section tabs: plain 14px words on a hairline, the current one underlined in ink; `end` sits at the right of the same rule. */
export function PageTabs({ tabs, label, end }: { tabs: TabLink[]; label: string; end?: React.ReactNode }) {
  return (
    <div className="mt-3 mb-5 flex flex-col-reverse gap-x-4 border-b border-line sm:flex-row sm:items-center">
      <nav className={`flex min-w-0 overflow-x-auto [scrollbar-width:none] ${tabs.length >= 5 ? "gap-2.5 text-[13px] sm:gap-5 sm:text-[14px]" : "gap-5 text-[14px]"}`} aria-label={label}>
        {tabs.map((t) => (
          <Link
            key={t.href}
            href={t.href}
            scroll={false}
            aria-current={t.on ? "page" : undefined}
            className={`shrink-0 border-b py-2.5 transition-colors ${
              t.on ? "border-ink text-ink" : "border-transparent text-ink-soft hover:text-ink"
            }`}
          >
            {t.label}
          </Link>
        ))}
      </nav>
      {end && <div className="flex shrink-0 items-center gap-4 self-end sm:ml-auto sm:self-auto">{end}</div>}
    </div>
  );
}

export { Menu } from "./Menu";

const arrow = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" className="size-[12px] shrink-0" aria-hidden>
    <path d="M5 11l6-6M6 5h5v5" />
  </svg>
);

/** A link out of Fiber to where something was said, marked with the north-east arrow. */
export function OutLink({ href, children, className = "" }: { href: string; children: React.ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={`inline-flex items-center gap-1.5 text-[14px] font-medium text-accent hover:underline ${className}`}>
      {children}
      {arrow}
    </a>
  );
}

/** Builds a page's link with one query value changed; null or the default drops it. */
export function withParam(base: string, params: Record<string, string | null | undefined>, key: string, value: string | null) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v && k !== key) p.set(k, v);
  if (value) p.set(key, value);
  const s = p.toString();
  return s ? `${base}?${s}` : base;
}
