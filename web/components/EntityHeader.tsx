import { Avatar } from "./Avatar";
import { Roles } from "./Roles";
import { ENTITY_TYPE_LABEL } from "@/lib/format";
import type { EntityDetail } from "@/lib/types";

const SOURCE_LABEL = { wikipedia: "Wikipedia", coingecko: "CoinGecko" } as const;

const hostOf = (url: string) => {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
};

export function EntityHeader({ entity: e }: { entity: EntityDetail }) {
  const p = e.profile;
  const headline = p?.headline ?? ENTITY_TYPE_LABEL[e.type];
  return (
    <header className="flex items-start gap-4 rounded-2xl border border-line bg-surface p-5">
      <Avatar name={e.name} image={p?.image ?? null} person={e.type === "person"} className="size-16 text-xl" />
      <div className="min-w-0 flex-1">
        <h1 className="text-2xl font-semibold tracking-tight">{e.name}</h1>
        <Roles roles={p?.roles ?? []} fallback={headline} className="mt-1.5 text-[13px]" />
        <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[13px]">
          {e.xHandle && (
            <a href={`https://x.com/${e.xHandle}`} target="_blank" rel="noreferrer" className="text-accent hover:underline">
              @{e.xHandle}
            </a>
          )}
          {p?.website && (
            <a href={p.website} target="_blank" rel="noreferrer" className="text-accent hover:underline">
              {hostOf(p.website)}
            </a>
          )}
        </p>
        {p?.summary && (
          <details className="group mt-3 max-w-[72ch] text-[14px]">
            <summary className="w-fit cursor-pointer list-none text-[13px] font-medium text-ink-faint hover:text-ink">
              <span className="group-open:hidden">More about {e.name} ▾</span>
              <span className="hidden group-open:inline">Less ▴</span>
            </summary>
            {p.roles.length > 0 && <p className="mt-2 text-ink-soft">{headline}</p>}
            <p className="mt-2 leading-relaxed text-ink-soft">{p.summary}</p>
            {p.url && (
              <a href={p.url} target="_blank" rel="noreferrer" className="mt-2 inline-block text-[13px] text-ink-faint hover:text-ink hover:underline">
                Read more on {SOURCE_LABEL[p.source]}
              </a>
            )}
          </details>
        )}
      </div>
    </header>
  );
}
