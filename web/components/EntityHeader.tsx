import { Avatar } from "./Avatar";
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
  return (
    <header className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-5 sm:flex-row sm:items-start">
      <Avatar name={e.name} image={p?.image ?? null} person={e.type === "person"} className="size-20 text-2xl" />
      <div className="min-w-0 flex-1">
        <h1 className="text-2xl font-semibold tracking-tight">{e.name}</h1>
        <p className="mt-0.5 text-[15px] text-ink-soft">{p?.headline ?? ENTITY_TYPE_LABEL[e.type]}</p>
        {p?.summary && <p className="mt-3 max-w-[72ch] text-[14px] leading-relaxed text-ink-soft">{p.summary}</p>}
        <p className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-[13px] text-ink-faint">
          <span>{ENTITY_TYPE_LABEL[e.type]}</span>
          <span>
            {e.aliases} alias{e.aliases === 1 ? "" : "es"}
          </span>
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
          {p?.url && (
            <a href={p.url} target="_blank" rel="noreferrer" className="hover:text-ink hover:underline">
              Source: {SOURCE_LABEL[p.source]}
            </a>
          )}
        </p>
      </div>
    </header>
  );
}
