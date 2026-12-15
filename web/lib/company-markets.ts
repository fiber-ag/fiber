import "server-only";
import { pool } from "./db.ts";
import { cached } from "./coingecko.ts";
import { listVoices } from "./claims.ts";
import { isSolanaAddress } from "./solana-parse.ts";

type Listing = {
  id: string;
  company: string;
  name: string;
  image: string | null;
  symbol: string;
  mint: string;
  underlying: string;
};

type Opinion = { company: string; claim: string; speaker: string; person: string; statement: string; image: string | null; at: string };
type Activity = { price: number | null; change: number | null; volume: number | null; updated: string | null };
export type CompanyMarket = {
  id: string;
  name: string;
  image: string | null;
  about: number;
  tokens: (Listing & { activity?: Activity })[];
  opinion?: Opinion;
  treasury?: boolean;
};

export async function stockListings() {
  const { rows } = await pool.query<Listing>(`
    with stocks as (
      select id, regexp_replace(name, ' xStocks?$', '', 'i') as underlying,
             meta->>'coingecko_id' as coin, upper(meta->>'symbol') as symbol,
             meta#>>'{platforms,solana}' as mint, meta->>'image' as image
      from entities where type = 'asset' and meta#>>'{platforms,solana}' is not null
        and meta->>'coingecko_id' ~ '-(xstocks?|ondo-tokenized-stock|bstocks|bstocks-tokenized-stock)$'
    )
    select s.coin as id, s.mint, s.symbol, s.underlying,
           coalesce(org.id, s.id) as company, coalesce(org.name, s.underlying) as name,
           coalesce(i.image_url, s.image) as image
    from stocks s
    left join lateral (
      select e.id, e.name from entities e
      left join stocks primary_stock on primary_stock.coin = e.meta->>'coingecko_stock_id'
      where e.type = 'org' and (primary_stock.coin = s.coin
        or lower(primary_stock.underlying) = lower(s.underlying) or lower(e.name) = lower(s.underlying))
      order by (primary_stock.coin = s.coin) desc nulls last, e.id limit 1
    ) org on true
    left join entity_images i on i.entity_id = org.id
    order by s.coin`);
  return rows.filter(row => row.symbol && isSolanaAddress(row.mint));
}

async function opinions() {
  const { rows } = await pool.query<Opinion>(`
    select distinct on (a.dst_id) a.dst_id as company, c.id::text as claim,
           p.name as speaker, p.id as person, c.statement, i.image_url as image, c.first_said_at::text as at
    from claims c
    join edges a on a.src_id = c.id::text and a.rel = 'about' and a.retracted_at is null
      and a.src_kind = 'claim' and a.dst_kind = 'entity'
    join entities org on org.id = a.dst_id and org.type = 'org'
    join edges v on v.dst_id = c.id::text and v.rel = 'voices' and v.retracted_at is null
      and v.src_kind = 'entity' and v.dst_kind = 'claim'
    join entities p on p.id = v.src_id and p.type = 'person'
    left join entity_images i on i.entity_id = p.id
    where c.kind = 'opinion' and c.status = 'live'
    order by a.dst_id, c.first_said_at desc, c.id desc, v.id`);
  return new Map(rows.map(r => [r.company, r]));
}

export async function activity(stocks: Listing[]) {
  const values = new Map<string, Activity>();
  const number = (n: unknown) => typeof n === "number" && Number.isFinite(n) ? n : null;
  for (let i = 0; i < stocks.length; i += 100) {
    const ids = stocks.slice(i, i + 100).map(s => encodeURIComponent(s.id)).join(",");
    const rows = await cached(`/coins/markets?vs_currency=usd&ids=${ids}&per_page=100`, 60_000).catch(() => null);
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      values.set(r.id, {
        price: number(r.current_price), change: number(r.price_change_percentage_24h),
        volume: number(r.total_volume), updated: r.last_updated ?? null,
      });
    }
  }
  return values;
}

export async function companyMarkets() {
  const [orgs, views, { stocks, prices }, treasuries] = await Promise.all([
    listVoices(["org"]), opinions(),
    stockListings().then(async stocks => ({ stocks, prices: await activity(stocks) })),
    pool.query<{ id: string; name: string; image: string | null }>(`
      select distinct e.id, e.name, i.image_url as image
      from treasury_balances b join entities e on e.id = b.entity_id
      left join entity_images i on i.entity_id = e.id
      where b.coin_id = 'solana' and exists (
        select 1 from treasury_splits s where s.coin_id = b.coin_id and s.treasury_id = b.treasury_id)`),
  ]);
  const companies = new Map<string, CompanyMarket>();
  for (const { id, name, image, about } of orgs) {
    companies.set(id, { id, name, image, about, tokens: [], opinion: views.get(id) });
  }
  for (const stock of stocks) {
    const id = stock.company;
    const company: CompanyMarket = companies.get(id) ?? { id, name: stock.name, image: stock.image, about: 0, tokens: [] };
    company.image ??= stock.image;
    company.tokens.push({ ...stock, activity: prices.get(stock.id) });
    companies.set(id, company);
  }
  for (const row of treasuries.rows) {
    const company = companies.get(row.id) ?? { ...row, about: 0, tokens: [] };
    companies.set(row.id, { ...company, treasury: true });
  }
  return [...companies.values()].sort((a, b) =>
    Number(!!b.tokens.length || !!b.opinion || !!b.treasury) - Number(!!a.tokens.length || !!a.opinion || !!a.treasury)
    || b.about - a.about || a.name.localeCompare(b.name));
}

export type TopVoice = { id: string; name: string; image: string | null; count: number };

/** People with the most live statements about an entity. */
export async function topVoices(entity: string, limit = 5) {
  const { rows } = await pool.query<TopVoice>(`
    select p.id, p.name, i.image_url as image, count(distinct c.id)::int as count
    from claims c
    join edges a on a.src_id = c.id::text and a.rel = 'about' and a.retracted_at is null
      and a.src_kind = 'claim' and a.dst_kind = 'entity' and a.dst_id = $1
    join edges v on v.dst_id = c.id::text and v.rel = 'voices' and v.retracted_at is null
      and v.src_kind = 'entity' and v.dst_kind = 'claim'
    join entities p on p.id = v.src_id and p.type = 'person'
    left join entity_images i on i.entity_id = p.id
    where c.status = 'live'
    group by p.id, p.name, i.image_url
    order by count desc, p.name limit $2`, [entity, limit]);
  return rows;
}
