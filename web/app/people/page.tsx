import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { Box, Page, PageTabs, PageTitle } from "@/components/Page";
import { FollowButton } from "@/components/Prefs";
import { formatAgo } from "@/lib/format";
import { listVoices, type Voice } from "@/lib/claims";
import { editable } from "@/lib/profile-edit";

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
  const href = `/people/${encodeURIComponent(e.id)}`;
  return (
    <li className="flex gap-4 px-5 py-5 transition-colors hover:bg-surface sm:px-[26px]">
      <Link href={href} className="shrink-0">
        <Avatar name={e.name} image={e.image} className="size-[49px] text-[15px]" />
      </Link>
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-3">
          <Link href={href} className="group min-w-0 flex-1">
            <p className="truncate text-[18px] leading-6 font-semibold text-ink group-hover:underline">{e.name}</p>
            {subtitle && <p className="truncate text-[15px] text-ink-soft">{subtitle}</p>}
          </Link>
          <FollowButton id={e.id} name={e.name} size="sm" />
        </div>
        <Link href={href} className="mt-2 line-clamp-2 block text-[16px] leading-[1.48] text-ink">{e.latest}</Link>
        <p className="mt-1.5 text-[14px] text-ink-soft" suppressHydrationWarning>
          {n} claim{n === 1 ? "" : "s"} {tab === "speaking" ? "made" : "about them"} · {formatAgo(e.lastAt, Date.now())}
        </p>
      </div>
    </li>
  );
}

/** People: everyone who made a claim, ranked by how much they say, to follow from the list or find by name. */
export default async function PeoplePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const tab: TabId = sp.tab === "news" ? "news" : "speaking";
  const rawQ = Array.isArray(sp.q) ? sp.q[0] : sp.q;
  const q = rawQ?.trim().slice(0, 100) || null;
  const people = await listVoices(["person"]);
  const { pick, rank } = TABS[tab];
  const named = q ? people.filter((p) => p.name.toLowerCase().includes(q.toLowerCase())) : people;
  const shown = named.filter(pick).sort((a, b) => rank(b) - rank(a) || Date.parse(b.lastAt) - Date.parse(a.lastAt));
  const tabs = (Object.keys(TABS) as TabId[]).map((id) => {
    const p = new URLSearchParams({ ...(id === "news" && { tab: id }), ...(q && { q }) }).toString();
    return { href: p ? `/people?${p}` : "/people", label: `${TABS[id].label} ${named.filter(TABS[id].pick).length}`, on: id === tab };
  });

  return (
    <Page>
      <div className="flex flex-wrap items-center gap-4">
        <PageTitle>People</PageTitle>
        {editable() && (
          <Link href="/profiles" className="text-[14px] font-medium text-accent hover:underline">
            Edit profiles
          </Link>
        )}
        <form action="/people" role="search" className="relative ml-auto w-full sm:w-[340px]">
          {tab === "news" && <input type="hidden" name="tab" value="news" />}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" className="pointer-events-none absolute top-1/2 left-4 size-[18px] -translate-y-1/2 text-ink-soft" aria-hidden>
            <path d="M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0" />
          </svg>
          <input
            type="search"
            name="q"
            defaultValue={q ?? ""}
            placeholder="Find a person"
            aria-label="Find a person"
            className="h-11 w-full rounded-[10px] border border-line bg-bg pr-4 pl-11 text-[16px] text-ink placeholder:text-ink-soft focus:border-ink-faint focus:outline-none"
          />
        </form>
      </div>
      <PageTabs tabs={tabs} label="People" />
      <Box className="max-w-[860px]">
        {shown.length === 0 ? (
          <p className="py-16 text-center text-[16px] text-ink-soft">{q ? `No one named “${q}” here.` : "No one here yet."}</p>
        ) : (
          <ul className="divide-y divide-line">
            {shown.map((e) => (
              <VoiceRow key={e.id} person={e} tab={tab} />
            ))}
          </ul>
        )}
      </Box>
    </Page>
  );
}
