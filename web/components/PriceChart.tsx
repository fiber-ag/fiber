"use client";

import { useEffect, useRef, useState } from "react";
import {
  AreaSeries,
  ColorType,
  HistogramSeries,
  LineStyle,
  createChart,
  type CandlestickData,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import { ClaimPins } from "./ClaimPins";
import { applyTick, type Market, type PriceEvent } from "@/lib/market";
import { loadCandles, marketSource, priceStreamUrl } from "@/lib/prices";
import type { Candle } from "@/lib/quant";
import { BARS, INTERVALS, type ChartPin, type Interval } from "@/lib/terminal";

type Feed = "loading" | "live" | "reconnecting" | "missing";
export type Bar = CandlestickData<UTCTimestamp> & { volume: number };

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const toBar = (k: Candle): Bar => ({ time: k.t as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c, volume: k.v });
const toCandle = (b: Bar): Candle => ({ t: b.time, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });
const price = (n: number) => n.toLocaleString("en-US", { maximumSignificantDigits: n < 1 ? 4 : 7 });
const pct = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(2)}%`;

type Props = {
  symbol: string;
  logo: string | undefined;
  interval: Interval;
  /** Claims about `symbol`, pinned over the bar each one landed in. */
  claims: ChartPin[];
  selected: number | null;
  onSelect: (id: number) => void;
  focus: string | null;
  /** Called with every live close, so the details panel shows the same price as the chart. */
  onPrice?: (close: number) => void;
};

export function PriceChart({ symbol, logo, interval, claims, selected, onSelect, focus, onPrice }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [api, setApi] = useState<{ chart: IChartApi; price: ISeriesApi<"Area">; volume: ISeriesApi<"Histogram"> } | null>(null);
  const apiRef = useRef(api);
  apiRef.current = api;
  const onPriceRef = useRef(onPrice);
  onPriceRef.current = onPrice;
  // Bumped on pan, zoom and resize so the pins re-read bar coordinates.
  const [, setView] = useState(0);
  const [bars, setBars] = useState<Bar[]>([]);
  const [last, setLast] = useState<Bar | null>(null);
  const [feed, setFeed] = useState<Feed>("loading");
  const [market, setMarket] = useState<Market | null>(null);
  const barMs = INTERVALS.find((i) => i.id === interval)!.ms;

  useEffect(() => {
    const chart = createChart(box.current!, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: css("--ink-faint"), fontSize: 11 },
      // TradingView's grid: sparse-dotted lines on the price and time ticks, barely above the background, so candles lead.
      grid: {
        vertLines: { color: `${css("--ink-faint")}40`, style: LineStyle.SparseDotted },
        horzLines: { color: `${css("--ink-faint")}40`, style: LineStyle.SparseDotted },
      },
      rightPriceScale: { borderColor: css("--line") },
      timeScale: { borderColor: css("--line"), timeVisible: true },
    });
    // A line-and-area of closes, like a news site's market chart; each bar still keeps its OHLC for the header and pins.
    const accent = css("--accent");
    const price = chart.addSeries(AreaSeries, {
      lineColor: accent,
      lineWidth: 2,
      topColor: `${accent}40`,
      bottomColor: `${accent}00`,
      priceLineColor: accent,
      crosshairMarkerBackgroundColor: accent,
    });
    const volume = chart.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    const bump = () => setView((v) => v + 1);
    chart.timeScale().subscribeVisibleLogicalRangeChange(bump);
    chart.timeScale().subscribeSizeChange(bump);
    // The library reports time-scale changes only. A dragged price axis, a new height or an autoscale moves the line
    // under the pins without an event, so each frame compares where two fixed prices land and re-places the pins on a change.
    let frame = 0;
    let seen = "";
    const watch = () => {
      const now = `${price.priceToCoordinate(1)}|${price.priceToCoordinate(2)}`;
      if (now !== seen) {
        seen = now;
        bump();
      }
      frame = requestAnimationFrame(watch);
    };
    frame = requestAnimationFrame(watch);
    setApi({ chart, price, volume });
    return () => {
      cancelAnimationFrame(frame);
      chart.remove();
      setApi(null);
    };
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const volColor = () => `${css("--ink-faint")}33`;
    let current: Bar | undefined;
    const paint = (b: Bar) => {
      // A late event for an older bar would make the series throw; the stream only ever moves forward.
      if (current && b.time < current.time) return;
      current = b;
      apiRef.current?.price.update({ time: b.time, value: b.close });
      apiRef.current?.volume.update({ time: b.time, value: b.volume, color: volColor() });
      setLast(b);
      onPriceRef.current?.(b.close);
    };
    let es: EventSource | null = null;
    setFeed("loading");
    setBars([]);
    setLast(null);
    setMarket(null);

    loadCandles(symbol, interval, BARS, ctrl.signal)
      .then((res) => {
        if (!res) return setFeed("missing");
        const data = res.candles.map(toBar);
        const a = apiRef.current;
        if (!a || ctrl.signal.aborted) return;
        a.price.setData(data.map((b) => ({ time: b.time, value: b.close })));
        a.volume.setData(data.map((b) => ({ time: b.time, value: b.volume, color: volColor() })));
        a.chart.timeScale().fitContent();
        current = data.at(-1);
        setMarket(res.market);
        setBars(data);
        setLast(current ?? null);
        if (current) onPriceRef.current?.(current.close);
        // EventSource reconnects on its own; the server relay resubscribes on the shared CoinGecko socket.
        es = new EventSource(priceStreamUrl(symbol, interval));
        es.onopen = () => setFeed("live");
        es.onerror = () => setFeed("reconnecting");
        es.onmessage = (ev) => {
          const e: PriceEvent = JSON.parse(ev.data);
          setFeed("live");
          paint(e.kind === "candle" ? toBar(e.candle) : toBar(applyTick(current && toCandle(current), e, barMs)));
        };
      })
      .catch(() => !ctrl.signal.aborted && setFeed("missing"));

    return () => {
      ctrl.abort();
      es?.close();
    };
  }, [symbol, interval, barMs]);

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
          {symbol}/USD · {interval}
        </span>
        {market && <span className="font-sans text-[11px] text-ink-faint">{marketSource(market)}</span>}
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
        <p className="absolute inset-0 z-10 grid place-items-center text-sm text-ink-soft">No CoinGecko market for {symbol}.</p>
      )}
      <div ref={box} className="absolute inset-0" />
      {api && (
        <a
          href="https://www.coingecko.com"
          target="_blank"
          rel="noreferrer"
          aria-label="Powered by CoinGecko"
          // Bottom-right of the plot, mirroring TradingView's logo; re-placed on every resize bump.
          style={{ right: api.chart.priceScale("right").width() + 8, bottom: api.chart.timeScale().height() + 6 }}
          className="absolute z-10 inline-flex items-center gap-1 rounded bg-surface/80 px-1.5 py-0.5 text-[11px] text-ink-faint backdrop-blur-sm transition-colors hover:text-ink"
        >
          Powered by
          <img src="/coingecko.png" alt="" width={14} height={14} className="rounded-full" />
          <span className="font-semibold">CoinGecko</span>
        </a>
      )}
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
