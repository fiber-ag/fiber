import Link from "next/link";
import { notFound } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { EntityAbout, hasAbout } from "@/components/EntityHeader";
import { Box, Label, Page, PageTabs } from "@/components/Page";
import { PersonPost } from "@/components/PersonPost";
import { PredictionItem } from "@/components/PredictionList";
import { FollowButton } from "@/components/Prefs";
import { TalkCard } from "@/components/TalkCard";
import { claimsByIds, listClaims, type ClaimView } from "@/lib/claims";
import { groupTalks, reminderHref, talkTopics, type Talk } from "@/lib/posts";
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
    <aside className="space-y-5">
      {topics.length > 0 && (
        <Box className="px-[25px] pt-[25px] pb-5">
          <h2 className="text-[21px] font-semibold tracking-[-0.03em] text-ink">Topics in this talk</h2>
          <ul className="mt-1 divide-y divide-line">
            {topics.map((t) => (
              <li key={t.id} className="py-4 last:pb-0">
                <Link href={`/topics/${encodeURIComponent(t.id)}`} className="group block">
                  <p className="text-[17px] text-ink group-hover:underline">{t.name}</p>
                  <p className="mt-1 line-clamp-2 text-[15px] leading-snug text-ink-soft">{t.quote}</p>
                </Link>
              </li>
            ))}
          </ul>
        </Box>
      )}
      {revisit?.target_time && (
        <Box className="p-[25px]">
          <Label>Prediction to revisit</Label>
          <h2 className="mt-4 mb-2 text-[21px] font-semibold tracking-[-0.03em] text-ink">{monthYear(revisit.target_time)}</h2>
          <Link href={`/claims/${revisit.id}`} className="block text-[16px] leading-[1.55] text-ink-soft hover:text-ink">
            {revisit.statement}
          </Link>
          <a
            href={reminderHref(revisit.target_time, `Revisit ${name}'s prediction`, revisit.statement)}
            download={`fiber-reminder-${revisit.id}.ics`}
            className="mt-4 inline-flex items-center gap-2 rounded-[7px] bg-accent-chip px-[11px] py-[6px] text-[14px] font-semibold text-accent hover:bg-sunk"
          >
            Set reminder
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" className="size-[14px]" aria-hidden>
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

  const query = new URLSearchParams(tab === "about" ? { entity: id } : tab === "predictions" ? { speaker: id, kind: "prediction" } : { speaker: id });
  const [feed, rate, videoPredictions, saved] = await Promise.all([
    tab === "saved" ? null : listClaims({ ...(tab === "about" ? { entity: id } : { speakers: [id] }), kind: tab === "predictions" ? "prediction" : null }),
    tab === "predictions" ? hitRates([id]).then((r) => r.get(id)!) : null,
    tab === "predictions" ? listSpeakerPredictions(id) : [],
    tab === "saved" ? claimsByIds(prefs.saved) : [],
  ]);
  const clips = saved.filter((c) => c.speakers.some((s) => s.entity_id === id));
  const role = roleLine(entity);
  const tabs = [
    { id: "said", label: `Said by ${first}` },
    { id: "about", label: `About ${first}` },
    { id: "predictions", label: "Predictions" },
    { id: "saved", label: "Saved clips" },
  ].map((t) => ({ href: t.id === "said" ? base : `${base}?tab=${t.id}`, label: t.label, on: t.id === tab }));
  const hasRail = !!(talks[0] && talkTopics(talks[0]).length) || !!revisit?.target_time;

  return (
    <Page>
      <header className="flex flex-wrap items-center gap-x-6 gap-y-4">
        <Avatar name={entity.name} image={entity.image} className="size-[72px] text-[22px] sm:size-[92px] sm:text-[26px]" />
        <div className="min-w-[200px] flex-1">
          <h1 className="text-[30px] leading-tight font-semibold tracking-[-0.045em] text-ink sm:text-[36px]">{entity.name}</h1>
          {role && <p className="mt-1.5 text-[17px] leading-snug text-ink-soft sm:text-[19px]">{role}</p>}
        </div>
        <FollowButton id={id} name={entity.name} />
      </header>
      <PageTabs tabs={tabs} label={`${entity.name} sections`} />
      <div className={`grid gap-[26px] ${hasRail ? "lg:grid-cols-[minmax(0,1fr)_316px]" : ""}`}>
        <div className="min-w-0 space-y-6">
          {tab === "said" && talks.map((t) => <TalkCard key={t.id} talk={t} />)}

          {tab === "about" && hasAbout(entity) && (
            <Box className="p-[25px] [&_h2]:text-[12.5px] [&_p]:text-[16px] [&_a]:text-[15px]">
              <EntityAbout entity={entity} />
            </Box>
          )}

          {tab === "predictions" && rate && (
            <Box className="p-[25px]">
              <Label>Track record from talks</Label>
              <p className="mt-3 text-[19px] text-ink">{hitRateLine(rate)}</p>
              <p className="mt-1 text-[14px] text-ink-soft">Video predictions only; a rate shows from {MIN_SETTLED} settled.</p>
              {videoPredictions.length > 0 && (
                <ul className="mt-4 divide-y divide-line overflow-hidden rounded-[10px] border border-line">
                  {videoPredictions.map((p) => (
                    <PredictionItem key={p.claim_id} p={p} showSpeaker={false} />
                  ))}
                </ul>
              )}
            </Box>
          )}

          {feed && (
            <ClaimFeed
              key={query.toString()}
              shown={tab === "said" ? talks.flatMap((talk) => talk.quotes.map((quote) => quote.claim.id)) : []}
              initial={feed.claims}
              cursor={feed.next_cursor}
              query={query.toString()}
              post
              empty={<p className="rounded-[16px] border border-line bg-bg px-6 py-14 text-center text-[16px] text-ink-soft">Nothing on record here yet.</p>}
            />
          )}

          {tab === "saved" &&
            (clips.length ? (
              <div className="divide-y divide-line rounded-[16px] border border-line bg-bg">
                {clips.map((c) => (
                  <PersonPost key={c.id} claim={c} about={[id]} />
                ))}
              </div>
            ) : (
              <p className="rounded-[16px] border border-line bg-bg px-6 py-14 text-center text-[16px] text-ink-soft">
                Save a quote or claim from {first} with the bookmark and it shows here.
              </p>
            ))}
        </div>
        {hasRail && <Rail name={entity.name} talk={talks[0] ?? null} revisit={revisit} />}
      </div>
    </Page>
  );
}
