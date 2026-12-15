import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { Box, Empty, Label, Menu, OutLink, Page, PageTabs, SPLIT, SubTitle, withParam } from "@/components/Page";
import { PersonPost } from "@/components/PersonPost";
import { PostTime } from "@/components/PostTime";
import { TalkCard } from "@/components/TalkCard";
import { listClaims, parseClaimQuery, type ClaimView } from "@/lib/claims";
import { groupMentions } from "@/lib/discovery";
import { ENTITY_TYPE_LABEL, formatClock, withoutSpeaker, withStart } from "@/lib/format";
import { comparisonStories, listTopics } from "@/lib/people";
import { groupTalks, kindLabel, outletsOf, parseDays, talkEvidence, WINDOWS } from "@/lib/posts";
import { getEntity } from "@/lib/queries";
import { listStories } from "@/lib/stories";
import { parseSourceGroup, SOURCE_GROUP_LABEL, SOURCE_GROUPS } from "@/lib/sources";
import { ComparePeople } from "./ComparePeople";
import { CompanyDetail, companyTab } from "./CompanyDetail";
import { MintInspector } from "@/app/solana/MintInspector";
import { ClaimFeed } from "@/components/ClaimFeed";
import { CoinGeckoCredit } from "@/components/CoinGeckoCredit";
import { EntityChart } from "@/components/EntityChart";
import { EntityAbout, EntityHeader, hasAbout } from "@/components/EntityHeader";
import { LiveChart } from "@/components/LiveChart";
import { MarketSnapshot } from "@/components/MarketSnapshot";
import { TreasurySplit } from "@/components/TreasurySplit";
import { activity, stockListings, topVoices } from "@/lib/company-markets";
import { pool } from "@/lib/db";
import { parseFilter } from "@/lib/filters";
import { solanaMint } from "@/lib/market-assets";
import { listSignals } from "@/lib/queries";
import { getTreasurySplits } from "@/lib/treasury";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;
const one = (sp: Params, k: string) => (Array.isArray(sp[k]) ? sp[k][0] : sp[k]) ?? null;
const link = "text-[14px] font-medium text-accent hover:underline";
const FILTERS = ["q", "story", "source", "days", "after", "older", "mentions"];

function compareEntry(c: ClaimView) {
  const speaker = c.speakers[0];
  const talk = talkEvidence(c);
  const outlet = outletsOf(c)[0];
  const source = talk
    ? { url: talk.t0 === null ? talk.episode.url : withStart(talk.episode.url, talk.t0), name: talk.t0 === null ? "Watch" : `Watch at ${formatClock(talk.t0)}` }
    : outlet;
  return {
    id: speaker.entity_id!,
    name: speaker.name,
    content: (
      <>
        <Link href={`/people/${encodeURIComponent(speaker.entity_id!)}`} className="group flex items-center gap-3 pr-12">
          <Avatar name={speaker.name} image={speaker.image} className="size-9 text-[11px]" />
          <div className="min-w-0">
            <p className="truncate font-medium text-ink group-hover:underline">{speaker.name}</p>
            {speaker.headline && <p className="truncate text-[13px] text-ink-soft" data-speaker-headline>{speaker.headline}</p>}
          </div>
        </Link>
        <Link href={`/claims/${c.id}`} className="mt-3 block text-[15px] leading-relaxed text-ink hover:text-accent">
          {withoutSpeaker(c.statement, speaker.name)}
        </Link>
        <div className="mt-auto flex flex-wrap items-baseline justify-between gap-2 pt-3 text-[13px] text-ink-soft">
          <span>{kindLabel(c)} · <PostTime at={c.first_said_at} /></span>
          {source && <OutLink href={source.url} className="text-[13px]">{source.name}</OutLink>}
        </div>
      </>
    ),
  };
}

