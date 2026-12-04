import "server-only";
import type { Market, PriceEvent } from "./market.ts";
import type { Interval } from "./terminal.ts";

type Channel = "CGSimplePrice" | "OnchainOHLCV";
type Listener = (ev: PriceEvent) => void;
type Sub = { channel: Channel; set: object; unset: object; listeners: Set<Listener> };

const STREAM_URL = "wss://stream.coingecko.com/v1";
/** With nobody watching, the socket closes after this long so it costs nothing. */
const IDLE_CLOSE_MS = 60_000;

/** One socket per server process, shared by every viewer; kept on globalThis so dev reloads do not leak sockets. */
type State = { ws: WebSocket | null; ready: Set<Channel>; subs: Map<string, Sub>; retry: number; idle?: ReturnType<typeof setTimeout> };
const g = globalThis as unknown as { fiberCgStream?: State };
const state: State = (g.fiberCgStream ??= { ws: null, ready: new Set(), subs: new Map(), retry: 0 });

const identifier = (channel: Channel) => JSON.stringify({ channel });
const send = (msg: object) => state.ws?.readyState === WebSocket.OPEN && state.ws.send(JSON.stringify(msg));
const message = (channel: Channel, data: object) => send({ command: "message", identifier: identifier(channel), data: JSON.stringify(data) });

function keyOf(market: Market, interval: Interval): string {
  return market.kind === "pool" ? `g3:${market.network}:${market.pool}:${interval}:${market.side}` : `c1:${market.coinId}`;
}

function connect() {
  const key = process.env.COINGECKO_API_KEY;
  if (!key || state.ws) return;
  // Node's WebSocket takes headers, which keeps the key out of URLs and logs.
  const ws = new WebSocket(STREAM_URL, { headers: { "x-cg-pro-api-key": key } } as unknown as string[]);
  state.ws = ws;
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.type === "welcome") {
      state.retry = 0;
      for (const channel of ["CGSimplePrice", "OnchainOHLCV"] as const) send({ command: "subscribe", identifier: identifier(channel) });
      return;
    }
    if (m.type === "confirm_subscription") {
      const channel: Channel = JSON.parse(m.identifier).channel;
      state.ready.add(channel);
      for (const sub of state.subs.values()) if (sub.channel === channel) message(channel, sub.set);
      return;
    }
    if (typeof m.code === "number" && m.code >= 4000) console.warn("coingecko stream:", m.code, m.message);
    if (m.ch === "G3") {
      const sub = state.subs.get(`g3:${m.n}:${m.pa}:${m.i}:${m.to}`);
      const candle = { t: m.t, o: m.o, h: m.h, l: m.l, c: m.c, v: m.v ?? 0 };
      if (sub && [m.t, m.o, m.h, m.l, m.c].every(Number.isFinite)) for (const l of sub.listeners) l({ kind: "candle", candle });
    } else if (m.c === "C1") {
      const sub = state.subs.get(`c1:${m.i}`);
      if (sub && Number.isFinite(m.p)) for (const l of sub.listeners) l({ kind: "tick", t: m.t, price: m.p });
    }
  };
  ws.onclose = (ev) => {
    console.warn(`coingecko stream closed (${ev.code}${ev.reason ? ` ${ev.reason}` : ""}); ${state.subs.size} subscriptions`);
    state.ws = null;
    state.ready.clear();
    if (state.subs.size === 0) return;
    const delay = Math.min(30_000, 1000 * 2 ** state.retry++);
    setTimeout(connect, delay);
  };
  ws.onerror = () => ws.close();
}

/** Streams live prices for a market until the returned function is called. */
export function subscribe(market: Market, interval: Interval, listener: Listener): () => void {
  clearTimeout(state.idle);
  const key = keyOf(market, interval);
  let sub = state.subs.get(key);
  if (!sub) {
    sub =
      market.kind === "pool"
        ? {
            channel: "OnchainOHLCV",
            set: { "network_id:pool_addresses": [`${market.network}:${market.pool}`], interval, token: market.side, action: "set_pools" },
            unset: { "network_id:pool_addresses": [`${market.network}:${market.pool}`], interval, token: market.side, action: "unset_pools" },
            listeners: new Set(),
          }
        : { channel: "CGSimplePrice", set: { coin_id: [market.coinId], action: "set_tokens" }, unset: { coin_id: [market.coinId], action: "unset_tokens" }, listeners: new Set() };
    state.subs.set(key, sub);
    if (state.ready.has(sub.channel)) message(sub.channel, sub.set);
  }
  sub.listeners.add(listener);
  connect();

  return () => {
    const s = state.subs.get(key);
    if (!s) return;
    s.listeners.delete(listener);
    if (s.listeners.size) return;
    state.subs.delete(key);
    if (state.ready.has(s.channel)) message(s.channel, s.unset);
    if (state.subs.size === 0) {
      state.idle = setTimeout(() => state.subs.size === 0 && state.ws?.close(), IDLE_CLOSE_MS);
    }
  };
}
