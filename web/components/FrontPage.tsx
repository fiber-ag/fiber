import Link from "next/link";
import type { Ticker } from "@/lib/coingecko";
import { KIND_LABEL, formatAgo } from "@/lib/format";
import { claimTokens } from "@/lib/terminal";
import { StoryImage } from "./StoryImage";
import type { SignalView } from "@/lib/types";

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: n < 1 ? 4 : 6 });
const pct = (n: number) => `${Math.abs(n).toFixed(1)}%`;

/** CoinGecko's top coins as a ticker strip, the way the reference news sites open with markets. */
export function MarketStrip({ tickers }: { tickers: Ticker[] }) {
  if (!tickers.length) return null;
  return (
    <div className="flex items-center gap-6 overflow-x-auto border-y border-line py-2.5 text-[13px] [scrollbar-width:none]" aria-label="Prices">
      {tickers.map((t) => (
        <span key={t.id} className="inline-flex shrink-0 items-center gap-1.5 tabular-nums">
          {t.image && <img src={t.image} alt="" className="size-4 rounded-full" loading="lazy" />}
          <span className="font-semibold text-ink">{t.symbol}</span>
          <span className="text-ink-soft">{usd(t.price)}</span>
          {t.change24h !== null && <Change value={t.change24h} />}
        </span>
      ))}
      <a href="https://www.coingecko.com/" target="_blank" rel="noreferrer" className="shrink-0 text-[11px] text-ink-faint hover:text-ink">
        Prices by CoinGecko
      </a>
    </div>
  );
}

function Change({ value }: { value: number }) {
  return (
    <span className={value >= 0 ? "text-bull" : "text-bear"}>
      {value >= 0 ? "▲" : "▼"} {pct(value)}
    </span>
  );
}

/** Token chips with their 24h move, so a headline about a coin carries what the coin is doing. */
function TokenMoves({ signal, board }: { signal: SignalView; board: Map<string, Ticker> }) {
  const tokens = claimTokens(signal)
    .map((symbol) => board.get(symbol))
    .filter((t): t is Ticker => !!t)
    .slice(0, 3);
  if (!tokens.length) return null;
  return (
    <span className="flex flex-wrap gap-1.5">
      {tokens.map((t) => (
        <span key={t.id} className="inline-flex items-center gap-1 rounded-md bg-sunk px-1.5 py-0.5 text-[11px] font-semibold tabular-nums">
          {t.image && <img src={t.image} alt="" className="size-3.5 rounded-full" loading="lazy" />}
          {t.symbol}
          {t.change24h !== null && <Change value={t.change24h} />}
        </span>
      ))}
    </span>
  );
}

function Byline({ signal: s }: { signal: SignalView }) {
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 text-[12px] text-ink-faint">
      <span className="font-medium text-ink-soft">{s.source.name}</span>
      <span>·</span>
      <time dateTime={s.at} suppressHydrationWarning>
        {formatAgo(s.at, Date.now())}
      </time>
      {s.speaker.said && (
        <>
          <span>·</span>
          <span className="truncate">{s.speaker.name}</span>
        </>
      )}
    </p>
  );
}

/** A small claim-type label, where an article picture would carry a kicker on a news site. */
function Kicker({ signal: s }: { signal: SignalView }) {
  return (
    <span className="text-[11px] font-semibold tracking-wider uppercase" style={{ color: `var(--kind-${s.kind})` }}>
      {KIND_LABEL[s.kind]}
    </span>
  );
}

export function LeadStory({ signal: s, board }: { signal: SignalView; board: Map<string, Ticker> }) {
  return (
    <article className="space-y-3">
      {s.image && (
        <Link href={`/signals/${s.id}`} className="block">
          <StoryImage src={s.image} eager className="aspect-[16/9]" />
        </Link>
      )}
      <Kicker signal={s} />
      <Link href={`/signals/${s.id}`} className="block font-display text-[26px] leading-tight font-medium tracking-tight text-ink hover:text-accent">
        {s.statement}
      </Link>
      {s.quote && s.quote !== s.statement && <p className="line-clamp-3 text-[14px] leading-relaxed text-ink-soft">“{s.quote}”</p>}
      <TokenMoves signal={s} board={board} />
      <Byline signal={s} />
    </article>
  );
}

/** A secondary top story: headline with the article's picture beside it when it has one. */
export function SideStory({ signal: s, board }: { signal: SignalView; board: Map<string, Ticker> }) {
  return (
    <article className="flex gap-4 py-5 first:pt-0">
      <div className="min-w-0 flex-1 space-y-2">
        <Kicker signal={s} />
        <Link href={`/signals/${s.id}`} className="block text-[16px] leading-snug font-semibold text-ink hover:text-accent">
          {s.statement}
        </Link>
        <TokenMoves signal={s} board={board} />
        <Byline signal={s} />
      </div>
      {s.image && (
        <Link href={`/signals/${s.id}`} className="w-28 shrink-0 sm:w-36">
          <StoryImage src={s.image} className="aspect-[4/3]" />
        </Link>
      )}
    </article>
  );
}

/** A Bloomberg-style section: a ruled heading and a short run of headlines. */
export function Section({ title, href, claims, board }: { title: string; href: string; claims: SignalView[]; board: Map<string, Ticker> }) {
  if (!claims.length) return null;
  return (
    <section className="border-t-2 border-ink pt-3">
      <h2 className="mb-1 text-[12px] font-bold tracking-wider text-ink uppercase">{title}</h2>
      <ul className="divide-y divide-line">
        {claims.map((s) => (
          <li key={s.id} className="space-y-1.5 py-3">
            <Link href={`/signals/${s.id}`} className="block text-[14px] leading-snug font-medium text-ink hover:text-accent">
              {s.statement}
            </Link>
            <TokenMoves signal={s} board={board} />
            <Byline signal={s} />
          </li>
        ))}
      </ul>
      <Link href={href} className="mt-1 inline-block text-[12px] font-medium text-accent hover:underline">
        More {title.toLowerCase()} →
      </Link>
    </section>
  );
}
