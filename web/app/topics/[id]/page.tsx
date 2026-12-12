import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Box, Label, Menu, OutLink, Page, PageTabs, withParam } from "@/components/Page";
import { TrackButton } from "@/components/Prefs";
import { TalkCard } from "@/components/TalkCard";
import { listClaims, type ClaimView } from "@/lib/claims";
import { ENTITY_TYPE_LABEL, formatClock, idType, withStart } from "@/lib/format";
import { listTopics } from "@/lib/people";
import { groupTalks, kindLabel, outletsOf, parseDays, talkEvidence, WINDOWS } from "@/lib/posts";
import { getEntity } from "@/lib/queries";
import { parseSourceGroup, SOURCE_GROUP_LABEL, SOURCE_GROUPS } from "@/lib/sources";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;
const one = (sp: Params, k: string) => (Array.isArray(sp[k]) ? sp[k][0] : sp[k]) ?? null;

const TABS = [
  { id: null, label: "Compare people" },
  { id: "latest", label: "Latest mentions" },
  { id: "talks", label: "Talks and interviews" },
] as const;

const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** Each person's latest claim on the topic, newest first: one card per person so views sit side by side. */
function latestPerPerson(claims: ClaimView[]) {
  const seen = new Set<string>();
  return claims.flatMap((claim) => claim.speakers.flatMap((who) => {
    if (!who.entity_id || idType(who.entity_id) !== "person" || seen.has(who.entity_id)) return [];
    seen.add(who.entity_id);
    return [{ claim, who: { ...who, entity_id: who.entity_id } }];
  }));
}

function CompareCard({ claim: c, who }: ReturnType<typeof latestPerPerson>[number]) {
  const talk = talkEvidence(c);
  const outlets = outletsOf(c);
  const source = talk
    ? { href: talk.t0 === null ? talk.episode.url : withStart(talk.episode.url, talk.t0), label: `${talk.episode.url.includes("youtube.") ? "YouTube" : "Stream"}${talk.t0 === null ? "" : ` · ${formatClock(talk.t0)}`}` }
    : outlets[0] && { href: outlets[0].url, label: outlets.length > 1 ? `${outlets[0].name} + ${outlets.length - 1} report${outlets.length === 2 ? "" : "s"}` : outlets[0].name };
  return (
    <Box className="flex min-h-[300px] flex-col p-[25px]">
      <Link href={`/people/${encodeURIComponent(who.entity_id)}`} className="group flex items-center gap-3.5">
        <Avatar name={who.name} image={who.image} className="size-[50px] text-[15px]" />
        <div className="min-w-0">
          <p className="truncate text-[18px] font-semibold text-ink group-hover:underline">{who.name}</p>
          <p className="text-[15px] text-ink-soft">{shortDate(c.first_said_at)}</p>
        </div>
      </Link>
      <Label className="mt-7">{talk?.quote ? "Direct quote" : kindLabel(c)}</Label>
      <Link href={`/claims/${c.id}`} className="mt-3 mb-5 block text-[17px] leading-[1.48] text-ink-soft hover:text-ink">
        {talk?.quote ? `“${talk.quote}”` : c.statement}
      </Link>
      {source && (
        <div className="mt-auto border-t border-line pt-4">
          <OutLink href={source.href}>{source.label}</OutLink>
        </div>
      )}
    </Box>
  );
}

