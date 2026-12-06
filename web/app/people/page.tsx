import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { Column, ColumnTitle, Panel, Tabs } from "@/components/Column";
import { PageRail } from "@/components/Rail";
import { marketBoard } from "@/lib/coingecko";
import { entityHref, formatAgo } from "@/lib/format";
import { listVoices, type Voice } from "@/lib/claims";
import { editable } from "@/lib/profile-edit";
import { signalsInWindow } from "@/lib/queries";

export const dynamic = "force-dynamic";

/** Speaking: people who made claims, most claims first. In the news: people only named in others' claims. */
const TABS = {
  speaking: { label: "Speaking", pick: (e: Voice) => e.said > 0, rank: (e: Voice) => e.said },
  news: { label: "In the news", pick: (e: Voice) => e.said === 0, rank: (e: Voice) => e.about },
} as const;
type TabId = keyof typeof TABS;

function VoiceRow({ person: e, tab }: { person: Voice; tab: TabId }) {
  const role = e.roles[0];
  const subtitle = role ? `${role.title}${role.org ? ` · ${role.org}` : ""}` : e.headline;
  const n = TABS[tab].rank(e);
  return (
    <li>
      <Link href={entityHref({ id: e.id, type: "person" })} className="flex gap-3 px-4 py-3 transition-colors hover:bg-surface">
        <Avatar name={e.name} image={e.image} className="size-12 text-[15px]" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] leading-5 font-semibold text-ink">{e.name}</p>
          {subtitle && <p className="truncate text-[14px] text-ink-faint">{subtitle}</p>}
          <p className="mt-1 line-clamp-2 text-[15px] leading-snug text-ink">{e.latest}</p>
          <p className="mt-1 text-[13px] text-ink-faint" suppressHydrationWarning>
            {n} claim{n === 1 ? "" : "s"} {tab === "speaking" ? "made" : "about them"} · {formatAgo(e.lastAt, Date.now())}
          </p>
        </div>
      </Link>
    </li>
  );
}

/** Who is talking: everyone who made a claim, ranked by how much they say, like X's "Who to follow". */
export default async function VoicesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).tab;
  const tab: TabId = raw === "news" ? "news" : "speaking";
  const [people, day, board] = await Promise.all([listVoices(["person"]), signalsInWindow(), marketBoard().catch(() => [])]);
  const { pick, rank } = TABS[tab];
  const shown = people.filter(pick).sort((a, b) => rank(b) - rank(a) || Date.parse(b.lastAt) - Date.parse(a.lastAt));
  const tabs = (Object.keys(TABS) as TabId[]).map((id) => ({
    href: id === "speaking" ? "/people" : `/people?tab=${id}`,
    label: `${TABS[id].label} ${people.filter(TABS[id].pick).length}`,
    on: id === tab,
  }));

  return (
    <Column
      header={
        <>
          <div className="flex items-center justify-between gap-3">
            <ColumnTitle>Voices</ColumnTitle>
            {editable() && (
              <Link href="/profiles" className="text-[13px] font-medium text-accent hover:underline">
                Edit profiles
              </Link>
            )}
          </div>
          <Tabs tabs={tabs} label="Voices" />
        </>
      }
      rail={<PageRail claims={day} board={board} />}
    >
      <Panel>
        {shown.length === 0 ? (
          <p className="py-16 text-center text-ink-soft">No one here yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {shown.map((e) => (
              <VoiceRow key={e.id} person={e} tab={tab} />
            ))}
          </ul>
        )}
      </Panel>
    </Column>
  );
}
