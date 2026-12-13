import { Avatar } from "./Avatar";
import { Roles } from "./Roles";
import { ENTITY_TYPE_LABEL } from "@/lib/format";
import type { EntityDetail } from "@/lib/types";

const SOURCE_LABEL = { wikipedia: "Wikipedia", coingecko: "CoinGecko", stream: "the live stream", manual: "a manual edit", card: "a speaker card on a video" } as const;

const hostOf = (url: string) => {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** Who or what the page is about, in one compact band above the feed. */
export function EntityHeader({ entity: e }: { entity: EntityDetail }) {
  const p = e.profile;
  return (
    <header className="flex items-center gap-4">
      <Avatar name={e.name} image={e.image} person={e.type === "person"} className="size-14 text-lg" />
      <div className="min-w-0 flex-1">
        <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">{e.name}</h1>
        <Roles roles={p?.roles ?? []} fallback={p?.headline ?? ENTITY_TYPE_LABEL[e.type]} className="mt-1 text-[13px]" />
      </div>
    </header>
  );
}

/** Whether a page has anything for the About column, so pages without a profile give the feed the full width. */
export const hasAbout = (e: EntityDetail) => !!(e.profile?.summary || e.profile?.website || e.xHandle);

/** The side column's profile: summary in full, links, and where it came from. */
export function EntityAbout({ entity: e }: { entity: EntityDetail }) {
  const p = e.profile;
  const links = [
    e.xHandle && { href: `https://x.com/${e.xHandle}`, label: `@${e.xHandle}` },
    p?.website && { href: p.website, label: hostOf(p.website) },
  ].filter((l): l is { href: string; label: string } => !!l);
  return (
    <section className="space-y-3 text-[13px]">
      <h2 className="text-[11px] font-semibold tracking-wider text-ink-faint uppercase">About</h2>
      {p?.summary && <p className="leading-relaxed text-ink-soft">{p.summary}</p>}
      {links.length > 0 && (
        <ul className="space-y-1">
          {links.map((l) => (
            <li key={l.href}>
              <a href={l.href} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                {l.label} ↗
              </a>
            </li>
          ))}
        </ul>
      )}
      {p?.url && (
        <a href={p.url} target="_blank" rel="noreferrer" className="inline-block text-[12px] text-ink-faint hover:text-ink hover:underline">
          Profile from {SOURCE_LABEL[p.source]}
        </a>
      )}
    </section>
  );
}
