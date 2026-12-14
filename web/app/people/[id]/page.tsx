import Link from "next/link";
import { notFound } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { EntityAbout, hasAbout } from "@/components/EntityHeader";
import { Box, Empty, Label, Page, PageTabs, PageTitle, SPLIT, SubTitle } from "@/components/Page";
import { PersonPost } from "@/components/PersonPost";
import { PredictionItem } from "@/components/PredictionList";
import { FollowButton } from "@/components/Prefs";
import { TalkCard } from "@/components/TalkCard";
import { claimsByIds, listClaims, type ClaimView } from "@/lib/claims";
import { groupTalks, reminderHref, talkTopics, topicsOf, type Talk } from "@/lib/posts";
import { hitRateLine, hitRates, listSpeakerPredictions, MIN_SETTLED } from "@/lib/predictions";
import { readPrefs } from "@/lib/prefs-server";
import { getEntity } from "@/lib/queries";
import type { EntityDetail } from "@/lib/types";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const TAB_IDS = ["said", "about", "predictions", "saved"] as const;
type TabId = (typeof TAB_IDS)[number];

const roleLine = (e: EntityDetail) =>
  e.profile?.roles.length ? e.profile.roles.map((r) => (r.org ? `${r.title} of ${r.org}` : r.title)).join(" · ") : (e.profile?.headline ?? null);

const monthYear = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

/** The rail beside the latest talk: what it covered, then the soonest open prediction with a calendar reminder. */
function Rail({ name, talk, revisit }: { name: string; talk: Talk | null; revisit: ClaimView | null }) {
  const topics = talk ? talkTopics(talk).slice(0, 5) : [];
  return (
    <aside className="space-y-4">
      {topics.length > 0 && (
        <Box className="px-5 pt-4 pb-4">
          <SubTitle>Topics in this talk</SubTitle>
          <ul className="mt-1 divide-y divide-line">
            {topics.map((t) => (
              <li key={t.id} className="py-3 last:pb-0">
                <Link href={`/topics/${encodeURIComponent(t.id)}`} className="group block">
                  <p className="text-[14.5px] font-medium text-ink group-hover:underline">{t.name}</p>
                  <p className="mt-0.5 line-clamp-2 text-[13.5px] leading-snug text-ink-soft">{t.quote}</p>
                </Link>
              </li>
            ))}
          </ul>
        </Box>
      )}
      {revisit?.target_time && (
        <Box className="p-5">
          <Label>Prediction to revisit</Label>
          <h2 className="mt-3 mb-1.5 text-[17px] font-medium tracking-[-0.01em] text-ink">{monthYear(revisit.target_time)}</h2>
          <Link href={`/claims/${revisit.id}`} className="block text-[14.5px] leading-[1.55] text-ink-soft hover:text-ink">
            {revisit.statement}
          </Link>
          <a
            href={reminderHref(revisit.target_time, `Revisit ${name}'s prediction`, revisit.statement)}
            download={`fiber-reminder-${revisit.id}.ics`}
            className="mt-3 inline-flex h-7 items-center gap-1.5 rounded-lg bg-accent-chip px-2.5 text-[13px] font-medium text-accent hover:bg-sunk"
          >
            Add to calendar
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" className="size-[13px]" aria-hidden>
              <path d="M12 5v14M5 12h14" />
            </svg>
          </a>
        </Box>
      )}
    </aside>
  );
}

