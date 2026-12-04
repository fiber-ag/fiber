"use client";

import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  createChart,
  type CandlestickData,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import { ClaimPins } from "./ClaimPins";
import { BARS, INTERVALS, type Interval } from "@/lib/terminal";
import type { SignalView } from "@/lib/types";

// Binance's market-data-only hosts: no key, CORS open, and reachable where api.binance.com is geo-blocked.
const REST = "https://data-api.binance.vision/api/v3/klines";
const WS = "wss://data-stream.binance.vision/ws";

type Feed = "loading" | "live" | "reconnecting" | "missing";
export type Bar = CandlestickData<UTCTimestamp> & { volume: number };

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const toBar = (k: (string | number)[]): Bar => ({
  time: Math.floor(Number(k[0]) / 1000) as UTCTimestamp,
  open: Number(k[1]),
  high: Number(k[2]),
  low: Number(k[3]),
  close: Number(k[4]),
  volume: Number(k[5]),
});
const price = (n: number) => n.toLocaleString("en-US", { maximumSignificantDigits: n < 1 ? 4 : 7 });
const pct = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(2)}%`;

type Props = {
  symbol: string;
  logo: string | undefined;
  interval: Interval;
  /** Claims about `symbol`, pinned over the bar each one landed in. */
  claims: SignalView[];
  selected: number | null;
  onSelect: (id: number) => void;
  focus: string | null;
};

export function PriceChart({ symbol, logo, interval, claims, selected, onSelect, focus }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [api, setApi] = useState<{ chart: IChartApi; candles: ISeriesApi<"Candlestick">; volume: ISeriesApi<"Histogram"> } | null>(null);
  const apiRef = useRef(api);
  apiRef.current = api;
  // Bumped on pan, zoom and resize so the pins re-read bar coordinates.
  const [, setView] = useState(0);
  const [bars, setBars] = useState<Bar[]>([]);
  const [last, setLast] = useState<Bar | null>(null);
  const [feed, setFeed] = useState<Feed>("loading");
  const barMs = INTERVALS.find((i) => i.id === interval)!.ms;

  useEffect(() => {
    const chart = createChart(box.current!, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: css("--ink-faint"), fontSize: 11 },
      grid: { vertLines: { color: css("--line") }, horzLines: { color: css("--line") } },
      rightPriceScale: { borderColor: css("--line") },
      timeScale: { borderColor: css("--line"), timeVisible: true },
    });
    const up = css("--bull");
    const down = css("--bear");
    const candles = chart.addSeries(CandlestickSeries, { upColor: up, downColor: down, wickUpColor: up, wickDownColor: down, borderVisible: false });
    const volume = chart.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    const bump = () => setView((v) => v + 1);
    chart.timeScale().subscribeVisibleLogicalRangeChange(bump);
    chart.timeScale().subscribeSizeChange(bump);
    setApi({ chart, candles, volume });
    return () => {
      chart.remove();
      setApi(null);
    };
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const pair = `${symbol}USDT`;
    const volColor = (b: Bar) => (b.close >= b.open ? css("--bull") : css("--bear")) + "55";
    const paint = (b: Bar) => {
      apiRef.current?.candles.update(b);
      apiRef.current?.volume.update({ time: b.time, value: b.volume, color: volColor(b) });
      setLast(b);
    };
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setFeed("loading");
    setBars([]);
    setLast(null);

    const open = () => {
      ws = new WebSocket(`${WS}/${pair.toLowerCase()}@kline_${interval}`);
      ws.onopen = () => setFeed("live");
      ws.onmessage = (ev) => {
        const k = JSON.parse(ev.data).k;
        paint(toBar([k.t, k.o, k.h, k.l, k.c, k.v]));
      };
      ws.onclose = () => {
        if (ctrl.signal.aborted) return;
        setFeed("reconnecting");
        retry = setTimeout(open, 3000);
      };
    };

    fetch(`${REST}?symbol=${pair}&interval=${interval}&limit=${BARS}`, { signal: ctrl.signal })
      .then(async (res) => {
        // Binance answers 400 for a pair it does not list (stablecoins, many long-tail tokens).
        if (!res.ok) return setFeed("missing");
        const data = ((await res.json()) as (string | number)[][]).map(toBar);
        const a = apiRef.current;
        if (!a || ctrl.signal.aborted) return;
        a.candles.setData(data);
        a.volume.setData(data.map((b) => ({ time: b.time, value: b.volume, color: volColor(b) })));
        a.chart.timeScale().fitContent();
        setBars(data);
        setLast(data.at(-1) ?? null);
        open();
      })
      .catch(() => !ctrl.signal.aborted && setFeed("missing"));

    return () => {
      ctrl.abort();
      clearTimeout(retry);
      ws?.close();
    };
  }, [symbol, interval]);

  const first = bars[0]?.time ?? Infinity;
  const bucket = (iso: string) => (Math.floor(Date.parse(iso) / barMs) * barMs) / 1000;

  useEffect(() => {
    if (!api || !focus || !bars.length) return;
    const t = bucket(focus);
    // Claim to now: the live bar stays on screen, so the "since claim" move is visible end to end.
    const lead = (barMs / 1000) * 60;
    api.chart.timeScale().setVisibleRange({ from: Math.max(first, t - lead) as UTCTimestamp, to: bars.at(-1)!.time });
  }, [api, focus, bars, barMs, first]);

  /** Percent move from the close of the claim's bar to the live price. */
  const sinceAt = (iso: string) => {
    const at = bars.findLast((b) => b.time <= bucket(iso));
    return at && last ? ((last.close - at.close) / at.close) * 100 : null;
  };
  const picked = claims.find((c) => c.id === selected);
  const since = picked ? sinceAt(picked.at) : null;
  const tone = (n: number) => (n > 0 ? "text-bull" : n < 0 ? "text-bear" : "text-ink-soft");

  return (
    <div className="relative min-h-0 flex-1">
      <div className="pointer-events-none absolute top-2 left-3 z-10 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 font-mono text-[12px] tabular-nums">
        <span className="inline-flex items-center gap-1.5 self-center font-sans text-[13px] font-semibold text-ink">
          <TokenLogo symbol={symbol} src={logo} size={18} />
          {symbol}/USDT · {interval}
        </span>
        <FeedDot feed={feed} />
        {last && (
          <>
            <span className="text-ink-faint">
              O <span className={tone(last.close - last.open)}>{price(last.open)}</span> H <span className={tone(last.close - last.open)}>{price(last.high)}</span> L{" "}
              <span className={tone(last.close - last.open)}>{price(last.low)}</span> C <span className={tone(last.close - last.open)}>{price(last.close)}</span>
            </span>
            {since !== null && (
              <span className="text-ink-faint">
                since claim <span className={`font-semibold ${tone(since)}`}>{pct(since)}</span>
              </span>
            )}
          </>
        )}
      </div>
      {feed === "missing" && (
        <p className="absolute inset-0 z-10 grid place-items-center text-sm text-ink-soft">No Binance {symbol}/USDT market to chart.</p>
      )}
      <div ref={box} className="absolute inset-0" />
      {api && bars.length > 0 && last && (
        <ClaimPins key={`${symbol}/${interval}`} api={api} bars={bars} last={last} barMs={barMs} claims={claims} selected={selected} onSelect={onSelect} sinceAt={sinceAt} />
      )}
    </div>
  );
}

/** CoinGecko logo, or the ticker's first letter when the registry has none. */
export function TokenLogo({ symbol, src, size = 16 }: { symbol: string; src: string | undefined; size?: number }) {
  const box = { width: size, height: size };
  if (!src) {
    return (
      <span style={{ ...box, fontSize: size * 0.55 }} className="grid shrink-0 place-items-center rounded-full bg-sunk font-sans font-semibold text-ink-soft" aria-hidden="true">
        {symbol[0]}
      </span>
    );
  }
  return <img src={src} alt="" style={box} className="shrink-0 rounded-full" loading="lazy" />;
}

function FeedDot({ feed }: { feed: Feed }) {
  const style: Record<Feed, [string, string]> = {
    loading: ["bg-ink-faint", "Loading"],
    live: ["bg-bull", "Live"],
    reconnecting: ["bg-warn", "Reconnecting"],
    missing: ["bg-ink-faint", "No market"],
  };
  const [dot, label] = style[feed];
  return (
    <span className="inline-flex items-center gap-1.5 font-sans text-[11px] text-ink-faint" data-feed={feed}>
      <span className={`size-1.5 rounded-full ${dot}`} />
      {label}
    </span>
  );
}
