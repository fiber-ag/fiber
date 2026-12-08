import { candles } from "@/lib/cg-market";
import { pool } from "@/lib/db";

export const dynamic = "force-dynamic";

export type Peek = {
  id: string;
  name: string;
  type: string;
  image: string | null;
  headline: string | null;
  /** Present for tokens with a CoinGecko id: last price, 24h change in percent, and hourly closes over 7 days. */
  market: { price: number; change24h: number | null; points: number[] } | null;
};

/** A small card's worth of an entity: who or what it is and, for a token, its price and last week of hourly closes. */
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("id") ?? "";
  if (!/^[a-z]{1,3}:[\w.-]{1,120}$/.test(id)) return Response.json({ error: "bad id" }, { status: 400 });
  const { rows } = await pool.query(
    `select e.id, e.name, e.type, e.meta->>'coingecko_id' as coin, ei.image_url as image, p.headline
     from entities e left join entity_profiles p on p.entity_id = e.id and p.source <> 'none' left join entity_images ei on ei.entity_id = e.id where e.id = $1`,
    [id],
  );
  const e = rows[0];
  if (!e) return Response.json({ error: "not found" }, { status: 404 });
  let market: Peek["market"] = null;
  if (e.coin) {
    try {
      const closes = (await candles({ kind: "coin", coinId: e.coin }, "1h", 168)).map((k) => k.c).filter(Number.isFinite);
      const last = closes.at(-1);
      const dayAgo = closes.at(-25);
      if (last !== undefined) market = { price: last, change24h: dayAgo ? ((last - dayAgo) / dayAgo) * 100 : null, points: closes };
    } catch (err) {
      console.error("peek market failed", id, err);
    }
  }
  const peek: Peek = { id: e.id, name: e.name, type: e.type, image: e.image ?? null, headline: e.headline ?? null, market };
  return Response.json(peek);
}
