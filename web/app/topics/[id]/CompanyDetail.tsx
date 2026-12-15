import { Portrait } from "@/components/Portrait";
import Link from "next/link";
import { MintInspector } from "@/app/solana/MintInspector";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { CoinGeckoCredit } from "@/components/CoinGeckoCredit";
import { EntityChart } from "@/components/EntityChart";
import { EntityAbout, EntityHeader, hasAbout } from "@/components/EntityHeader";
import { LiveChart } from "@/components/LiveChart";
import { MarketSnapshot } from "@/components/MarketSnapshot";
import { Box, Empty, Label, Page, PageTabs, SubTitle } from "@/components/Page";
import { PostTime } from "@/components/PostTime";
import { TreasurySplit } from "@/components/TreasurySplit";
import { FEED_KINDS, listClaims, type FeedKind } from "@/lib/claims";
import { chartPin, companyDays, companyEvents, companyStats, companyVoices, type CompanyStats, type CompanyVoice, type DayCount } from "@/lib/company-detail";
import { lean, summarize } from "@/lib/company-insight";
import { activity, type stockListings } from "@/lib/company-markets";
import { ENTITY_TYPE_LABEL, entityHref, idType } from "@/lib/format";
import { listStories, type StoryRowView } from "@/lib/stories";
import { storyHref } from "@/lib/story-tabs";
import { getTreasurySplits } from "@/lib/treasury";
import type { EntityDetail } from "@/lib/types";

const TABS = ["overview", "claims", "stories", "voices", "solana"] as const;
export type CompanyTab = (typeof TABS)[number];
type Token = Awaited<ReturnType<typeof stockListings>>[number];

