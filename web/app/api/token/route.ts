import { tokenStats } from "@/lib/coingecko";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const symbol = new URL(req.url).searchParams.get("symbol")?.toUpperCase() ?? "";
  if (!/^[A-Z0-9]{1,15}$/.test(symbol)) return Response.json({ error: "symbol must be a ticker" }, { status: 400 });
  try {
    const stats = await tokenStats(symbol);
    return stats ? Response.json(stats) : Response.json({ error: `no CoinGecko asset for ${symbol}` }, { status: 404 });
  } catch (err) {
    console.error("token stats failed", err);
    return Response.json({ error: "CoinGecko unavailable" }, { status: 502 });
  }
}
