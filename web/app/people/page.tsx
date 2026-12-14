import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { Box, PageTabs } from "@/components/Page";
import { FollowButton } from "@/components/Prefs";
import { formatAgo } from "@/lib/format";
import { claimContext, listVoices, type ClaimContext, type Voice } from "@/lib/claims";
import { editable } from "@/lib/profile-edit";

export const dynamic = "force-dynamic";

/** Speaking: people who made claims, most claims first. In the news: people only named in others' claims. */
const TABS = {
  speaking: { label: "Said something", pick: (e: Voice) => e.said > 0, rank: (e: Voice) => e.said },
  news: { label: "Mentioned by others", pick: (e: Voice) => e.said === 0, rank: (e: Voice) => e.about },
} as const;
type TabId = keyof typeof TABS;

function VoiceRow({ person: e, tab, context }: { person: Voice; context?: ClaimContext; tab: TabId }) {
  const role = e.roles[0];
  const subtitle = role ? `${role.title}${role.org ? ` · ${role.org}` : ""}` : e.headline || (context?.topic ? `Latest topic · ${context.topic}` : null);
  const n = TABS[tab].rank(e);
  const href = `/${tab === "speaking" ? "voices" : "people"}/${encodeURIComponent(e.id)}`;
  return (
    <li className="flex gap-3 px-4 py-4 transition-colors hover:bg-surface sm:px-5">
      <Link href={href} className="shrink-0">
        <Avatar name={e.name} image={e.image} className="size-9 text-[12px]" />
      </Link>
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <Link href={href} className="group min-w-0 flex-1">
            <p className="truncate text-[15px] leading-5 font-semibold text-ink group-hover:underline">{e.name}</p>
            {subtitle && <p className="truncate text-[13.5px] text-ink-soft">{subtitle}</p>}
          </Link>
          <FollowButton id={e.id} name={e.name} size="sm" />
        </div>
        <Link href={href} className="mt-1.5 line-clamp-2 text-[15px] leading-[1.5] text-ink">{tab === "news" && <span className="font-medium">About {e.name} · {context?.outlet && `${context.outlet} · `}</span>}{e.latest}</Link>
        <p className="mt-1 text-[13px] text-ink-soft" suppressHydrationWarning>
          {n} statement{n === 1 ? "" : "s"} {tab === "speaking" ? "made" : "about them"} · {formatAgo(e.lastAt, Date.now())}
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
  const context = await claimContext(shown.map(e => e.latestId));
  const tabs = (Object.keys(TABS) as TabId[]).map((id) => {
    const p = new URLSearchParams({ ...(id === "news" && { tab: id }), ...(q && { q }) }).toString();
    return { href: p ? `/people?${p}` : "/people", label: `${TABS[id].label} ${named.filter(TABS[id].pick).length}`, on: id === tab };
  });

  return (
    <div className="min-h-screen bg-white [--accent:#4054db] [--ink:#171923]">
      <div className="mx-auto max-w-[1000px] px-5 py-8 sm:px-10">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-[38px] leading-tight font-semibold tracking-tight">People</h1>
          {editable() && (
            <Link href="/profiles" className="text-[13px] font-medium text-accent hover:underline">
              Edit profiles
            </Link>
          )}
          <form action="/people" role="search" className="relative ml-auto w-full sm:w-[300px]">
            {tab === "news" && <input type="hidden" name="tab" value="news" />}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" className="pointer-events-none absolute top-1/2 left-3 size-[15px] -translate-y-1/2 text-ink-soft" aria-hidden>
              <path d="M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0" />
            </svg>
            <input
              type="search"
              name="q"
              defaultValue={q ?? ""}
              placeholder="Filter people"
              aria-label="Filter people"
              className="h-9 w-full rounded-lg border border-line bg-bg pr-3 pl-9 text-[16px] text-ink sm:text-[14px] placeholder:text-ink-soft focus:border-ink-faint focus:outline-none"
            />
          </form>
        </div>
        <PageTabs tabs={tabs} label="People" />
        {tab === "news" && <p className="mb-4 text-sm text-ink-soft">These people have been mentioned but have no statements yet. Following adds their own future statements to your feed.</p>}
        <Box className="max-w-[920px]">
          {shown.length === 0 ? (
            <p className="py-10 text-center text-[15px] text-ink-soft">{q ? <>No one named “{q}” in this list.{" "}
                <Link className="text-accent hover:underline" href={tab === "news" ? "/people?tab=news" : "/people"}>Clear</Link>{" · "}
                <Link className="text-accent hover:underline" href={`/search?q=${encodeURIComponent(q)}`}>Search all of Fiber →</Link></> : "No one here yet."}</p>
          ) : (
            <ul className="divide-y divide-line">
              {shown.map((e) => (
                <VoiceRow key={e.id} person={e} tab={tab} context={context.get(e.latestId)} />
              ))}
            </ul>
          )}
        </Box>
      </div>
    </div>
  );
}