/** A topic: how the people discussing it compare, the latest mentions, the talks that covered it, and what it comes up with. */
export default async function TopicPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  const id = decodeURIComponent((await params).id);
  const entity = await getEntity(id);
  if (!entity) notFound();
  if (entity.type === "person") redirect(`/people/${encodeURIComponent(id)}`);
  const sp = await searchParams;
  const rawTab = one(sp, "tab");
  const tab = rawTab === "latest" || rawTab === "talks" ? rawTab : null;
  const q = one(sp, "q")?.trim().slice(0, 200) || null;
  const source = parseSourceGroup(one(sp, "source"));
  const days = parseDays(one(sp, "days"));
  const base = `/topics/${encodeURIComponent(id)}`;
  const here = { tab, q, source, days: days === 30 ? null : String(days) };
  const filters = { entity: id, q, source, days: days || null };

  const feedParams = new URLSearchParams({ entity: id, ...(q && { q }), ...(source && { source }), ...(days && { days: String(days) }) });
  const [stats, related, compare, latest, talkFeed] = await Promise.all([
    listTopics({ ids: [id], days: days || null, limit: 1 }),
    listTopics({ relatedTo: id, days: days || null, limit: 6 }),
    tab === null ? listClaims({ ...filters, latestByPerson: true, limit: 200 }) : null,
    tab === "latest" ? listClaims(filters) : null,
    tab === "talks" ? listClaims({ ...filters, kind: "talk", limit: 200 }) : null,
  ]);
  const s = stats[0];
  const window = WINDOWS.find((w) => w.days === days)!.label.toLowerCase();
  const cards = compare ? latestPerPerson(compare.claims) : [];
  const talks = talkFeed ? groupTalks(talkFeed.claims) : [];
  const empty = (
    <p className="rounded-[16px] border border-line bg-bg px-6 py-14 text-center text-[16px] text-ink-soft">
      Nobody on record {q ? `said “${q}” about ${entity.name}` : `talked about ${entity.name}`} {days ? `in the ${window}` : "yet"}.{" "}
      {days !== 0 && (
        <Link href={withParam(base, here, "days", "0")} className="font-medium text-accent hover:underline">See all time</Link>
      )}
    </p>
  );

  return (
    <Page>
      <div className="flex items-center gap-4">
        <Label>
          <Link href="/topics" className="hover:text-ink">Topics</Link>
          <span className="mx-3">/</span>
          {ENTITY_TYPE_LABEL[entity.type]}
        </Label>
        <span className="ml-auto">
          <TrackButton id={id} name={entity.name} />
        </span>
      </div>
      <h1 className="mt-3 text-[34px] leading-tight font-semibold tracking-[-0.045em] text-ink sm:text-[43px]">{entity.name}</h1>
      <p className="mt-2.5 text-[17px] text-ink-soft sm:text-[19px]">
        {entity.profile?.headline && <span>{entity.profile.headline}. </span>}
        {s ? `${s.people} ${s.people === 1 ? "person" : "people"} on record, ${s.claims} claim${s.claims === 1 ? "" : "s"}, ${days ? `in the ${window}` : "all time"}.` : `No one on record ${days ? `in the ${window}` : "yet"}.`}
      </p>
      <PageTabs label={`${entity.name} views`} tabs={TABS.map((t) => ({ href: withParam(base, here, "tab", t.id), label: t.label, on: t.id === tab }))} />

      <div className="mb-5 flex flex-wrap items-center gap-x-6 gap-y-3">
        <form action={base} role="search" className="relative w-full sm:w-[340px]">
          {tab && <input type="hidden" name="tab" value={tab} />}
          {source && <input type="hidden" name="source" value={source} />}
          {here.days && <input type="hidden" name="days" value={here.days} />}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" className="pointer-events-none absolute top-1/2 left-4 size-[18px] -translate-y-1/2 text-ink-soft" aria-hidden>
            <path d="M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0" />
          </svg>
          <input
            type="search"
            name="q"
            defaultValue={q ?? ""}
            placeholder="Search in this topic"
            aria-label="Search in this topic"
            className="h-11 w-full rounded-[10px] bg-bg pr-4 pl-11 text-[16px] text-ink placeholder:text-ink-soft focus:ring-1 focus:ring-line focus:outline-none"
          />
        </form>
        <div className="ml-auto flex items-center gap-6">
          <Menu
            label="Sources"
            items={[null, ...SOURCE_GROUPS].map((g) => ({ href: withParam(base, here, "source", g), label: g ? SOURCE_GROUP_LABEL[g] : "All sources", on: g === source }))}
          />
          <Menu label="Window" items={WINDOWS.map((w) => ({ href: withParam(base, here, "days", w.days === 30 ? null : String(w.days)), label: w.label, on: w.days === days }))} />
        </div>
      </div>

      {tab === null &&
        (cards.length ? (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {cards.map(({ claim, who }) => (
              <CompareCard key={who.entity_id} claim={claim} who={who} />
            ))}
          </div>
        ) : (
          empty
        ))}
      {latest && <ClaimFeed key={feedParams.toString()} initial={latest.claims} cursor={latest.next_cursor} query={feedParams.toString()} post empty={empty} />}
      {talkFeed && (talks.length ? <div className="space-y-6">{talks.map((t) => <TalkCard key={t.id} talk={t} showSpeaker />)}</div> : empty)}

      {related.length > 0 && (
        <section className="mt-9">
          <h2 className="mb-4 text-[23px] font-semibold tracking-[-0.03em] text-ink">Related topics</h2>
          <Box>
            <ul className="divide-y divide-line">
              {related.map((r) => (
                <li key={r.id}>
                  <Link href={`/topics/${encodeURIComponent(r.id)}`} className="flex items-center gap-4 px-[25px] py-5 hover:bg-surface">
                    <span className="min-w-0 flex-1 truncate text-[17px] text-ink">{r.name}</span>
                    <span className="hidden min-w-0 truncate text-[15px] text-ink-soft sm:inline">{r.voices.map((v) => v.name).join("  ·  ")}</span>
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" className="size-[12px] shrink-0 text-ink-soft" aria-hidden>
                      <path d="M5 11l6-6M6 5h5v5" />
                    </svg>
                  </Link>
                </li>
              ))}
            </ul>
          </Box>
        </section>
      )}
    </Page>
  );
}
