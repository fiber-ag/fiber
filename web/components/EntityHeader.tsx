import { ENTITY_TYPE_LABEL, initials } from "@/lib/format";
import type { EntityDetail } from "@/lib/types";

export function EntityHeader({ entity: e }: { entity: EntityDetail }) {
  return (
    <header className="flex items-center gap-4 rounded-2xl border border-line bg-surface p-5">
      <div className="grid size-14 shrink-0 place-items-center rounded-full bg-sunk text-lg font-semibold text-ink-soft">{initials(e.name)}</div>
      <div className="min-w-0">
        <h1 className="truncate text-2xl font-semibold tracking-tight">{e.name}</h1>
        <p className="mt-0.5 flex flex-wrap gap-x-3 text-[13px] text-ink-soft">
          <span>{ENTITY_TYPE_LABEL[e.type]}</span>
          <span>
            {e.aliases} alias{e.aliases === 1 ? "" : "es"}
          </span>
          {e.xHandle && (
            <a href={`https://x.com/${e.xHandle}`} target="_blank" rel="noreferrer" className="text-accent hover:underline">
              @{e.xHandle}
            </a>
          )}
        </p>
      </div>
    </header>
  );
}
