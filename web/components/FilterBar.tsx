"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { KIND_CHIPS, SOURCE_CHIPS, filterParams, type Filter } from "@/lib/filters";

function Chip({ href, on, children, small = false }: { href: string; on: boolean; children: React.ReactNode; small?: boolean }) {
  return (
    <Link
      href={href}
      scroll={false}
      aria-current={on ? "true" : undefined}
      className={`shrink-0 rounded-full border font-medium ${small ? "px-2.5 py-0.5 text-[13px]" : "px-3 py-1 text-sm"} ${
        on ? "border-accent bg-accent-chip text-accent" : "border-line bg-surface text-ink-soft hover:text-ink"
      }`}
    >
      {children}
    </Link>
  );
}

/** `keep` carries page-level params (e.g. the people tab) through filter changes. */
export function FilterBar({ filter, basePath, keep = {} }: { filter: Filter; basePath: string; keep?: Record<string, string> }) {
  const router = useRouter();
  const href = (next: Filter) => {
    const p = filterParams(next);
    for (const [k, v] of Object.entries(keep)) p.set(k, v);
    const q = p.toString();
    return q ? `${basePath}?${q}` : basePath;
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {KIND_CHIPS.map((c) => (
          <Chip key={c.label} href={href({ ...filter, kind: c.kind })} on={filter.kind === c.kind}>
            {c.label}
          </Chip>
        ))}
        <label className="ml-auto flex cursor-pointer items-center gap-2 text-sm font-medium text-ink-soft select-none">
          <input
            type="checkbox"
            checked={filter.major}
            onChange={(e) => router.push(href({ ...filter, major: e.target.checked }), { scroll: false })}
            className="size-4 accent-[var(--accent)]"
          />
          Major only
        </label>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[13px] text-ink-faint">Source</span>
        {SOURCE_CHIPS.map((c) => (
          <Chip key={c.label} small href={href({ ...filter, source: c.source })} on={filter.source === c.source}>
            {c.label}
          </Chip>
        ))}
      </div>
    </div>
  );
}
