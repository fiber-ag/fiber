import { MintInspector } from "@/app/solana/MintInspector";
import { activity, stockListings, topVoices } from "@/lib/company-markets";
import { MarketSnapshot } from "@/components/MarketSnapshot";
import { CoinGeckoCredit } from "@/components/CoinGeckoCredit";
import Link from "next/link";
import { Page, PageTabs, SubTitle } from "@/components/Page";
import { notFound } from "next/navigation";
import { EntityChart } from "@/components/EntityChart";
import { EntityAbout, EntityHeader, hasAbout } from "@/components/EntityHeader";
import { ClaimFeed } from "@/components/ClaimFeed";
import { listClaims } from "@/lib/claims";
import { parseFilter } from "@/lib/filters";
import { getEntity, listSignals } from "@/lib/queries";
import { getTreasurySplits } from "@/lib/treasury";
import { TreasurySplit } from "@/components/TreasurySplit";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function CompanyPage({ params, searchParams }: Props) {
  const id = decodeURIComponent((await params).id);
  const [entity, listings, paramsQuery] = await Promise.all([getEntity(id), stockListings(), searchParams]);
  if (!entity || entity.type === "person") notFound();
  const tokens = listings.filter(t => t.company === id);
  const token = tokens.find(t => t.mint === paramsQuery.mint);
  const asset = entity.type === "asset" && !tokens.length;
  const base = `/companies/${encodeURIComponent(id)}`;
  const topic = `/topics/${encodeURIComponent(id)}`;
  const discussion = `${base}?view=discussion`;
  const talk = !token && paramsQuery.view === "discussion";
  const header = (
    <>
      <Link href={asset ? "/solana" : "/solana?view=companies"} className="text-sm text-accent hover:underline">
        ← {asset ? "Solana Markets" : "Companies"}
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <EntityHeader entity={entity} />
        {(token || asset) && <CoinGeckoCredit />}
      </div>
      <PageTabs label="Asset views" tabs={[
        { label: asset ? "Market" : "Overview", href: base, on: !token && !talk },
        ...(tokens.length ? [{ label: "Solana activity", href: `${base}?mint=${token?.mint ?? tokens[0].mint}`, on: !!token }] : []),
        { label: "Discussion", href: discussion, on: talk },
      ]} />
    </>
  );
  if (token) return (
    <Page>
      <div className="space-y-5">
        {header}
        <nav className="flex flex-wrap gap-2" aria-label="Stock tokens">
          {tokens.map(t => (
            <Link key={t.mint} href={`${base}?mint=${t.mint}`} scroll={false}
              aria-current={t.mint === token.mint ? "page" : undefined}
              className="rounded-full border border-line bg-white px-4 py-1.5 text-sm font-medium hover:border-accent aria-current:border-accent aria-current:bg-accent-chip aria-current:text-accent">
              {t.symbol}
            </Link>
          ))}
        </nav>
        <MintInspector key={token.mint} initialMint={token.mint} discussionHref={discussion} />
      </div>
    </Page>
  );
  const filter = parseFilter(paramsQuery);
  const [splits, claims, feed, prices, voices] = await Promise.all([
    getTreasurySplits(id),
    // Pins cover the same first page of claims the feed below starts with.
    entity.symbol && !talk ? listSignals(filter, { entity: id }) : Promise.resolve([]),
    listClaims({ entity: id }),
    talk ? null : activity(tokens),
    talk ? [] : topVoices(id),
  ]);
  const side = !talk && (hasAbout(entity) || tokens.length > 0 || voices.length > 0 || splits.length > 0);
  return (
    <Page>
    <div className="space-y-5">
      {header}
      {entity.symbol && !talk && <EntityChart symbol={entity.symbol} logo={entity.image} claims={claims} />}
      {/* A reading column for claims, with the profile in a narrow column beside it. */}
      <div className={`grid gap-10 ${talk ? "" : side ? "lg:grid-cols-[minmax(0,1fr)_300px]" : "max-w-3xl"}`}>
        <div className="min-w-0 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SubTitle>What people are saying</SubTitle>
            <Link href={topic} className="text-sm font-medium text-accent hover:underline">Compare people →</Link>
          </div>
          {splits.length > 0 && <div id="sol-treasury" className="scroll-mt-36"><TreasurySplit splits={splits} /></div>}
          <ClaimFeed initial={feed.claims} cursor={feed.next_cursor} query={new URLSearchParams({ entity: id }).toString()} layout={talk ? "grid" : "list"} />
        </div>
        {side && (
          <aside className="min-w-0">
            <div className="space-y-6 lg:sticky lg:top-24">
              {hasAbout(entity) && <EntityAbout entity={entity} />}
              <MarketSnapshot base={base} tokens={tokens.map(t => ({ ...t, activity: prices?.get(t.id) }))} voices={voices} splits={splits} />
            </div>
          </aside>
        )}
      </div>
    </div>
    </Page>
  );
}
