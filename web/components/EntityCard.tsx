import Link from "next/link";
import { Avatar } from "./Avatar";
import { Roles } from "./Roles";
import { ENTITY_TYPE_LABEL, entityHref, formatAgo } from "@/lib/format";
import type { EntitySummary } from "@/lib/types";

export function EntityCard({ entity: e }: { entity: EntitySummary }) {
  const person = e.type === "person";
  return (
    <Link href={entityHref(e)} className="group flex flex-col rounded-xl border border-line bg-surface p-5 hover:border-ink-faint">
      <div className="flex items-start gap-3">
        <Avatar name={e.name} image={e.image} person={person} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold group-hover:text-accent">{e.name}</div>
          <Roles roles={e.roles.slice(0, 2)} fallback={e.headline ?? ENTITY_TYPE_LABEL[e.type]} className="mt-1 line-clamp-2 text-[12px]" />
        </div>
        <time dateTime={e.lastAt} className="shrink-0 text-[13px] text-ink-faint" suppressHydrationWarning>
          {formatAgo(e.lastAt, Date.now())}
        </time>
      </div>

      <div className="mt-4 flex gap-2 text-[13px]">
        {person ? (
          <>
            <span className={`rounded-full px-2.5 py-0.5 font-medium ${e.said ? "bg-accent-chip text-accent" : "bg-sunk text-ink-faint"}`}>
              Said {e.said}
            </span>
            <span className="rounded-full bg-sunk px-2.5 py-0.5 font-medium text-ink-soft">About {e.about}</span>
          </>
        ) : (
          <span className="rounded-full bg-sunk px-2.5 py-0.5 font-medium text-ink-soft">
            {e.total} signal{e.total === 1 ? "" : "s"}
          </span>
        )}
      </div>

      <p className="mt-3 line-clamp-3 text-[14px] leading-snug text-ink-soft">
        {person && <span className="font-semibold text-ink-faint">{e.latestSaid ? "Said: " : "Mentioned: "}</span>}
        {e.latest}
      </p>
    </Link>
  );
}
