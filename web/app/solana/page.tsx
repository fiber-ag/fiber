import Link from "next/link";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { CoinGeckoCredit } from "@/components/CoinGeckoCredit";
import { Page, PageTitle } from "@/components/Page";
import { companyMarkets, stockListings } from "@/lib/company-markets";
import { CompanyList } from "./CompanyList";
import { MintInspector } from "./MintInspector";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Companies · Fiber",
  description: "Explore companies: what people claim about them, which way opinions lean, and their tokenized stocks on Solana.",
};

export default async function CompaniesPage({ searchParams }: { searchParams: Promise<{ mint?: string; q?: string }> }) {
  const params = await searchParams;
  const mint = typeof params.mint === "string" ? params.mint.trim() : "";
  const q = typeof params.q === "string" ? params.q.slice(0, 100) : "";
  if (mint) {
    const listing = (await stockListings()).find(t => t.mint === mint);
    if (listing) redirect(`/topics/${encodeURIComponent(listing.company)}?mint=${encodeURIComponent(mint)}`);
    // A mint no company owns still opens from old links.
    return (
      <Page>
        <div className="mb-4 flex items-center justify-between gap-3">
          <PageTitle>Mint inspection</PageTitle>
          <Link href="/solana" className="text-sm font-medium text-accent hover:underline">All companies →</Link>
        </div>
        <MintInspector key={mint} initialMint={mint} />
      </Page>
    );
  }
  return (
    <div className="min-h-screen bg-white">
    <div className="mx-auto max-w-[1490px] px-4 py-8 sm:px-[4%] sm:py-11">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <PageTitle>Companies</PageTitle>
          <p className="mt-2 text-base text-ink-soft">What people say about each company, who says it, and which way the debate leans.</p>
        </div>
        <CoinGeckoCredit />
      </div>
      <CompanyList key={q} companies={await companyMarkets()} initialQuery={q} />
    </div>
    </div>
  );
}
