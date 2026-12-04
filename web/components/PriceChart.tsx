"use client";

import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  createChart,
  createSeriesMarkers,
  type CandlestickData,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { BARS, INTERVALS, type Interval } from "@/lib/terminal";

// Binance's market-data-only hosts: no key, CORS open, and reachable where api.binance.com is geo-blocked.
const REST = "https://data-api.binance.vision/api/v3/klines";
const WS = "wss://data-stream.binance.vision/ws";

export type ClaimMark = { id: number; at: string; polarity: string; selected: boolean };
type Feed = "loading" | "live" | "reconnecting" | "missing";
type Bar = CandlestickData<UTCTimestamp> & { volume: number };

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

export function PriceChart({ symbol, interval, marks, focus }: { symbol: string; interval: Interval; marks: ClaimMark[]; focus: string | null }) {
  const box = useRef<HTMLDivElement>(null);
  const api = useRef<{ chart: IChartApi; candles: ISeriesApi<"Candlestick">; volume: ISeriesApi<"Histogram">; markers: ISeriesMarkersPluginApi<Time> } | null>(null);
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
    api.current = { chart, candles, volume, markers: createSeriesMarkers(candles, []) };
    return () => {
      chart.remove();
      api.current = null;
    };
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const pair = `${symbol}USDT`;
    const volColor = (b: Bar) => (b.close >= b.open ? css("--bull") : css("--bear")) + "55";
    const paint = (b: Bar) => {
      api.current?.candles.update(b);
      api.current?.volume.update({ time: b.time, value: b.volume, color: volColor(b) });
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
        if (!api.current || ctrl.signal.aborted) return;
        api.current.candles.setData(data);
        api.current.volume.setData(data.map((b) => ({ time: b.time, value: b.volume, color: volColor(b) })));
        api.current.chart.timeScale().fitContent();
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
    if (!api.current) return;
    const markers: SeriesMarker<Time>[] = marks
      .map((m) => ({ m, time: bucket(m.at) }))
      .filter(({ time }) => time >= first)
      .sort((a, b) => a.time - b.time || Number(a.m.selected) - Number(b.m.selected))
      .map(({ m, time }) => ({
        time: time as UTCTimestamp,
        position: m.polarity === "bearish" ? "aboveBar" : "belowBar",
        shape: m.polarity === "bullish" ? "arrowUp" : m.polarity === "bearish" ? "arrowDown" : "circle",
        color: m.selected ? css("--accent") : m.polarity === "bullish" ? css("--bull") : m.polarity === "bearish" ? css("--bear") : css("--ink-faint"),
        size: m.selected ? 2 : 1,
        text: m.selected ? "claim" : undefined,
      }));
    api.current.markers.setMarkers(markers);
  }, [marks, first, barMs]);

  useEffect(() => {
    if (!api.current || !focus || !bars.length) return;
    const t = bucket(focus);
    const span = (barMs / 1000) * 90;
    api.current.chart.timeScale().setVisibleRange({ from: Math.max(first, t - span) as UTCTimestamp, to: Math.min(t + span, bars.at(-1)!.time) as UTCTimestamp });
  }, [focus, bars, barMs, first]);

  const atClaim = focus ? bars.findLast((b) => b.time <= bucket(focus)) : undefined;
  const since = atClaim && last ? ((last.close - atClaim.close) / atClaim.close) * 100 : null;
  const tone = (n: number) => (n > 0 ? "text-bull" : n < 0 ? "text-bear" : "text-ink-soft");

  return (
    <div className="relative min-h-0 flex-1">
      <div className="pointer-events-none absolute top-2 left-3 z-10 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 font-mono text-[12px] tabular-nums">
        <span className="font-sans text-[13px] font-semibold text-ink">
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
    </div>
  );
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
