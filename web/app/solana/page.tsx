import Link from "next/link";
import { CoinGeckoCredit } from "@/components/CoinGeckoCredit";
import type { Metadata } from "next";
import { Page, PageTitle, PageTabs } from "@/components/Page";
import { VoiceRow } from "@/components/VoicePost";
import { pool } from "@/lib/db";
import { listClaims } from "@/lib/claims";
import { voicePost } from "@/lib/voices";
import { loadAssets } from "@/lib/market-assets";
import { CompanyList } from "./CompanyList";
import { redirect } from "next/navigation";
import { companyMarkets, stockListings } from "@/lib/company-markets";
import { TokenSearch } from "./TokenSearch";
import { MintInspector } from "./MintInspector";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Topics · Fiber",
  description: "Explore companies, their claims and opinions, tokenized stocks, and Solana activity.",
};

const ECOSYSTEM_MINTS = [
  { symbol: "SOL", name: "Solana", mint: "So11111111111111111111111111111111111111112" },
  { symbol: "JUP", name: "Jupiter", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { symbol: "BONK", name: "Bonk", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { symbol: "RAY", name: "Raydium", mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R" },
  { symbol: "WIF", name: "dogwifhat", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { symbol: "JTO", name: "Jito", mint: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL" },
];

export default async function SolanaPage({ searchParams }: { searchParams: Promise<{ mint?: string; view?: string; q?: string }> }) {
  const params = await searchParams;
  const mint = typeof params.mint === "string" ? params.mint.trim() : "";
  const view = mint || params.view === "activity" || params.view === "overview" ? "activity" : "companies";
  const q = typeof params.q === "string" ? params.q.slice(0, 100) : "";
  const [assets, stocks] = view === "activity" ? await Promise.all([loadAssets(pool), stockListings()]) : [[], []];
  if (mint) {
    const listing = stocks.find(t => t.mint === mint);
    if (listing) redirect(`/topics/${encodeURIComponent(listing.company)}?mint=${encodeURIComponent(mint)}`);
  }

  return (
    <Page>
      <PageTitle>Topics</PageTitle>
      <PageTabs label="Topics" tabs={[
        { href: "/solana", label: "Companies", on: view === "companies" },
        { href: "/solana?view=activity", label: "Solana activity", on: view === "activity" },
      ]} />
      {view === "companies" ? (
        <CompanyList key={q} companies={await companyMarkets()} initialQuery={q} />
      ) : (
        <div className="space-y-8 pt-2">
          <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <TokenSearch assets={assets} />
            <section className="min-w-0 py-1">
              <h2 className="text-lg font-semibold tracking-tight">Tokenized stocks</h2>
              <p className="mt-2 text-sm leading-relaxed text-ink-soft">
                Find a company to explore its stock tokens and SOL treasury holdings.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {stocks.slice(0, 8).map(stock => (
                  <Link key={stock.mint} prefetch={false}
                    href={`/topics/${encodeURIComponent(stock.company)}?mint=${encodeURIComponent(stock.mint)}`}
                    title={`${stock.name} Solana activity`}
                    className="rounded-full border border-line px-2.5 py-1 text-xs font-medium hover:border-accent hover:text-accent">
                    {stock.symbol}
                  </Link>
                ))}
              </div>
              <Link href="/solana?view=companies" className="mt-3 inline-block text-sm font-medium text-accent hover:underline">Browse all companies →</Link>
              <div className="mt-5"><CoinGeckoCredit /></div>
            </section>
          </div>
          {mint && (
            <section id="activity" className="scroll-mt-36">
              <div className="mb-3 flex items-center justify-between gap-3">
                <h2 className="font-semibold">Mint inspection</h2>
                <Link href="/solana?view=activity" className="text-sm text-accent">Close ×</Link>
              </div>
              <MintInspector key={mint} initialMint={mint} />
            </section>
          )}
          <Discussion />
        </div>
      )}
    </Page>
  );
}

async function Discussion() {
  const { rows } = await pool.query<{ id: string }>(`
    select id from entities where type = 'asset'
      and meta#>>'{platforms,solana}' = any($1::text[])`, [ECOSYSTEM_MINTS.map(token => token.mint)]);
  const { claims } = await listClaims({ entities: ["cg:solana", ...rows.map(r => r.id)], latestByPerson: true, kind: "opinion", limit: 8 });
  const posts = claims.flatMap(c => voicePost(c) ?? []);
  return (
    <section>
      <div className="flex items-center justify-between gap-3 border-b border-line pb-4">
        <h2 className="text-xl font-semibold tracking-tight">Solana ecosystem voices</h2>
        <Link href="/topics/cg%3Asolana?tab=opinions" className="shrink-0 text-sm font-medium text-accent">SOL voices →</Link>
      </div>
      {posts.map(post => <VoiceRow key={post.claim.id} post={post} />)}
      {!posts.length && <p className="py-5 text-sm text-ink-soft">No speaker opinions on Solana yet. <Link href="/topics/cg%3Asolana" className="text-accent">Browse all claims →</Link></p>}
    </section>
  );
}
