"use client";

import { useEffect, useState } from "react";
import { TokenLogo } from "./PriceChart";
import type { Market } from "@/lib/market";
import { loadCandles, marketSource } from "@/lib/prices";
import type { TokenStats } from "@/lib/coingecko";
import { PERFORMANCE, atrPct, changePct, macdPct, performance, rsi, structure, trend, type Candle, type Structure } from "@/lib/quant";

const TFS = ["15m", "1h", "4h", "1d"] as const;
const REFRESH_MS = 60_000;

type Quant = { market: Market; daily: Candle[]; byTf: Record<(typeof TFS)[number], Candle[]> } | "missing";

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 2,
});
const price = (n: number) =>
  n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumSignificantDigits: n < 1 ? 4 : 8,
  });
const signed = (n: number, digits = 2) => `${n > 0 ? "+" : ""}${n.toFixed(digits)}%`;
const tone = (n: number | null) => (n === null ? "text-ink-faint" : n > 0 ? "text-bull" : n < 0 ? "text-bear" : "text-ink-soft");
const word = (v: string | null) => (v === "Up" || v === "Bull" ? "text-bull" : v === "Down" || v === "Bear" ? "text-bear" : "text-ink-soft");

export function TokenDetails({ symbol, logo, live, reader = false }: { reader?: boolean; symbol: string; logo: string | undefined; live: number | null }) {
  const [stats, setStats] = useState<TokenStats | null | "missing">(null);
  const [quant, setQuant] = useState<Quant | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setStats(null);
    setQuant(null);
    const load = async () => {
      try {
        const res = await fetch(`/api/token?symbol=${symbol}`, {
          signal: ctrl.signal,
        });
        setStats(res.ok ? await res.json() : "missing");
      } catch {}
      try {
        // Daily history comes from the coin, not the pool: a young pool cannot reach a year back for 1Y, YTD or the 200-day EMA.
        const [daily, ...tfs] = await Promise.all([
          loadCandles(symbol, "1d", 400, ctrl.signal, "coin"),
          ...TFS.filter((tf) => tf !== "1d").map((tf) => loadCandles(symbol, tf, 250, ctrl.signal)),
        ]);
        const intraday = TFS.filter((tf) => tf !== "1d");
        setQuant(
          daily
            ? {
                market: daily.market,
                daily: daily.candles,
                byTf: {
                  ...Object.fromEntries(intraday.map((tf, i) => [tf, tfs[i]?.candles ?? []])),
                  "1d": daily.candles,
                } as Record<(typeof TFS)[number], Candle[]>,
              }
            : "missing",
        );
      } catch {}
    };
    void load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      clearInterval(id);
      ctrl.abort();
    };
  }, [symbol]);

  const s = stats && stats !== "missing" ? stats : null;
  const now = live ?? s?.price ?? null;
  const change = s?.change24h ?? null;

  return (
    // Columns of at least 260px: one column in a side panel, several across a bottom pane.
    <div className="grid min-h-0 flex-1 grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] content-start gap-x-8 gap-y-5 overflow-y-auto p-4 font-mono text-[12px]">
      <div className="space-y-4">
        <header>
          <div className="flex items-center gap-2">
            <TokenLogo symbol={symbol} src={logo} size={22} />
            <span className="text-[15px] font-semibold text-ink">{symbol}</span>
            <span className="ml-auto inline-flex items-center gap-1.5 rounded border border-line px-1.5 py-0.5 text-[10px] text-ink-faint">
              <span className="size-1.5 rounded-full bg-bull" />
              COINGECKO
            </span>
          </div>
          <p className="mt-1 text-ink-faint">{s?.name ?? (stats === "missing" ? "Not on CoinGecko" : " ")}</p>
          <p className="mt-3 text-[26px] font-semibold tracking-tight text-ink tabular-nums">
            {now !== null ? price(now) : "—"} <span className="text-[12px] font-normal text-ink-faint">USD</span>
          </p>
          {change !== null && now !== null && (
            <p className={`tabular-nums ${tone(change)}`}>
              {change > 0 ? "+" : ""}
              {price(now - now / (1 + change / 100))} {signed(change)} <span className="text-ink-faint">24h</span>
            </p>
          )}
        </header>

        {s && (
          <dl className="grid grid-cols-3 gap-x-3 gap-y-3">
            <Stat label="Vol 24h" value={s.volume24h} />
            <Stat label="Mkt cap" value={s.marketCap} />
            <Stat label="FDV" value={s.fdv} />
            <div>
              <dt className="text-[10px] tracking-wider text-ink-faint uppercase">Rank</dt>
              <dd className="mt-0.5 text-ink">{s.rank !== null ? `#${s.rank}` : "—"}</dd>
            </div>
          </dl>
        )}
      </div>

      {quant === "missing" && <p className="text-ink-faint">No CoinGecko candles for {symbol}, so no technicals.</p>}
      {quant && quant !== "missing" && <QuantPanels reader={reader} quant={quant} />}
      {quant === null && <p className="text-ink-faint">Loading candles…</p>}

      <p className="col-span-full text-[10px] text-ink-faint">Stats and candles: CoinGecko{quant && quant !== "missing" ? ` (${marketSource(quant.market)})` : ""}. Computed in your browser.</p>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | null }) {
  return (
    <div>
      <dt className="text-[10px] tracking-wider text-ink-faint uppercase">{label}</dt>
      <dd className="mt-0.5 text-ink">{value !== null ? usd.format(value) : "—"}</dd>
    </div>
  );
}

