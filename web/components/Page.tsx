import Link from "next/link";
import { TopBar } from "./TopBar";

/** A reader page: the search bar across the top, then the page itself in a centred column. */
export function Page({ q, children }: { q?: string | null; children: React.ReactNode }) {
  return (
    <div data-bleed data-full className="-mx-4 sm:-mx-8 lg:mr-0">
      <TopBar q={q} />
      <div className="mx-auto max-w-[1240px] px-4 pt-7 pb-16 sm:px-8 lg:px-[42px]">{children}</div>
    </div>
  );
}

export function PageTitle({ children }: { children: React.ReactNode }) {
  return <h1 className="text-[30px] leading-tight font-semibold tracking-[-0.045em] text-ink sm:text-[36px]">{children}</h1>;
}

/** Small caps in mono, the label over a card or a breadcrumb. */
export function Label({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <p className={`font-mono text-[12.5px] tracking-[0.06em] text-ink-soft uppercase ${className}`}>{children}</p>;
}

/** A white card with a hairline and soft corners. */
export function Box({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <section className={`overflow-hidden rounded-[16px] border border-line bg-bg ${className}`}>{children}</section>;
}

export type TabLink = { href: string; label: string; on: boolean };

/** Section tabs: the current one in the accent with a heavy underline; `end` sits at the right of the same rule. */
export function PageTabs({ tabs, label, end }: { tabs: TabLink[]; label: string; end?: React.ReactNode }) {
  return (
    <div className="mt-4 mb-6 flex flex-col-reverse gap-x-4 border-b border-line sm:flex-row sm:items-center">
      <nav className="flex min-w-0 gap-7 overflow-x-auto [scrollbar-width:none]" aria-label={label}>
        {tabs.map((t) => (
          <Link
            key={t.href}
            href={t.href}
            scroll={false}
            aria-current={t.on ? "page" : undefined}
            className={`-mb-px shrink-0 border-b-[3px] py-3.5 text-[16px] transition-colors sm:text-[17px] ${
              t.on ? "border-accent font-semibold text-accent" : "border-transparent text-ink-soft hover:text-ink"
            }`}
          >
            {t.label}
          </Link>
        ))}
      </nav>
      {end && <div className="flex shrink-0 items-center gap-5 self-end sm:ml-auto sm:self-auto">{end}</div>}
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
    <a href={href} target="_blank" rel="noreferrer" className={`inline-flex items-center gap-2 text-[15px] font-medium text-accent hover:underline ${className}`}>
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
