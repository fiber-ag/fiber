import Link from "next/link";
import { Avatar } from "./Avatar";
import { ENTITY_TYPE_LABEL, entityHref, formatAgo } from "@/lib/format";
import type { EntitySummary } from "@/lib/types";

/** One line of a directory: who, what they do, and the latest claim, scannable down a single column. */
export function EntityRow({ entity: e }: { entity: EntitySummary }) {
  const person = e.type === "person";
  const role = e.roles[0];
  const subtitle = role ? `${role.title}${role.org ? ` · ${role.org}` : ""}` : (e.headline ?? ENTITY_TYPE_LABEL[e.type]);
  const count = person ? `${e.said} said · ${e.about} about` : `${e.total} claim${e.total === 1 ? "" : "s"}`;

  return (
    <li>
      <Link href={entityHref(e)} className="group -mx-3 flex gap-4 rounded-lg px-3 py-4 hover:bg-surface">
        <Avatar name={e.name} image={e.image} person={person} className="size-10 text-[13px]" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="truncate text-[15px] font-semibold text-ink group-hover:text-accent">{e.name}</span>
            <span className="truncate text-[12px] text-ink-faint">{subtitle}</span>
          </div>
          <p className="mt-1 line-clamp-2 text-[14px] leading-relaxed text-ink-soft">
            {person && <span className="text-ink-faint">{e.latestSaid ? "Said: " : "Mentioned: "}</span>}
            {e.latest}
          </p>
        </div>
        <div className="hidden shrink-0 flex-col items-end gap-1 text-[12px] text-ink-faint sm:flex">
          <time dateTime={e.lastAt} suppressHydrationWarning>
            {formatAgo(e.lastAt, Date.now())}
          </time>
          <span className="tabular-nums">{count}</span>
        </div>
      </Link>
    </li>
  );
}

/** The page frame both directories share: a title, an optional tab row, and the list. */
export function Directory({ title, intro, tabs, children }: { title: string; intro: string; tabs?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="font-display text-[22px] font-medium tracking-tight">{title}</h1>
      <p className="mt-1 text-[13px] text-ink-faint">{intro}</p>
      {tabs && <div className="mt-5">{tabs}</div>}
      <ul className="mt-3 divide-y divide-line">{children}</ul>
    </div>
  );
}
