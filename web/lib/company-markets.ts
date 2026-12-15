import "server-only";
import { pool } from "./db.ts";
import { cached } from "./coingecko.ts";
import { isSolanaAddress } from "./solana-parse.ts";
import { isCompany, type Stance } from "./company-insight.ts";

type Listing = {
  id: string;
  company: string;
  name: string;
  image: string | null;
  symbol: string;
  mint: string;
  underlying: string;
};

type Latest = { company: string; claim: string; speaker: string | null; person: string | null; statement: string; image: string | null; at: string };
type Coverage = Stance & { id: string; name: string; image: string | null; headline: string | null; about: number; d7: number; p7: number };
type Activity = { price: number | null; change: number | null; volume: number | null; updated: string | null };
export type CompanyVoice = { id: string; name: string; image: string | null };
export type CompanyMarket = Coverage & {
  /** Claims a week for the last 12 weeks, oldest first. */
  weeks: number[];
  people: number;
  voices: CompanyVoice[];
  tokens: (Listing & { activity?: Activity })[];
  latest?: Latest;
  treasury?: boolean;
};
const WEEKS = 12;
const ABOUT = `a.rel = 'about' and a.src_kind = 'claim' and a.dst_kind = 'entity' and a.retracted_at is null`;
const NO_COVERAGE = { headline: null, about: 0, d7: 0, p7: 0, bull: 0, bear: 0, neutral: 0, people: 0 };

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

async function latestClaims(stocks: Listing[]) {
  const { rows } = await pool.query<Latest>(`
    select distinct on (a.dst_id) a.dst_id as company, c.id::text as claim,
           p.name as speaker, p.id as person, c.statement, i.image_url as image, c.first_said_at::text as at
    from claims c
    join edges a on a.src_id = c.id::text and a.rel = 'about' and a.retracted_at is null
      and a.src_kind = 'claim' and a.dst_kind = 'entity'
    join entities org on org.id = a.dst_id and (org.type = 'org' or org.id = any($1::text[]))
    left join edges v on v.dst_id = c.id::text and v.rel = 'voices' and v.retracted_at is null
      and v.src_kind = 'entity' and v.dst_kind = 'claim'
    left join entities p on p.id = v.src_id and p.type = 'person'
    left join entity_images i on i.entity_id = p.id
    where c.status = 'live'
    order by a.dst_id, c.first_said_at desc, c.id desc, p.id nulls last`, [stocks.map(stock => stock.company)]);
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
  const stocks = await stockListings();
  const listed = [stocks.map(stock => stock.company)];
  const org = `(e.type = 'org' or e.id = any($1::text[]))`;
  const [coverage, weekly, voices, latest, prices, treasuries] = await Promise.all([
    pool.query<Coverage>(`
      select e.id, e.name, i.image_url as image, p.headline, count(distinct c.id)::int as about,
             count(distinct c.id) filter (where c.first_said_at > now() - interval '7 days')::int as d7,
             count(distinct c.id) filter (where c.first_said_at <= now() - interval '7 days'
               and c.first_said_at > now() - interval '14 days')::int as p7,
             count(distinct c.id) filter (where c.stance_entity_id = e.id and c.stance = 'bullish')::int as bull,
             count(distinct c.id) filter (where c.stance_entity_id = e.id and c.stance = 'bearish')::int as bear,
             count(distinct c.id) filter (where c.stance_entity_id = e.id and c.stance = 'neutral')::int as neutral
      from edges a join claims c on c.id::text = a.src_id and c.status = 'live'
      join entities e on e.id = a.dst_id
      left join entity_images i on i.entity_id = e.id
      left join entity_profiles p on p.entity_id = e.id and p.source <> 'none'
      where ${ABOUT} and ${org}
        and not exists (select 1 from edges al where al.rel = 'alias_of' and al.src_kind = 'entity'
          and al.src_id = e.id and al.retracted_at is null)
      group by e.id, i.image_url, p.headline`, listed),
    pool.query<{ id: string; week: number; n: number }>(`
      select e.id, floor(extract(epoch from now() - c.first_said_at) / 604800)::int as week, count(distinct c.id)::int as n
      from edges a join claims c on c.id::text = a.src_id and c.status = 'live'
      join entities e on e.id = a.dst_id
      where ${ABOUT} and ${org} and c.first_said_at > now() - interval '${WEEKS} weeks' and c.first_said_at <= now()
      group by 1, 2`, listed),
    pool.query<CompanyVoice & { company: string; people: number }>(`
      select company, id, name, image, people from (
        select e.id as company, p.id, p.name, i.image_url as image,
               row_number() over (partition by e.id order by count(distinct c.id) desc, p.name) as rank,
               count(*) over (partition by e.id)::int as people
        from edges a join claims c on c.id::text = a.src_id and c.status = 'live'
        join entities e on e.id = a.dst_id
        join edges v on v.dst_id = a.src_id and v.rel = 'voices' and v.retracted_at is null
          and v.src_kind = 'entity' and v.dst_kind = 'claim'
        join entities p on p.id = v.src_id and p.type = 'person'
        left join entity_images i on i.entity_id = p.id
        where ${ABOUT} and ${org}
        group by e.id, p.id, p.name, i.image_url
      ) ranked where rank <= 4 order by company, rank`, listed),
    latestClaims(stocks),
    activity(stocks),
    pool.query<{ id: string; name: string; image: string | null }>(`
      select distinct e.id, e.name, i.image_url as image
      from treasury_balances b join entities e on e.id = b.entity_id
      left join entity_images i on i.entity_id = e.id
      where b.coin_id = 'solana' and exists (
        select 1 from treasury_splits s where s.coin_id = b.coin_id and s.treasury_id = b.treasury_id)`),
  ]);
  const companies = new Map<string, CompanyMarket>();
  for (const row of coverage.rows) {
    companies.set(row.id, { ...row, weeks: Array(WEEKS).fill(0), people: 0, voices: [], tokens: [], latest: latest.get(row.id) });
  }
  for (const { id, week, n } of weekly.rows) {
    const company = companies.get(id);
    if (company && week >= 0 && week < WEEKS) company.weeks[WEEKS - 1 - week] = n;
  }
  for (const { company: id, people, ...voice } of voices.rows) {
    const company = companies.get(id);
    if (!company) continue;
    company.people = people;
    company.voices.push(voice);
  }
  for (const stock of stocks) {
    const id = stock.company;
    const company: CompanyMarket = companies.get(id) ?? { ...NO_COVERAGE, weeks: [], voices: [], id, name: stock.name, image: stock.image, tokens: [] };
    company.image ??= stock.image;
    company.tokens.push({ ...stock, activity: prices.get(stock.id) });
    companies.set(id, company);
  }
  for (const row of treasuries.rows) {
    const company = companies.get(row.id) ?? { ...NO_COVERAGE, weeks: [], voices: [], ...row, tokens: [] };
    companies.set(row.id, { ...company, treasury: true });
  }
  const onSolana = (c: CompanyMarket) => c.tokens.length > 0 || !!c.treasury;
  return [...companies.values()]
    .filter(c => onSolana(c) || isCompany(c))
    .sort((a, b) => b.d7 - a.d7 || b.about - a.about || Number(onSolana(b)) - Number(onSolana(a)) || a.name.localeCompare(b.name));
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
