import { resolveMarket } from "@/lib/cg-market";
import { subscribe } from "@/lib/cg-stream";
import { parseMarketParams } from "@/lib/market-params";

export const dynamic = "force-dynamic";

/** Comments every 15s keep proxies from closing a quiet stream. */
const HEARTBEAT_MS = 15_000;

/** Relays the server's CoinGecko WebSocket to the browser as server-sent events, so the API key never leaves the server. */
export async function GET(req: Request) {
  const parsed = parseMarketParams(new URL(req.url).searchParams);
  if ("error" in parsed) return Response.json(parsed, { status: 400 });
  const market = await resolveMarket(parsed.symbol);
  if (!market) return Response.json({ error: `no CoinGecko market for ${parsed.symbol}` }, { status: 404 });

  const enc = new TextEncoder();
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (s: string) => {
        try {
          controller.enqueue(enc.encode(s));
        } catch {
          stop();
        }
      };
      const unsubscribe = subscribe(market, parsed.interval, (ev) => write(`data: ${JSON.stringify(ev)}\n\n`));
      const beat = setInterval(() => write(": ping\n\n"), HEARTBEAT_MS);
      stop = () => {
        clearInterval(beat);
        unsubscribe();
      };
      write(": open\n\n");
      req.signal.addEventListener("abort", () => {
        stop();
        try {
          controller.close();
        } catch {}
      }, { once: true });
    },
    cancel: () => stop(),
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" } });
}