export default async function TopicPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  const id = decodeURIComponent((await params).id);
  const [entity, listings, sp] = await Promise.all([getEntity(id), stockListings(), searchParams]);
  if (!entity) notFound();
  if (entity.type === "person") redirect(`/people/${encodeURIComponent(id)}`);
  // A company's stock tokens, or the asset's own Solana mint.
  const tokens = listings.filter((t) => t.company === id);
  const own = entity.type === "asset" && !tokens.length ? await solanaMint(pool, id) : null;
  const mints = own ? [{ mint: own, symbol: entity.symbol ?? entity.name }] : tokens;
  const company = entity.type === "org" || tokens.length > 0;
  const home = company || entity.symbol || mints.length ? "claims" : "latest";
  const rawTab = one(sp, "tab");
  if (company) {
    const view = companyTab(rawTab, { mint: !!one(sp, "mint"), filtered: FILTERS.some((k) => one(sp, k)), tokens: tokens.length > 0 });
    if (view) return <CompanyDetail entity={entity} tokens={tokens} tab={view} mint={one(sp, "mint")} kind={one(sp, "kind")} />;
  }
  const tab =
    rawTab === "compare" || rawTab === "latest" || rawTab === "talks" || rawTab === "opinions" ? rawTab
    : mints.length && (rawTab === "solana" || (!rawTab && one(sp, "mint"))) ? "solana"
    // A link that carries only a filter wants the filtered feed.
    : !rawTab && FILTERS.some((k) => one(sp, k)) ? "latest"
    : home;
  const tabParam = (t: string) => (t === home ? null : t);
  const token = mints.find((t) => t.mint === one(sp, "mint")) ?? mints[0];
  const q = one(sp, "q")?.trim().slice(0, 200) || null;
  const source = parseSourceGroup(one(sp, "source"));
  const days = parseDays(one(sp, "days"));
  const base = `/topics/${encodeURIComponent(id)}`;
  const filters = { entity: id, q, source, days: days || null };
  const cursor = one(sp, "after");
  const requested = one(sp, "story");
  const allMentions = tab === "latest" && one(sp, "mentions") === "all";
  const feeds = tab === "compare" || tab === "latest" || tab === "talks";
  const feedQuery = new URLSearchParams({ entity: id });
  if (tab === "opinions") feedQuery.set("kind", "opinion");
  const [stories, stats, related, choices, latest, talkFeed] = await Promise.all([
    feeds ? listStories({ list: "topic", topic: id, limit: 5, cursor: one(sp, "older") }) : { stories: [], next: null },
    feeds ? listTopics({ ids: [id], days: days || null, limit: 1 }) : [],
    feeds ? listTopics({ relatedTo: id, days: days || null, limit: 6 }) : [],
    tab === "compare" ? comparisonStories(id, days) : [],
    tab === "latest" ? listClaims({ ...filters, cursor, limit: 30 }) : null,
    tab === "talks" ? listClaims({ ...filters, cursor, kind: "talk", limit: 100 }) : null,
  ]);
  const story = requested ? choices.find((option) => option.id === requested) : !q && !source ? choices[0] : undefined;
  const [splits, pins, feed, prices, voices] = tab === "claims" || tab === "opinions" ? await Promise.all([
    getTreasurySplits(id),
    !company && entity.symbol && tab === "claims" ? listSignals(parseFilter(sp), { entity: id }) : [],
    listClaims(parseClaimQuery(feedQuery)),
    activity(tokens),
    topVoices(id),
  ]) : [[], [], null, null, []];
  const compare = tab === "compare" ? await listClaims({ ...filters, story: story?.id, latestByPerson: true, limit: 200, cursor }) : null;
  const here = { tab: tabParam(tab), q, source, days: days === 30 ? null : String(days), mentions: allMentions ? "all" : null };
  const scoped = { ...here, story: tab === "compare" ? story?.id ?? "all" : null };
  const s = stats[0];
  const window = WINDOWS.find((w) => w.days === days)!.label.toLowerCase();
  const talks = talkFeed ? groupTalks(talkFeed.claims) : [];
  const next = (latest ?? talkFeed ?? compare)?.next_cursor;
  const empty = (
    <Empty>
      No {tab === "talks" ? "recorded talks" : tab === "latest" ? "mentions" : "individual statements"} {q && <>matching “{q}” </>}about {entity.name}
      {story && <> in “{story.title}”</>}{source && <> from {SOURCE_GROUP_LABEL[source]}</>}{days ? ` in the ${window}` : ""}.
      <span className="mt-3 flex flex-wrap justify-center gap-x-4 gap-y-2">
        {q && <Link href={withParam(base, scoped, "q", null)} className={link}>Clear search</Link>}
        {source && <Link href={withParam(base, scoped, "source", null)} className={link}>Clear source</Link>}
        {days !== 0 && <Link href={withParam(base, scoped, "days", "0")} className={link}>Reset dates</Link>}
        {story && <Link href={withParam(base, here, "story", "all")} className={link}>All stories</Link>}
        <Link href={tab === "latest" ? "/topics" : `${base}?tab=latest&days=0`} className={link}>{tab === "latest" ? "Explore stories" : "See all mentions"}</Link>
      </span>
    </Empty>
  );
  return (
    <Page>
      <Label><Link href="/solana" className="hover:text-ink">Companies</Link>　/　{ENTITY_TYPE_LABEL[entity.type]}</Label>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <EntityHeader entity={{ ...entity, image: entity.image ?? tokens.find((t) => t.image)?.image ?? null }} />
        {!feeds && (entity.symbol || token) && <CoinGeckoCredit />}
      </div>
      {feeds && (
        <p className="mt-3 text-[14px] text-ink-soft">
          {s ? <>
            {s.people} {s.people === 1 ? "person" : "people"}{" · "}{s.claims} statement{s.claims === 1 ? "" : "s"} · {window}
          </> : `No speakers on record ${days ? "in the " + window : "yet"}`}
        </p>
      )}

      <PageTabs label={`${entity.name} views`} tabs={[
        ...(home === "claims" ? [
          { href: base, label: company ? "Overview" : "All claims", on: tab === "claims" },
          { href: `${base}?tab=${company ? "claims" : "opinions"}`, label: company ? "Claims" : "Opinions", on: tab === "opinions" },
        ] : []),
        ...(!company || tab === "latest" ? [{ href: withParam(base, { q, source, days: here.days }, "tab", tabParam("latest")), label: company ? "Search" : "Latest", on: tab === "latest" }] : []),
        // No tab of its own: only the Opposing Views card links here.
        ...(tab === "compare" ? [{ href: withParam(base, here, "tab", "compare"), label: "Compare", on: true }] : []),
        ...(token ? [{ href: `${base}?tab=solana&mint=${token.mint}`, label: "Solana activity", on: tab === "solana" }] : []),
      ]} />
      {feed && (
        <div className="space-y-5">
          {!company && entity.symbol && tab === "claims" && <EntityChart symbol={entity.symbol} logo={entity.image} claims={pins} />}
          {/* A reading column for claims, with the profile and market snapshot in a narrow column beside it. */}
          <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_300px]">
            <div className="min-w-0 space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SubTitle>{tab === "opinions" ? "Opinions" : "Claims"} about {entity.name}</SubTitle>
                <Link href={`${base}?tab=latest`} className={link}>Search statements →</Link>
              </div>
              {splits.length > 0 && <div id="sol-treasury" className="scroll-mt-36"><TreasurySplit splits={splits} /></div>}
              <ClaimFeed key={feedQuery.toString()} initial={feed.claims} cursor={feed.next_cursor} query={feedQuery.toString()}
                empty={<Empty>No {tab === "opinions" ? "opinions" : "claims"} about {entity.name} yet.</Empty>} />
            </div>
            <aside className="min-w-0">
              <div className="space-y-6 lg:sticky lg:top-24">
                {hasAbout(entity) && <EntityAbout entity={entity} />}
                <MarketSnapshot base={base} tokens={tokens.map((t) => ({ ...t, activity: prices?.get(t.id) }))} voices={voices} splits={splits} />
              </div>
            </aside>
          </div>
        </div>
      )}
      {tab === "solana" && token && (
        <div className="space-y-5">
          {mints.length > 1 && (
            <nav className="flex flex-wrap gap-2" aria-label="Stock tokens">
              {mints.map((t) => (
                <Link key={t.mint} href={`${base}?tab=solana&mint=${t.mint}`} scroll={false}
                  aria-current={t.mint === token.mint ? "page" : undefined}
                  className="rounded-full border border-line bg-white px-4 py-1.5 text-sm font-medium hover:border-accent aria-current:border-accent aria-current:bg-accent-chip aria-current:text-accent">
                  {t.symbol}
                </Link>
              ))}
            </nav>
          )}
          <LiveChart key={token.symbol} symbol={token.symbol.toUpperCase()} logo={tokens.find((t) => t.mint === token.mint)?.image ?? entity.image} />
          <MintInspector key={token.mint} initialMint={token.mint} discussionHref={`${base}?tab=latest`} />
        </div>
      )}
      {feeds && <div className={SPLIT}>
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
            <form action={base} role="search" className="flex min-w-0 flex-1 basis-[260px] items-center rounded-lg border border-line bg-bg px-3 focus-within:border-accent">
              {Object.entries(scoped).map(([name, value]) => name !== "q" && value && <input key={name} type="hidden" name={name} value={value} />)}
              <input key={q} type="search" name="q" defaultValue={q ?? ""} placeholder="Search in this topic" aria-label="Search in this topic" className="h-9 min-w-0 flex-1 text-[16px] outline-none sm:text-[14px]" />
              <button type="submit" className={link}>Search</button>
            </form>
            <div className="ml-auto flex items-center gap-4">
              <Menu label="Sources" items={[null, ...SOURCE_GROUPS].map((g) => ({ href: withParam(base, scoped, "source", g), label: g ? SOURCE_GROUP_LABEL[g] : "All sources", on: g === source }))} />
              <Menu label="Window" items={WINDOWS.map((w) => ({ href: withParam(base, scoped, "days", w.days === 30 ? null : String(w.days)), label: w.label, on: w.days === days }))} />
            </div>
          </div>
          {compare && (
            <>
              <div className="mb-4 text-[14px] text-ink-soft">
                <p>
                  {story ? <>Views on <Link href={`/stories/${story.id}`} className="font-medium text-ink hover:underline">{story.title}</Link></> : "Latest statement from each person"}
                </p>
                {choices.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-x-5 gap-y-2">
                    <details className="group min-w-0">
                      <summary className={`cursor-pointer ${link}`}>{story ? "Change story" : "Compare on one story"}</summary>
                      <ul className="mt-2 max-h-64 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-bg px-4">
                        {choices.map((option) => (
                          <li key={option.id}>
                            <Link href={withParam(base, here, "story", option.id)} aria-current={option.id === story?.id ? "true" : undefined} className="block py-2 text-[14px] hover:underline aria-current:font-medium">
                              {option.title} · {option.people} people
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </details>
                    {story && <Link href={withParam(base, here, "story", "all")} className={link}>All stories</Link>}
                  </div>
                )}
              </div>
              <div id="voices" className="scroll-mt-32">
                {compare.claims.length ? <ComparePeople key={JSON.stringify([id, scoped, cursor])} entries={compare.claims.map(compareEntry)} /> : empty}
              </div>
            </>
          )}
          {latest && (
            <>
              <div className="mb-3 flex justify-end">
                <Link href={withParam(base, here, "mentions", allMentions ? null : "all")} className={link}>
                  {allMentions ? "Group related mentions" : "Show all mentions"}
                </Link>
              </div>
              {latest.claims.length ? (
                <div className="divide-y divide-line rounded-xl border border-line bg-bg">
                  {(allMentions ? latest.claims.map((c) => [c]) : groupMentions(latest.claims)).map(([first, ...rest]) => (
                    <div key={first.id}>
                      <PersonPost claim={first} />
                      {rest.length > 0 && <details>
                        <summary className={`cursor-pointer px-5 pb-3 ${link}`}>{rest.length} more from this speaker in the same report</summary>
                        {rest.map((c) => <PersonPost key={c.id} claim={c} />)}
                      </details>}
                    </div>
                  ))}
                </div>
              ) : empty}
            </>
          )}
          {talkFeed && (talks.length ? <div className="space-y-4">{talks.map((t) => <TalkCard key={t.id} talk={t} showSpeaker />)}</div> : empty)}
          {next && <Link href={withParam(base, scoped, "after", next)} className={`mt-5 block ${link}`}>{tab === "latest" ? "Older mentions" : tab === "talks" ? "Earlier moments" : "More people"} →</Link>}
        </div>
        <aside className="min-w-0 space-y-6">
          {stories.stories.length > 0 && (
            <section id="stories" className="scroll-mt-32">
              <SubTitle className="mb-3">Related stories</SubTitle>
              <Box>
                <ul className="divide-y divide-line">
                  {stories.stories.map((st) => (
                    <li key={st.id}>
                      <Link href={`/stories/${st.id}`} className="block px-4 py-3 hover:bg-surface">
                        <span className="line-clamp-2 text-[14px] font-medium text-ink">{st.title}</span>
                        <span className="mt-1 block text-[13px] text-ink-soft">{st.claims} statement{st.claims === 1 ? "" : "s"} · {st.sources} source{st.sources === 1 ? "" : "s"}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </Box>
              {stories.next && <Link href={`${withParam(base, { ...scoped, after: cursor }, "older", stories.next)}#stories`} className={`mt-3 inline-block ${link}`}>Older stories →</Link>}
            </section>
          )}
          {related.length > 0 && (
            <section>
              <SubTitle className="mb-3">Related topics</SubTitle>
              <Box>
                <ul className="divide-y divide-line">
                  {related.map((r) => (
                    <li key={r.id}>
                      <Link href={`/topics/${encodeURIComponent(r.id)}`} className="flex items-center justify-between gap-3 px-4 py-3 text-[14px] hover:bg-surface">
                        <span className="min-w-0 truncate font-medium">{r.name}</span>
                        <span className="shrink-0 text-[13px] text-ink-soft">{r.people} {r.people === 1 ? "person" : "people"} →</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </Box>
            </section>
          )}
        </aside>
      </div>}
    </Page>
  );
}
