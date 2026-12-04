import { candles, resolveMarket } from "@/lib/cg-market";
import { parseMarketParams } from "@/lib/market-params";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const parsed = parseMarketParams(p);
  if ("error" in parsed) return Response.json(parsed, { status: 400 });
  const limit = Math.min(1000, Math.max(1, Number(p.get("limit")) || 1000));
  try {
    const market = await resolveMarket(parsed.symbol);
    if (!market) return Response.json({ error: `no CoinGecko market for ${parsed.symbol}` }, { status: 404 });
    // `source=coin` asks for CoinGecko's aggregate coin history, which reaches further back than a young pool.
    const from = p.get("source") === "coin" ? { kind: "coin" as const, coinId: market.coinId } : market;
    return Response.json({ market, candles: await candles(from, parsed.interval, limit) });
  } catch (err) {
    console.error("candles failed", err);
    return Response.json({ error: "CoinGecko unavailable" }, { status: 502 });
  }
}