function Section({ title, note, children }: { title: string; note: string; children: React.ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex items-baseline justify-between">
        <h3 className="font-sans text-[13px] font-semibold text-ink">{title}</h3>
        <span className="text-[10px] text-ink-faint">{note}</span>
      </div>
      {children}
    </section>
  );
}

function QuantPanels({ quant, reader }: { reader: boolean; quant: Exclude<Quant, "missing"> }) {
  const perf = performance(quant.daily, Math.floor(Date.now() / 1000));
  const h1 = quant.byTf["1h"];
  const h1Closes = h1.map((b) => b.c);
  const tech = [
    {
      label: "Window",
      value: changePct(h1Closes, h1Closes.length - 1),
      fmt: signed,
      color: true,
    },
    {
      label: "RSI",
      value: rsi(h1Closes),
      fmt: (n: number) => n.toFixed(1),
      color: false,
    },
    {
      label: "ATR",
      value: atrPct(h1),
      fmt: (n: number) => `${n.toFixed(2)}%`,
      color: false,
    },
    { label: "MACD", value: macdPct(h1Closes), fmt: signed, color: true },
  ];
  const t1h = trend(h1Closes);
  const rows: [string, Structure][] = TFS.map((tf) => [tf === "1h" || tf === "4h" || tf === "1d" ? tf.toUpperCase() : tf, structure(quant.byTf[tf])]);

  const performancePanel = (
      <Section title="Performance" note="daily closes">
        <div className="grid grid-cols-3 gap-1.5">
          {PERFORMANCE.map((k) => {
            const v = perf[k];
            return (
              <div key={k} className={`rounded-md py-2 text-center ${v === null ? "bg-sunk" : v >= 0 ? "bg-bull/12" : "bg-bear/12"}`}>
                <p className={`font-semibold tabular-nums ${tone(v)}`}>{v === null ? "—" : signed(v)}</p>
                <p className="mt-0.5 text-[10px] text-ink-faint">{k}</p>
              </div>
            );
          })}
        </div>
      </Section>
  );
  const technicals = (
    <>
      <Section title="Technicals" note="1H">
        <dl className="grid grid-cols-5 gap-2">
          {tech.map((t) => (
            <div key={t.label}>
              <dt className="text-[10px] tracking-wider text-ink-faint uppercase">{t.label}</dt>
              <dd className={`mt-0.5 tabular-nums ${t.color ? tone(t.value) : "text-ink"}`}>{t.value === null ? "—" : t.fmt(t.value)}</dd>
            </div>
          ))}
          <div>
            <dt className="text-[10px] tracking-wider text-ink-faint uppercase">Trend</dt>
            <dd className={`mt-0.5 ${word(t1h)}`}>{t1h ?? "—"}</dd>
          </div>
        </dl>
      </Section>

      <Section title="Market structure" note="per timeframe">
        <table className="w-full tabular-nums">
          <thead>
            <tr className="text-[10px] tracking-wider text-ink-faint uppercase">
              <th className="pb-1.5 text-left font-normal">TF</th>
              <th className="pb-1.5 text-right font-normal">Trend</th>
              <th className="pb-1.5 text-right font-normal">RSI</th>
              <th className="pb-1.5 text-right font-normal">Stack</th>
              <th className="pb-1.5 text-right font-normal">20-bar</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([tf, r]) => (
              <tr key={tf} className="border-t border-line">
                <td className="py-1.5 font-semibold text-ink">{tf}</td>
                <td className={`py-1.5 text-right ${word(r.trend)}`}>{r.trend ?? "—"}</td>
                <td className="py-1.5 text-right text-ink">{r.rsi?.toFixed(1) ?? "—"}</td>
                <td className={`py-1.5 text-right ${word(r.stack)}`}>{r.stack ?? "—"}</td>
                <td className={`py-1.5 text-right ${tone(r.change20)}`}>{r.change20 === null ? "—" : signed(r.change20)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </>
  );
  return (
    <>
      {performancePanel}
      {reader ? (
        <details className="col-span-full space-y-4 border-t border-line pt-3">
          <summary className="cursor-pointer font-sans text-sm font-medium text-accent">Technical details</summary>
          {technicals}
        </details>
      ) : technicals}
    </>
  );
}
