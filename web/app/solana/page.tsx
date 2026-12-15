import Link from "next/link";
import { CoinGeckoCredit } from "@/components/CoinGeckoCredit";
import type { Metadata } from "next";
import { Avatar } from "@/components/Avatar";
import { VoiceRow } from "@/components/VoicePost";
import { listClaims } from "@/lib/claims";
import { voicePost } from "@/lib/voices";
import type { SolanaHubData } from "@/lib/solana";
import { getSolanaHubData } from "@/lib/solana";
import { CompanyList } from "./CompanyList";
import { companyMarkets } from "@/lib/company-markets";
import { MintInspector, type QuickMint } from "./MintInspector";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Solana Markets · Fiber",
  description: "What people are saying about Solana, alongside tokenized stocks, company opinions and sector moves.",
};

const DEFAULT_MINTS: readonly QuickMint[] = [
  { symbol: "SOL", name: "Solana", mint: "So11111111111111111111111111111111111111112" },
  { symbol: "JUP", name: "Jupiter", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { symbol: "BONK", name: "Bonk", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { symbol: "RAY", name: "Raydium", mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R" },
  { symbol: "WIF", name: "dogwifhat", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { symbol: "JTO", name: "Jito", mint: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL" },
];

const usdCompact = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 2,
});

const views = [
  ["overview", "Overview", "/solana"],
  ["companies", "Companies", "/solana?view=companies"],
] as const;

export default async function SolanaPage({ searchParams }: { searchParams: Promise<{ mint?: string; view?: string; q?: string }> }) {
  const params = await searchParams;
  const mint = typeof params.mint === "string" ? params.mint.trim() : "";
  const view = params.view === "companies" || params.view === "tokens" ? "companies" : "overview";
  const q = typeof params.q === "string" ? params.q.slice(0, 100) : "";
  const { sectors, pinnedAssets } = await getSolanaHubData();
  const sol = pinnedAssets.find(a => a.id === "cg:solana");
  const quickMints = [...new Map([...DEFAULT_MINTS, ...pinnedAssets].map(a => [a.mint, a])).values()].slice(0, 8);

  return (
    <div className="mx-auto max-w-[1232px] px-5 pt-8 pb-20 sm:px-10">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Avatar name="Solana" image={sol?.image ?? null} className="size-10 text-sm" />
          <h1 className="text-[28px] font-semibold tracking-[-0.04em] sm:text-[32px]">Solana Markets</h1>
        </div>
        <CoinGeckoCredit />
      </header>
      <nav aria-label="Solana Markets" className="mt-5 flex gap-3 sm:gap-6 border-b border-line text-sm font-medium">
        {views.map(([key, label, href]) => (
          <Link key={key} href={href} aria-current={view === key ? "page" : undefined}
            className={`border-b-2 py-3 ${view === key ? "border-accent text-accent" : "border-transparent text-ink-soft hover:text-ink"}`}>
            {label}
          </Link>
        ))}
        {view === "overview" && <a href="#market-data" className="ml-auto py-3 text-accent lg:hidden">Data ↓</a>}
      </nav>
      {mint && (
        <div id="activity" className="scroll-mt-36 pt-6">
          <MintInspector key={mint} initialMint={mint} quickMints={view === "companies" ? [] : quickMints} />
        </div>
      )}
      {view === "companies" ? (
        <CompanyList key={q} companies={await companyMarkets()} initialQuery={q} />
      ) : (
        <div className="grid gap-9 pt-7 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-12">
          <Discussion />
          <aside id="market-data" className="scroll-mt-36 space-y-8">
            {!mint && <MintInspector quickMints={quickMints.slice(0, 5)} />}
            <Sectors sectors={sectors} />
          </aside>
        </div>
      )}
    </div>
  );
}

async function Discussion() {
  const { claims } = await listClaims({ entity: "cg:solana", latestByPerson: true, kind: "opinion", limit: 8 });
  const posts = claims.flatMap(c => voicePost(c) ?? []);
  return (
    <section>
      <div className="flex items-center justify-between gap-3 border-b border-line pb-4">
        <h2 className="text-xl font-semibold tracking-tight">What people are saying</h2>
        <Link href="/?topic=cg%3Asolana" className="shrink-0 text-sm font-medium text-accent">All voices →</Link>
      </div>
      {posts.map(post => <VoiceRow key={post.claim.id} post={post} />)}
      {!posts.length && <p className="py-5 text-sm text-ink-soft">No speaker opinions on Solana yet. <Link href="/topics/cg%3Asolana" className="text-accent">Browse all claims →</Link></p>}
    </section>
  );
}

function Sectors({ sectors }: Pick<SolanaHubData, "sectors">) {
  const rows = sectors.filter(s => s.marketCap !== null || s.change24h !== null || s.volume24h !== null)
    .sort((a, b) => (b.change24h ?? -Infinity) - (a.change24h ?? -Infinity));
  const largest = Math.max(0.01, ...rows.map(s => Math.abs(s.change24h ?? 0)));
  return (
    <section>
      <h2 className="text-lg font-semibold tracking-tight">Crypto sectors</h2>
      <p className="mt-1 text-xs text-ink-soft">24-hour change in market cap</p>
      <ul className="mt-3 divide-y divide-line">
        {rows.map(s => (
          <li key={s.id} className="grid grid-cols-[1fr_22%_4rem] items-center gap-2 py-3 text-sm">
            <div>
              <h3 className="font-medium">{s.name}</h3>
              <p className="mt-1 text-xs text-ink-soft">
                {[s.marketCap !== null && usdCompact.format(s.marketCap) + " cap", s.volume24h !== null && usdCompact.format(s.volume24h) + " vol"].filter(Boolean).join(" · ")}
              </p>
            </div>
            <div aria-hidden className="relative h-5 bg-linear-to-r from-transparent from-[49%] via-line via-50% to-transparent to-[51%]">
              {s.change24h !== null && <div className={`absolute top-1.5 h-2 rounded-sm ${s.change24h >= 0 ? "left-1/2 bg-emerald-500" : "right-1/2 bg-rose-400"}`}
                style={{ width: 50 * Math.abs(s.change24h) / largest + "%" }} />}
            </div>
            <span className={`text-right font-medium tabular-nums ${!s.change24h ? "text-ink-soft" : s.change24h > 0 ? "text-bull" : "text-bear"}`}>
              {s.change24h === null ? "—" : (s.change24h > 0 ? "+" : "") + s.change24h.toFixed(2) + "%"}
            </span>
          </li>
        ))}
      </ul>
      {rows.length === 0 ? <p className="text-sm text-ink-soft">Sector data is unavailable.</p> :
        rows[0].updatedAt && <p className="text-xs text-ink-soft">Snapshot · {rows[0].updatedAt.slice(0, 10)}</p>}
    </section>
  );
}
