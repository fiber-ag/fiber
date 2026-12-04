import { createHash } from 'node:crypto';
import { transaction, type Db } from './db/pool.ts';
import { feedItem, type FeedItem } from './rss.ts';

type NewsRow = { title: string; url: string; posted_at: string; source_name: string };

function apiKey(): string {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new Error('COINGECKO_API_KEY is not set');
  return key;
}

export async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { 'x-cg-pro-api-key': apiKey() }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function parseNews(rows: NewsRow[]): FeedItem[] {
  return rows.flatMap((r) => feedItem(r.url, r.title, '', r.posted_at));
}

export async function fetchNews(url: string): Promise<FeedItem[]> {
  return parseNews(await getJson(url));
}

export type TreasuryTx = {
  date: number;
  source_url: string;
  coin_id: string;
  type: 'buy' | 'sell';
  holding_net_change: number;
  transaction_value_usd: number | null;
  holding_balance: number;
  average_entry_value_usd: number | null;
};

export type TreasuryCompany = { entity_id: string; name: string; treasury_id: string };
export type Coin = { entity_id: string; symbol: string };

const MAJOR_USD = 100_000_000;
const num = (n: number) => Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const usd = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(1)}B` : `$${(n / 1e6).toFixed(1)}M`);

// The API reports a balance and its change, not trades: a rise can be purchases, staking rewards or a
// reclassification, so the text says "reported holdings rose", never "bought". Each row has one date, the
// balance date (no disclosure date is provided), so the text says "as of" it.
// The generated line is data, not speech: it goes in the item body and the quote stays empty.
export function treasurySignal(company: TreasuryCompany, coin: Coin | null, tx: TreasuryTx) {
  const symbol = coin?.symbol ?? tx.coin_id.toUpperCase();
  const up = tx.holding_net_change >= 0;
  const verb = up ? 'rose' : 'fell';
  const change = `${num(tx.holding_net_change)} ${symbol}`;
  const asOf = new Date(tx.date).toISOString().slice(0, 10);
  const value = tx.transaction_value_usd ? `reported value ${usd(tx.transaction_value_usd)}` : '';
  const price = tx.average_entry_value_usd && tx.average_entry_value_usd > 0
    ? `reported average price $${num(tx.average_entry_value_usd)}` : '';
  const body = [`Reported balance ${num(tx.holding_balance)} ${symbol} as of ${asOf}`, `change ${up ? '+' : '-'}${change}`, value, price]
    .filter(Boolean).join('; ');
  return {
    id: createHash('sha256').update(`treasury:${company.treasury_id}:${tx.coin_id}:${tx.date}:${tx.holding_net_change}`).digest('hex'),
    item: {
      url: tx.source_url,
      title: `${company.name} reported ${symbol} holdings ${verb} by ${num(tx.holding_net_change)}`,
      body: `${body}.`,
      published_at: new Date(tx.date),
    },
    statement: `${company.name} reported holdings ${verb} by ${change} to ${num(tx.holding_balance)} ${symbol} as of ${asOf}${value ? ` (${value})` : ''}.`,
    quote: '',
    polarity: up ? 'bullish' : 'bearish',
    // ponytail: flat USD cut; size relative to the company's balance would rank small holders fairly.
    major: (tx.transaction_value_usd ?? 0) >= MAJOR_USD,
    entities: [
      { entity_id: company.entity_id, role: 'subject' },
      ...(coin ? [{ entity_id: coin.entity_id, role: 'mentioned' }] : []),
    ],
  };
}

// Only recent transactions, so the first poll does not flood the feed with years of history.
export async function ingestTreasury(db: Db, sourceId: string, base: string, sinceMs = 30 * 86_400_000) {
  const companies: TreasuryCompany[] = (await db.query(
    `select id as entity_id, name, meta->>'coingecko_treasury_id' as treasury_id
     from entities where meta ? 'coingecko_treasury_id' order by id`,
  )).rows;
  const coins = new Map<string, Coin>((await db.query(
    `select meta->>'coingecko_id' as cg, id as entity_id, meta->>'symbol' as symbol from entities where type = 'asset'`,
  )).rows.map((r) => [r.cg, { entity_id: r.entity_id, symbol: r.symbol }]));
  let fetched = 0;
  let inserted = 0;
  const failed: string[] = [];
  const queue = [...companies];
  const worker = async () => {
    for (let company = queue.shift(); company; company = queue.shift()) {
      try {
        const r = await ingestCompany(company);
        fetched += r.fetched;
        inserted += r.inserted;
      } catch (err) {
        failed.push(`${company.treasury_id} (${(err as Error).message})`);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return { companies: companies.length, fetched, inserted, failed };

  async function ingestCompany(company: TreasuryCompany) {
    let fetched = 0;
    let inserted = 0;
    const all: TreasuryTx[] = (await getJson(`${base}/${company.treasury_id}/transaction_history`)).transactions ?? [];
    const txs = all.filter((t) => t.date >= Date.now() - sinceMs);
    fetched += txs.length;
    for (const tx of txs) {
      const s = treasurySignal(company, coins.get(tx.coin_id) ?? null, tx);
      const ids = s.entities.map((e) => e.entity_id);
      const added = await transaction(db, async (client) => {
        const res = await client.query(
          `insert into items (id, source_id, url, title, body, published_at, triage)
           values ($1, $2, $3, $4, $5, $6, 'in')
           on conflict (id) do update set title = excluded.title, body = excluded.body
           returning (xmax = 0) as inserted`,
          [s.id, sourceId, s.item.url, s.item.title, s.item.body, s.item.published_at],
        );
        if (!res.rows[0].inserted) {
          // Seen before: refresh the generated wording so older rows follow the current template.
          await client.query(`update signals set statement = $2, quote = $3 where item_id = $1`, [s.id, s.statement, s.quote]);
          return false;
        }
        await client.query(
          `insert into item_mentions (item_id, entity_id, alias) select $1, unnest($2::text[]), 'coingecko'`,
          [s.id, ids],
        );
        const { rows: [{ id }] } = await client.query(
          `insert into signals (item_id, statement, kind, polarity, specific, novel, major, speaker_entity_id, quote, quote_verified, status)
           values ($1, $2, 'announcement', $3, true, true, $4, $5, $6, true, 'ok') returning id`,
          [s.id, s.statement, s.polarity, s.major, company.entity_id, s.quote],
        );
        await client.query(
          `insert into signal_entities (signal_id, entity_id, role) select $1, * from unnest($2::text[], $3::text[])`,
          [id, ids, s.entities.map((e) => e.role)],
        );
        return true;
      });
      if (added) inserted++;
    }
    return { fetched, inserted };
  }
}