/** A person: what they said (talk quotes grouped per recording, then every claim), what was said about them, their predictions and the clips the reader saved. */
export default async function PersonPage({ params, searchParams }: Props) {
  const id = decodeURIComponent((await params).id);
  const entity = await getEntity(id);
  if (!entity || entity.type !== "person") notFound();
  const raw = (await searchParams).tab;
  const tab: TabId = TAB_IDS.includes(raw as TabId) ? (raw as TabId) : "said";
  const first = entity.name.split(/\s+/)[0];
  const base = `/people/${encodeURIComponent(id)}`;
  const today = new Date().toISOString().slice(0, 10);

  const [prefs, talkFeed, predictionFeed] = await Promise.all([
    readPrefs(),
    listClaims({ speakers: [id], kind: "talk", limit: 200 }),
    listClaims({ speakers: [id], kind: "prediction", limit: 200 }),
  ]);
  const talks = groupTalks(talkFeed.claims);
  const revisit =
    predictionFeed.claims.filter((c) => c.target_time && c.target_time >= today).sort((a, b) => a.target_time!.localeCompare(b.target_time!))[0] ?? null;

  const query = new URLSearchParams(tab === "about" ? { entity: id, excludeSpeaker: id } : tab === "predictions" ? { speaker: id, kind: "prediction" } : { speaker: id });
  const [feed, rate, predictions, saved] = await Promise.all([
    tab === "saved" ? null : listClaims({ ...(tab === "about" ? { entity: id, excludeSpeaker: id } : { speakers: [id] }), kind: tab === "predictions" ? "prediction" : null }),
    tab === "predictions" ? hitRates([id]).then((r) => r.get(id)!) : null,
    tab === "predictions" ? listSpeakerPredictions(id) : [],
    tab === "saved" ? claimsByIds(prefs.saved) : [],
  ]);
  const clips = saved.filter((c) => c.speakers.some((s) => s.entity_id === id));
  const role = roleLine(entity);
  const subjects = tab === "said" ? (feed?.claims ?? []).flatMap(topicsOf) : [];
  const recurring = [...Map.groupBy(subjects, t => t.id).values()]
    .filter(group => group.length > 1).sort((a, b) => b.length - a.length).slice(0, 3).map(group => group[0]);
  const tabs = [
    { id: "said", label: "Statements" },
    { id: "about", label: "About" },
    { id: "predictions", label: "Predictions" },
    { id: "saved", label: `Saved from ${first}` },
  ].map((t) => ({ href: t.id === "said" ? base : `${base}?tab=${t.id}`, label: t.label, on: t.id === tab }));
  const hasRail = !!(talks[0] && talkTopics(talks[0]).length) || !!revisit?.target_time;

  return (
    <Page>
      <header className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <Avatar name={entity.name} image={entity.image} className="size-14 text-[18px] sm:size-16 sm:text-[20px]" />
        <div className="min-w-[200px] flex-1">
          <PageTitle>{entity.name}</PageTitle>
          {recurring.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-x-3 text-sm text-ink-soft">
              Recent topics
              {recurring.map(t => <Link className="text-accent hover:underline" key={t.id} href={`/topics/${encodeURIComponent(t.id)}`}>{t.name}</Link>)}
            </div>
          )}
          {role && <p className="mt-1 text-[15px] leading-snug text-ink-soft">{role}</p>}
        </div>
        <Link href={`/voices/${encodeURIComponent(id)}`} className="font-medium text-accent hover:underline">View timeline →</Link>
        <FollowButton id={id} name={entity.name} />
      </header>
      <PageTabs tabs={tabs} label={`${entity.name} sections`} />
      <div className={hasRail ? SPLIT : "grid max-w-[960px] gap-6"}>
        <div className="min-w-0 space-y-4">
          {tab === "said" && talks.map((t) => <TalkCard key={t.id} talk={t} />)}

          {tab === "about" && hasAbout(entity) && (
            <Box className="p-5 [&_h2]:text-[11.5px] [&_p]:text-[15px] [&_a]:text-[14px]">
              <EntityAbout entity={entity} />
            </Box>
          )}

          {tab === "predictions" && rate && (
            <Box className="p-5">
              <Label>Prediction record</Label>
              <p className="mt-2 text-[16px] text-ink">{hitRateLine(rate)}</p>
              <p className="mt-1 text-[13px] text-ink-soft">Eligible forecasts from talks, X and articles count. Accuracy appears after {MIN_SETTLED} confirmed or disproved results.</p>
              {predictions.length > 0 && (
                <ul className="mt-3 divide-y divide-line overflow-hidden rounded-lg border border-line">
                  {predictions.map((p) => (
                    <PredictionItem key={p.claim_id} p={p} showSpeaker={false} />
                  ))}
                </ul>
              )}
            </Box>
          )}

          {tab === "about" && <SubTitle>What others said about {first}</SubTitle>}
          {feed && (
            <ClaimFeed
              key={query.toString()}
              layout={tab === "said" ? "profile" : "list"}
              shown={tab === "said" ? talks.flatMap((talk) => talk.quotes.map((quote) => quote.claim.id)) : predictions.map(p => p.claim_id)}
              initial={feed.claims}
              cursor={feed.next_cursor}
              query={query.toString()}
              post
              empty={<Empty>{tab === "about" ? "No separate mentions by other people yet." : "Nothing on record here yet."} <Link href="/people" className="text-accent hover:underline">Find people →</Link></Empty>}
            />
          )}

          {tab === "saved" &&
            (clips.length ? (
              <div className="divide-y divide-line rounded-xl border border-line bg-bg">
                {clips.map((c) => (
                  <PersonPost key={c.id} claim={c} about={[id]} saved />
                ))}
              </div>
            ) : (
              <Empty>Save a statement or recording from {first} to find it here. <Link href={base} className="text-accent hover:underline">Latest statements →</Link></Empty>
            ))}
        </div>
        {hasRail && <Rail name={entity.name} talk={talks[0] ?? null} revisit={revisit} />}
      </div>
    </Page>
  );
}