/** The company tab a link asks for; null when it asks for one of the search views the topic page still serves. */
export function companyTab(raw: string | null, o: { mint: boolean; filtered: boolean; tokens: boolean }): CompanyTab | null {
  if (raw === "opinions") return "claims";
  if (o.tokens && (raw === "solana" || (!raw && o.mint))) return "solana";
  if (raw === "solana") return "overview";
  if (TABS.includes(raw as CompanyTab)) return raw as CompanyTab;
  return raw || o.filtered ? null : "overview";
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
const more = "text-[13px] font-medium text-accent hover:underline";
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

const LEAN = {
  bullish: { label: "bullish", arrow: "↗", tone: "bg-[#f1faf6] text-bull" },
  bearish: { label: "bearish", arrow: "↘", tone: "bg-[#fff6f4] text-bear" },
  contested: { label: "Contested", arrow: "⇄", tone: "bg-accent-chip text-accent" },
} as const;

function LeanTag({ stats: s }: { stats: CompanyStats }) {
  const side = lean(s);
  if (!side) return null;
  const share = side === "contested" ? "" : `${Math.round(((side === "bullish" ? s.bull : s.bear) / (s.bull + s.bear)) * 100)}% `;
  return <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${LEAN[side].tone}`}>{LEAN[side].arrow} {share}{LEAN[side].label}</span>;
}

function Card({ title, link, children }: { title: string; link?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-bg p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <Label>{title}</Label>
        {link}
      </div>
      {children}
    </section>
  );
}

function Stance({ stats: s, name }: { stats: CompanyStats; name: string }) {
  const sided = s.bull + s.bear + s.neutral;
  const mix = [
    { label: "Facts", n: s.facts, color: "bg-[#8b93a7]" },
    { label: "Opinions", n: s.opinions, color: "bg-[#c79a4a]" },
    { label: "Predictions", n: s.predictions, color: "bg-accent" },
    { label: "Other", n: s.about - s.facts - s.opinions - s.predictions, color: "bg-[#d5d9e4]" },
  ].filter(part => part.n > 0);
  return (
    <>
      {sided ? (
        <div role="img" aria-label={`${s.bull} bullish, ${s.neutral} neutral, ${s.bear} bearish`}>
          <div className="mb-1.5 flex justify-between font-mono text-xs">
            <span className="text-bull">{s.bull} BULLISH</span>
            <span className="text-ink-soft">{s.neutral} neutral</span>
            <span className="text-bear">{s.bear} BEARISH</span>
          </div>
          <div className="flex h-2.5 gap-0.5 overflow-hidden rounded-full">
            {s.bull > 0 && <span className="bg-emerald-600" style={{ flexGrow: s.bull }} />}
            {s.neutral > 0 && <span className="bg-[#cfd3de]" style={{ flexGrow: s.neutral }} />}
            {s.bear > 0 && <span className="bg-red-500" style={{ flexGrow: s.bear }} />}
          </div>
        </div>
      ) : <p className="text-[13px] text-ink-faint">No one has taken a side on {name} yet.</p>}
      {mix.length > 0 && (
        <>
          <Label className="mt-5 mb-2">Claim mix</Label>
          <div className="flex h-2.5 gap-0.5 overflow-hidden rounded-full">
            {mix.map(part => <span key={part.label} className={part.color} style={{ flexGrow: part.n }} />)}
          </div>
          <ul className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-ink-soft">
            {mix.map(part => (
              <li key={part.label} className="flex items-center gap-1.5">
                <span aria-hidden className={`size-2 rounded-sm ${part.color}`} />
                {part.label} {part.n}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** Claims a day, split by the side each took on the company: the top slot when there is no price to chart. */
function Activity({ days }: { days: DayCount[] }) {
  const max = Math.max(...days.map(d => d.n), 1);
  return (
    <>
      <div className="flex h-36 items-end gap-[3px]" role="img" aria-label="Claims a day over the last 30 days">
        {days.map(d => (
          <div key={d.day} title={`${day(d.day)}: ${plural(d.n, "claim")}, ${d.bull} bullish, ${d.bear} bearish`} className="flex h-full flex-1 flex-col justify-end">
            {d.bear > 0 && <span className="bg-red-500" style={{ height: `${(d.bear / max) * 100}%` }} />}
            {d.bull > 0 && <span className="bg-emerald-600" style={{ height: `${(d.bull / max) * 100}%` }} />}
            {d.n - d.bull - d.bear > 0 && <span className="rounded-t-sm bg-[#c9cff3]" style={{ height: `${((d.n - d.bull - d.bear) / max) * 100}%` }} />}
          </div>
        ))}
      </div>
      <div className="mt-2 flex justify-between gap-3 text-xs text-ink-soft">
        <span>{day(days[0].day)}</span>
        <span><span className="text-bull">■ bullish</span> <span className="text-bear">■ bearish</span> ■ other claims, per day</span>
        <span>{day(days[days.length - 1].day)}</span>
      </div>
    </>
  );
}

function Story({ story: s, lead = false }: { story: StoryRowView; lead?: boolean }) {
  return (
    <article className={`relative rounded-xl border p-4 sm:p-5 ${lead ? "border-[#dce1fc] bg-[#f4f6ff]" : "border-line bg-bg"}`}>
      <p className="text-xs text-ink-soft">
        {lead && <><span className="font-semibold text-accent">Main story</span> · </>}
        {plural(s.claims, "claim")}{s.latestAt && <> · updated <PostTime at={s.latestAt} /></>}
      </p>
      <h3 className={`mt-1.5 font-semibold tracking-tight ${lead ? "text-xl" : "text-base"}`}>
        <Link href={storyHref(s.id)} className="after:absolute after:inset-0 after:rounded-xl hover:text-accent">{s.title}</Link>
      </h3>
      {s.headline && <p className={`mt-1.5 text-sm leading-relaxed text-ink-soft ${lead ? "" : "line-clamp-3"}`}>{s.headline}</p>}
      {s.question && (
        <p className="mt-2.5 flex items-start gap-2 text-sm">
          <span className="shrink-0 rounded bg-accent-chip px-1.5 py-0.5 text-xs font-medium text-accent">Open question</span>
          <span className={lead ? "" : "line-clamp-2"}>{s.question}</span>
        </p>
      )}
    </article>
  );
}

function Sides({ voice: v }: { voice: CompanyVoice }) {
  return (
    <>
      {v.bull > 0 && <span className="rounded bg-[#f1faf6] px-1.5 py-0.5 text-xs font-medium text-bull" title="Bullish claims">{v.bull} ↗</span>}
      {v.bear > 0 && <span className="rounded bg-[#fff6f4] px-1.5 py-0.5 text-xs font-medium text-bear" title="Bearish claims">{v.bear} ↘</span>}
    </>
  );
}

const voiceHref = (v: CompanyVoice) => entityHref({ id: v.id, type: idType(v.id) });

type Props = { entity: EntityDetail; tokens: Token[]; tab: CompanyTab; mint: string | null; kind: string | null };

export async function CompanyDetail({ entity, tokens, tab, mint, kind: rawKind }: Props) {
  const id = entity.id;
  const base = `/topics/${encodeURIComponent(id)}`;
  const kind = FEED_KINDS.includes(rawKind as FeedKind) && rawKind !== "talk" ? (rawKind as FeedKind) : null;
  const logo = entity.image ?? tokens.find(t => t.image)?.image ?? null;
  const feedQuery = new URLSearchParams({ entity: id });
  if (kind) feedQuery.set("kind", kind);

  const overview = tab === "overview";
  const prices = await activity(tokens);
  // The most traded listing stands for the company unless a link names one.
  const liquid = [...tokens].sort((a, b) => (prices.get(b.id)?.volume ?? 0) - (prices.get(a.id)?.volume ?? 0))[0];
  const token = tokens.find(t => t.mint === mint) ?? liquid;
  const [stats, stories, top, voices, events, days, pins, latest, splits, feed] = await Promise.all([
    companyStats(id),
    tab === "solana" ? { stories: [], next: null } : listStories({ list: "topic", topic: id, limit: tab === "stories" ? 30 : 4 }),
    overview ? companyVoices(id, 5) : [],
    tab === "voices" ? companyVoices(id, 60) : [],
    overview ? companyEvents(id, 4) : [],
    overview && !token ? companyDays(id) : [],
    (overview || tab === "solana") && token ? listClaims({ entity: id, days: 30, limit: 200 }) : null,
    overview ? listClaims({ entity: id, limit: 3 }) : null,
    overview || tab === "claims" ? getTreasurySplits(id) : [],
    tab === "claims" ? listClaims({ entity: id, kind }) : null,
  ]);
  const listed = tokens.map(t => ({ ...t, activity: prices.get(t.id) }));
  const fits = { stories: stories.stories.length <= 3 && !stories.next, voices: stats.people <= 5 };
  const tabs = [
    { id: "overview", label: "Overview", show: true },
    { id: "claims", label: `Claims ${stats.about.toLocaleString("en-US")}`, show: true },
    { id: "stories", label: "Stories", show: tab === "stories" || !fits.stories },
    { id: "voices", label: `Voices ${stats.people.toLocaleString("en-US")}`, show: tab === "voices" || !fits.voices },
    { id: "solana", label: "Solana activity", show: !!token },
  ].filter(t => t.show);
  const shown = (t: CompanyTab) => tabs.some(x => x.id === t);
  const href = (t: CompanyTab) => (t === "overview" ? base : t === "solana" && token ? `${base}?tab=solana&mint=${token.mint}` : `${base}?tab=${t}`);
  const [lead, ...rest] = stories.stories;

  return (
    <Page>
      <Label><Link href="/solana" className="hover:text-ink">Companies</Link>　/　{ENTITY_TYPE_LABEL[entity.type]}</Label>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <EntityHeader entity={{ ...entity, image: logo }} />
        <div className="flex flex-wrap items-center gap-1.5">
          <LeanTag stats={stats} />
          {listed.map(({ mint: m, symbol, activity: a }) => (
            <Link key={m} href={`${base}?tab=solana&mint=${m}`} className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs font-medium hover:bg-accent-chip hover:text-accent">
              {symbol}
              {a?.price != null && ` ${usd.format(a.price)}`}
              {a?.change != null && <span className={a.change >= 0 ? "text-bull" : "text-bear"}> {a.change > 0 ? "+" : ""}{a.change.toFixed(1)}%</span>}
            </Link>
          ))}
        </div>
      </div>

      <PageTabs label={`${entity.name} views`} tabs={tabs.map(t => ({ href: href(t.id as CompanyTab), label: t.label, on: t.id === tab }))} />

      {overview && (
        <div className="space-y-6">
          <p className="max-w-[860px] text-base leading-relaxed text-ink-soft">
            {summarize({ ...stats, name: entity.name, voices: top.filter(v => v.type === "person").map(v => v.name), story: lead && { title: lead.title, claims: lead.claims } })}
          </p>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {[["Claims", stats.about], ["This week", stats.d7], ["People", stats.people], ["Opinions", stats.opinions], ["Predictions", stats.predictions], [`Said by ${entity.name}`, stats.own]].map(([label, value]) => (
              <div key={label} className="rounded-lg bg-surface px-3.5 py-3">
                <dt className="truncate text-xs font-medium text-ink-soft">{label}</dt>
                <dd className="text-[22px] font-semibold tabular-nums">{value.toLocaleString("en-US")}</dd>
              </div>
            ))}
          </dl>
          {token && pins
            ? <EntityChart symbol={token.symbol.toUpperCase()} logo={token.image ?? logo} claims={pins.claims.map(chartPin)} />
            : days.length > 0 && <Card title={`Claims about ${entity.name} · 30 days`}><Activity days={days} /></Card>}
          <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_320px]">
            <div className="min-w-0 space-y-8">
              <section>
                <div className="mb-3 flex items-baseline justify-between gap-3">
                  <SubTitle>Stories involving {entity.name}</SubTitle>
                  {shown("stories") && <Link href={href("stories")} className={more}>All stories →</Link>}
                </div>
                {lead ? (
                  <div className="space-y-3.5">
                    <Story story={lead} lead />
                    {rest.length > 0 && <div className="grid gap-3.5 sm:grid-cols-2">{rest.slice(0, 2).map(s => <Story key={s.id} story={s} />)}</div>}
                  </div>
                ) : <Empty>{entity.name} is not part of any story yet.</Empty>}
              </section>
              {splits.length > 0 && <div id="sol-treasury" className="scroll-mt-36"><TreasurySplit splits={splits} /></div>}
              <section>
                <div className="mb-3 flex items-baseline justify-between gap-3">
                  <SubTitle>Latest claims</SubTitle>
                  <Link href={href("claims")} className={more}>All {plural(stats.about, "claim")} →</Link>
                </div>
                <ClaimFeed initial={latest?.claims ?? []} cursor={null} query={feedQuery.toString()} empty={<Empty>No claims about {entity.name} yet.</Empty>} />
              </section>
            </div>
            <aside className="min-w-0 space-y-5">
              <Card title="Stance"><Stance stats={stats} name={entity.name} /></Card>
              {top.length > 0 && (
                <Card title="Top voices" link={shown("voices") && <Link href={href("voices")} className={more}>All {stats.people} →</Link>}>
                  <ul>
                    {top.map(v => (
                      <li key={v.id}>
                        <Link href={voiceHref(v)} className="group flex items-center gap-2.5 py-1.5">
                          <Avatar name={v.name} image={v.image} person={v.type === "person"} className="size-7 text-[10px]" />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium group-hover:text-accent">{v.name}</span>
                          <Sides voice={v} />
                          <span className="shrink-0 text-xs text-ink-soft tabular-nums">{plural(v.n, "claim")}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </Card>
              )}
              {events.length > 0 && (
                <Card title="What’s next">
                  <ul className="space-y-2.5 text-sm">
                    {events.map(e => (
                      <li key={e.id} className="flex items-start gap-3">
                        <span className={`w-14 shrink-0 font-mono text-xs leading-5 ${e.upcoming ? "text-accent" : "text-ink-faint"}`}>{e.occursOn && day(e.occursOn)}</span>
                        <span className="min-w-0 flex-1">{e.name}</span>
                        {e.upcoming && <span className="shrink-0 rounded bg-accent-chip px-1.5 py-0.5 text-xs font-medium text-accent">upcoming</span>}
                      </li>
                    ))}
                  </ul>
                </Card>
              )}
              {hasAbout(entity) && <EntityAbout entity={entity} />}
              <MarketSnapshot base={base} tokens={token ? [] : listed} voices={[]} splits={splits} />
            </aside>
          </div>
        </div>
      )}

      {tab === "claims" && feed && (
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_300px]">
          <div className="min-w-0 space-y-5">
            <div className="flex flex-wrap items-center gap-2">
              {([[null, "All", stats.about], ["opinion", "Opinions", stats.opinions], ["prediction", "Predictions", stats.predictions]] as const).map(([k, label, n]) => (
                <Link key={label} href={k ? `${base}?tab=claims&kind=${k}` : href("claims")} scroll={false} aria-current={k === kind ? "page" : undefined}
                  className="rounded-full border border-line bg-white px-3 py-1.5 text-[13px] font-medium hover:border-accent aria-current:border-ink aria-current:bg-ink aria-current:text-white">
                  {label} <span className="ml-1 text-xs tabular-nums opacity-75">{n.toLocaleString("en-US")}</span>
                </Link>
              ))}
              <Link href={`${base}?tab=latest`} className={`ml-auto ${more}`}>Search statements →</Link>
            </div>
            <ClaimFeed key={feedQuery.toString()} initial={feed.claims} cursor={feed.next_cursor} query={feedQuery.toString()}
              empty={<Empty>No {kind ? `${kind}s` : "claims"} about {entity.name} yet.</Empty>} />
          </div>
          <aside className="min-w-0">
            <div className="space-y-6 lg:sticky lg:top-24">
              <Card title="Stance"><Stance stats={stats} name={entity.name} /></Card>
              {hasAbout(entity) && <EntityAbout entity={entity} />}
              <MarketSnapshot base={base} tokens={listed} voices={[]} splits={splits} />
            </div>
          </aside>
        </div>
      )}

      {tab === "stories" && (lead ? (
        <div className="space-y-3.5">
          <Story story={lead} lead />
          <div className="grid gap-3.5 sm:grid-cols-2">{rest.map(s => <Story key={s.id} story={s} />)}</div>
        </div>
      ) : <Empty>{entity.name} is not part of any story yet.</Empty>)}

      {tab === "voices" && (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2">
            <Card title={`Said by ${entity.name}`}>
              <p className="text-3xl font-semibold tabular-nums">{stats.own.toLocaleString("en-US")}</p>
              <p className="text-xs text-ink-soft">claims the company or its filings made</p>
            </Card>
            <Card title={`Said about ${entity.name}`}>
              <p className="mb-3 flex items-baseline gap-2">
                <span className="text-3xl font-semibold tabular-nums">{stats.about.toLocaleString("en-US")}</span>
                <span className="text-xs text-ink-soft">claims from {plural(stats.people, "person").replace("persons", "people")}</span>
              </p>
              <Stance stats={{ ...stats, facts: 0, opinions: 0, predictions: 0, about: 0 }} name={entity.name} />
            </Card>
          </div>
          {voices.length ? (
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-5 lg:grid-cols-4">
              {voices.map(v => (
                <li key={v.id} className="group relative flex flex-col overflow-hidden rounded-[14px] border border-[#e3e5ec] bg-white transition-colors hover:border-accent">
                  <Portrait person={v} />
                  <div className="flex flex-1 flex-col p-3 sm:p-4">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <Link href={voiceHref(v)} className="text-[15px] leading-tight font-semibold tracking-tight after:absolute after:inset-0 group-hover:text-accent sm:text-[17px]">{v.name}</Link>
                      <Sides voice={v} />
                    </div>
                    {v.headline && <p className="mt-1 line-clamp-1 text-[13px] text-ink-soft">{v.headline}</p>}
                    <Link href={`/claims/${v.claim}`} className="relative z-10 mt-2 line-clamp-3 flex-1 text-sm leading-snug text-ink hover:text-accent">{v.statement}</Link>
                    <p className="mt-2 text-xs text-ink-soft tabular-nums">{plural(v.n, "claim")} · <PostTime at={v.lastAt} /></p>
                  </div>
                </li>
              ))}
            </ul>
          ) : <Empty>No named voices on {entity.name} yet.</Empty>}
        </div>
      )}

      {tab === "solana" && token && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <nav className="flex flex-wrap gap-2" aria-label="Stock tokens">
              {tokens.map(t => (
                <Link key={t.mint} href={`${base}?tab=solana&mint=${t.mint}`} scroll={false} aria-current={t.mint === token.mint ? "page" : undefined}
                  className="rounded-full border border-line bg-white px-4 py-1.5 text-sm font-medium hover:border-accent aria-current:border-accent aria-current:bg-accent-chip aria-current:text-accent">
                  {t.symbol}
                </Link>
              ))}
            </nav>
            <CoinGeckoCredit />
          </div>
          <MintInspector key={token.mint} initialMint={token.mint} discussionHref={href("claims")}
            talk={{ name: entity.name, bull: stats.bull, bear: stats.bear, neutral: stats.neutral, people: stats.people }}
            chart={<LiveChart symbol={token.symbol.toUpperCase()} logo={token.image ?? logo} claims={pins?.claims.map(chartPin)} />} />
        </div>
      )}
    </Page>
  );
}
