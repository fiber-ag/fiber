import { transaction, type Db } from './db/pool.ts';
import { getJson, type TreasuryTx } from './coingecko.ts';
import { SOL_MINT } from './solana-registry.ts';

// Orca SOL/USDC whirlpool, the deepest SOL/USDC pool on Solana in CoinGecko onchain data (checked 2026-12-04).
// ponytail: pinned by hand; Phase 1 pool pinning can replace it.
export const SOL_USDC_POOL = 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE';
// Demo issuers: three that grew, two that reduced (SkyAI sold all its SOL, Remixpoint sold out in 2026-09).
export const DEMO_ISSUERS = ['forward-industries', 'defi-dev', 'galaxy-digital-holdings-ltd', 'sharps-technology', 'remixpoint'];
// A close older than this is not "the price at" a balance date.
const MAX_STALE_DAYS = 3;

export type Candle = { day: string; open: number; high: number; low: number; close: number; volume_usd: number };
export type Balance = { balance_date: string; balance: number; net_change: number; source_url: string };

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// Between two reported balances: SOL added or removed valued at the end price, plus the price move on the
// starting units. The two parts add up exactly to endUnits*endPrice - startUnits*startPrice.
export function valueSplit(start: { units: number; price: number }, end: { units: number; price: number }) {
  const unitsEffectUsd = (end.units - start.units) * end.price;
  const priceEffectUsd = start.units * (end.price - start.price);
  return { unitsEffectUsd, priceEffectUsd, totalUsd: unitsEffectUsd + priceEffectUsd };
}

// GeckoTerminal OHLCV rows are [unix seconds, o, h, l, c, volume], newest first. A daily candle is complete
// once its day has ended; the one still in progress has no close yet.
export function parseCandles(rows: number[][], nowMs = Date.now()): Candle[] {
  return rows
    .filter(([t]) => t * 1000 + 86_400_000 <= nowMs)
    .map(([t, open, high, low, close, volume_usd]) => ({ day: isoDay(t * 1000), open, high, low, close, volume_usd }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

// Candles sorted oldest first. The close of day D is the price at the end of D, so a balance "as of D" uses it.
export function closeAt(candles: Candle[], day: string): { day: string; close: number } | null {
  let hit: Candle | undefined;
  for (const c of candles) {
    if (c.day > day) break;
    hit = c;
  }
  if (!hit || Date.parse(day) - Date.parse(hit.day) > MAX_STALE_DAYS * 86_400_000) return null;
  return { day: hit.day, close: hit.close };
}

// The API lists newest first; on a date with several rows the first one listed is the final balance.
export function parseBalances(txs: TreasuryTx[], coinId: string): Balance[] {
  const byDay = new Map<string, Balance>();
  for (const t of txs) {
    if (t.coin_id !== coinId) continue;
    const day = isoDay(t.date);
    if (!byDay.has(day)) {
      byDay.set(day, { balance_date: day, balance: t.holding_balance, net_change: t.holding_net_change, source_url: t.source_url });
    }
  }
  // A date's final balance and the API's per-row change can disagree when the date has several rows,
  // so the change is the step between consecutive kept balances.
  const sorted = [...byDay.values()].sort((a, b) => a.balance_date.localeCompare(b.balance_date));
  return sorted.map((b, i) => (i ? { ...b, net_change: b.balance - sorted[i - 1].balance } : b));
}

export function splits(balances: Balance[], candles: Candle[]) {
  return balances.slice(1).map((end, i) => {
    const start = balances[i];
    const p0 = closeAt(candles, start.balance_date);
    const p1 = closeAt(candles, end.balance_date);
    const s = p0 && p1 ? valueSplit({ units: start.balance, price: p0.close }, { units: end.balance, price: p1.close }) : null;
    return {
      start_date: start.balance_date,
      end_date: end.balance_date,
      start_units: start.balance,
      end_units: end.balance,
      start_price: p0?.close ?? null,
      end_price: p1?.close ?? null,
      start_price_day: p0?.day ?? null,
      end_price_day: p1?.day ?? null,
      units_effect_usd: s?.unitsEffectUsd ?? null,
      price_effect_usd: s?.priceEffectUsd ?? null,
      total_usd: s?.totalUsd ?? null,
      end_source_url: end.source_url,
    };
  });
}

// Pages back through the pool's daily candles until the API returns none (it keeps ~7 months for this pool).
async function fetchCandles(pool: string): Promise<Candle[]> {
  const rows: number[][] = [];
  let before = '';
  for (let page = 0; page < 10; page++) {
    const o = await getJson(`/onchain/networks/solana/pools/${pool}/ohlcv/day?limit=1000&currency=usd&token=${SOL_MINT}${before}`);
    const list: number[][] = o.data?.attributes?.ohlcv_list ?? [];
    const fresh = list.filter((r) => !rows.some((x) => x[0] === r[0]));
    if (!fresh.length) break;
    rows.push(...fresh);
    before = `&before_timestamp=${Math.min(...fresh.map((r) => r[0]))}`;
  }
  return parseCandles(rows);
}

export async function backfillTreasury(db: Db, ids: string[] = DEMO_ISSUERS, coinId = 'solana', pool = SOL_USDC_POOL) {
  const candles = await fetchCandles(pool);
  await transaction(db, async (client) => {
    for (const c of candles) {
      await client.query(
        `insert into pool_candles (network, pool, day, open, high, low, close, volume_usd) values ('solana', $1, $2, $3, $4, $5, $6, $7)
         on conflict (network, pool, day) do update set open = excluded.open, high = excluded.high, low = excluded.low,
           close = excluded.close, volume_usd = excluded.volume_usd, fetched_at = now()`,
        [pool, c.day, c.open, c.high, c.low, c.close, c.volume_usd],
      );
    }
  });
  const issuers: { id: string; balances: number; splits: number; priced: number }[] = [];
  for (const id of ids) {
    const h = await getJson(`/public_treasury/${id}/transaction_history?coin_ids=${coinId}`);
    const balances = parseBalances(h.transactions ?? [], coinId);
    const rows = splits(balances, candles);
    await transaction(db, async (client) => {
      const entity = (await client.query(`select id from entities where meta->>'coingecko_treasury_id' = $1`, [id])).rows[0]?.id ?? null;
      await client.query('delete from treasury_balances where treasury_id = $1 and coin_id = $2', [id, coinId]);
      for (const b of balances) {
        await client.query(
          `insert into treasury_balances (treasury_id, coin_id, entity_id, balance_date, balance, net_change, source_url)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [id, coinId, entity, b.balance_date, b.balance, b.net_change, b.source_url],
        );
      }
      await client.query('delete from treasury_splits where treasury_id = $1 and coin_id = $2', [id, coinId]);
      for (const r of rows) {
        await client.query(
          `insert into treasury_splits (treasury_id, coin_id, pool, start_date, end_date, start_units, end_units, start_price, end_price,
             start_price_day, end_price_day, units_effect_usd, price_effect_usd, total_usd, end_source_url)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [id, coinId, pool, r.start_date, r.end_date, r.start_units, r.end_units, r.start_price, r.end_price,
            r.start_price_day, r.end_price_day, r.units_effect_usd, r.price_effect_usd, r.total_usd, r.end_source_url],
        );
      }
    });
    issuers.push({ id, balances: balances.length, splits: rows.length, priced: rows.filter((r) => r.total_usd !== null).length });
  }
  return { candles: candles.length, first: candles[0]?.day ?? null, last: candles.at(-1)?.day ?? null, issuers };
}
