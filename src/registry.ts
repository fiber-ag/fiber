import { readFile } from 'node:fs/promises';
import type pg from 'pg';
import type { Db } from './db/pool.ts';
import { fetchSolanaAssets } from './solana-registry.ts';
import { cgHeaders, cgUrl } from './coingecko-api.ts';
import type { EntityType } from './claim.ts';

export type Mode = 'word_ci' | 'exact_cs';
export type AliasRow = { entity_id: string; alias: string; mode: Mode };
export type Entity = {
  id: string;
  type: 'asset' | 'person' | 'org' | 'topic';
  name: string;
  meta: Record<string, unknown>;
  aliases: { alias: string; mode: Mode }[];
};
// What a claim can take a stance on: a coin, or a company listed on a US exchange or as a backed tokenized stock.
export const TRADABLE_SQL = "(e.type = 'asset' or (e.type = 'org' and (nullif(e.meta->>'us_ticker', '') is not null or nullif(e.meta->>'coingecko_stock_id', '') is not null)))";
export function isTradable(e: { type: EntityType; meta?: Record<string, unknown> }): boolean {
  const set = (k: string) => typeof e.meta?.[k] === 'string' && (e.meta[k] as string).length > 0;
  return e.type === 'asset' || (e.type === 'org' && (set('us_ticker') || set('coingecko_stock_id')));
}

export type Coin = { id: string; symbol: string; name: string; market_cap_rank: number | null; image?: string | null };

// Keyed by lowercase alias text; applies to coin names and symbols alike.
// 'exact_cs' keeps an ordinary-word alias only in its capitalised form ("Sky", "SKY", not "sky").
// 'skip' drops the bare alias; symbols still match through their $SYMBOL form.
const AMBIGUOUS: Record<string, Mode | 'skip'> = {
  // common English words, acronyms, or tickers that collide with other markets
  one: 'skip', sun: 'skip', me: 'skip', it: 'skip', ai: 'skip', gas: 'skip', key: 'skip',
  trump: 'skip', nft: 'skip', spx: 'skip', just: 'skip', soon: 'skip', stable: 'skip',
  rain: 'skip', pump: 'skip', night: 'skip', hash: 'skip', sent: 'skip', pearl: 'skip',
  cards: 'skip', cap: 'skip', cash: 'skip', auto: 'skip', met: 'skip', fluid: 'skip',
  useless: 'skip', virtual: 'skip', vision: 'skip', coco: 'skip', lium: 'skip', mon: 'skip',
  derive: 'skip', lit: 'skip',
  // tokenized-stock names would claim every mention of the real company
  nvidia: 'skip', spacex: 'skip', 'circle internet group': 'skip', 'semicon bull 3x etf': 'skip',
  // project names that are also ordinary words
  sky: 'exact_cs', aster: 'exact_cs', midnight: 'exact_cs', gate: 'exact_cs', render: 'exact_cs',
  flare: 'exact_cs', ritual: 'exact_cs', aero: 'exact_cs', kite: 'exact_cs', grass: 'exact_cs',
  plasma: 'exact_cs', sentient: 'exact_cs', beam: 'exact_cs', olympus: 'exact_cs',
  backpack: 'exact_cs', 'the graph': 'exact_cs', iota: 'exact_cs', neo: 'exact_cs',
  bedrock: 'exact_cs', golem: 'exact_cs', quant: 'exact_cs', mantle: 'exact_cs',
  jupiter: 'exact_cs', dash: 'exact_cs', injective: 'exact_cs', gram: 'exact_cs', pol: 'exact_cs',
  lighter: 'exact_cs', compound: 'exact_cs', optimism: 'exact_cs', shuffle: 'exact_cs',
  sonic: 'exact_cs', stacks: 'exact_cs', stellar: 'exact_cs', canton: 'exact_cs',
  avalanche: 'exact_cs', dai: 'exact_cs', 'the sandbox': 'exact_cs', cronos: 'exact_cs', ton: 'exact_cs',
};

const EXTRA_ALIASES: Record<string, string[]> = {
  'the-open-network': ['Toncoin', 'TON'],
  'lido-dao': ['Lido'],
  'polygon-ecosystem-token': ['Polygon', 'MATIC'],
  eigenlayer: ['EigenLayer'],
};

function cleanName(name: string): string {
  return name.replace(/[​-‍﻿]/g, '').replace(/\s*\(.*\)\s*/, '').trim();
}

export function assetEntity(coin: Coin): Entity {
  const name = cleanName(coin.name);
  const symbol = coin.symbol.toUpperCase();
  const aliases = new Map<string, Mode>();
  const add = (alias: string, mode: Mode) => {
    if (aliases.get(alias) !== 'exact_cs') aliases.set(alias, mode);
  };
  for (const n of [name, ...(EXTRA_ALIASES[coin.id] ?? [])]) {
    const rule = AMBIGUOUS[n.toLowerCase()];
    if (n.length > 2 && rule !== 'skip') add(n, rule ?? 'word_ci');
  }
  if (symbol.length > 2 && AMBIGUOUS[symbol.toLowerCase()] !== 'skip') add(symbol, 'exact_cs');
  if (symbol.length > 1) add(`$${symbol}`, 'exact_cs');
  return {
    id: `cg:${coin.id}`,
    type: 'asset',
    name,
    meta: { symbol, coingecko_id: coin.id, market_cap_rank: coin.market_cap_rank, image: coin.image ?? null },
    aliases: [...aliases].map(([alias, mode]) => ({ alias, mode })),
  };
}

export type TreasuryHolder = { id: string; symbol: string | null; name: string; country: string | null };

// Company names that are ordinary words, generic phrases, or another entity's name.
const SKIP_HOLDER_ALIASES = new Set([
  'block', 'bullish', 'treasury', 'moon', 'murano', 'fold', 'tron', 'silvia', 'bitcoin treasury',
  'digital commodities', 'value creation', 'quantum solutions', 'net', 'nakamoto', 'sos',
]);

const HOLDER_EXTRA_ALIASES: Record<string, string[]> = {
  block: ['Block Inc'],
  kindlymd: ['Nakamoto Inc'],
  'space-exploration-technologies-corp': ['SpaceX'],
  'hut-8-mining-corp': ['Hut 8'],
};

const LEGAL_SUFFIX = /[\s,]+(inc|corp|corporation|ltd|limited|holdings?|plc|ag|se|s\.a|sa|a\.s|as|asa|ab|pcl|l\.p|co)\.?$/i;

function holderName(name: string): string {
  let n = cleanName(name);
  while (LEGAL_SUFFIX.test(n)) n = n.replace(LEGAL_SUFFIX, '');
  return n;
}

// Governments (no exchange symbol) get no aliases: a country name would pull most news into triage.
// Company aliases are case-sensitive because names like "American Bitcoin" also read as plain phrases.
export function holderEntity(h: TreasuryHolder): Entity {
  const name = holderName(h.name);
  const aliases = h.symbol
    ? [name, ...(HOLDER_EXTRA_ALIASES[h.id] ?? [])]
        .filter((a) => a.length > 2 && !SKIP_HOLDER_ALIASES.has(a.toLowerCase()))
        .map((alias) => ({ alias, mode: 'exact_cs' as const }))
    : [];
  return {
    id: `o:${h.id}`,
    type: 'org',
    name: h.symbol ? name : cleanName(h.name),
    // Only a ".US" symbol is a US listing: a bare one ("SPCX") or another market's ("DGX.V") is not.
    meta: { coingecko_treasury_id: h.id, ticker: h.symbol, country: h.country, ...(h.symbol?.endsWith('.US') ? { us_ticker: h.symbol.slice(0, -3) } : {}) },
    aliases,
  };
}

async function coingecko<T>(path: string): Promise<T> {
  const res = await fetch(cgUrl(path), {
    headers: cgHeaders(),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`coingecko ${res.status}`);
  return res.json();
}

const fetchTopCoins = () => coingecko<Coin[]>('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=1');

async function fetchTreasuryHolders(): Promise<TreasuryHolder[]> {
  const all: TreasuryHolder[] = [];
  for (let page = 1; ; page++) {
    const rows = await coingecko<TreasuryHolder[]>(`/entities/list?per_page=250&page=${page}`);
    all.push(...rows);
    if (rows.length < 250) return all;
  }
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(new URL(`../registry/${path}`, import.meta.url), 'utf8'));
}

type RegistryEntry = Omit<Entity, 'aliases'> & { aliases: Partial<Record<Mode, string[]>> };

export async function loadHandWritten(): Promise<Entity[]> {
  const entries = await readJson<RegistryEntry[]>('entities.json');
  return entries.map((e) => ({
    ...e,
    meta: e.meta ?? {},
    aliases: (Object.entries(e.aliases) as [Mode, string[]][]).flatMap(([mode, list]) =>
      list.map((alias) => ({ alias, mode })),
    ),
  }));
}

export async function seed(db: Db): Promise<{ entities: number; aliases: number }> {
  const hand = await loadHandWritten();
  const handTreasury = new Set(hand.map((e) => e.meta.coingecko_treasury_id).filter(Boolean));
  const holders = (await fetchTreasuryHolders()).filter((h) => !handTreasury.has(h.id)).map(holderEntity);
  const topCoins = await fetchTopCoins();
  const assets = new Map(topCoins.map((coin) => [coin.id, assetEntity(coin)]));
  for (const { coin, mint, pool } of await fetchSolanaAssets(db, topCoins.find((coin) => coin.id === 'solana'))) {
    const entity = assetEntity(coin);
    if (mint) entity.meta.platforms = { solana: mint };
    if (pool) entity.meta.solana_pool = pool;
    assets.set(coin.id, entity);
  }
  const entities = [...assets.values(), ...holders, ...hand];
  const sources = await readJson<{ id: string; kind: string; url: string; tier: number; about?: string; extract?: 'gate' | 'always' }[]>('sources.json');
  const client = await db.connect();
  try {
    await client.query('begin');
    for (const e of entities) {
      await client.query(
        `insert into entities (id, type, name, meta) values ($1, $2, $3, $4)
         on conflict (id) do update set type = excluded.type, name = excluded.name, meta = excluded.meta`,
        [e.id, e.type, e.name, e.meta],
      );
      // Replace rather than merge so alias-table edits converge on re-seed.
      await client.query('delete from entity_aliases where entity_id = $1', [e.id]);
      await client.query(
        `insert into entity_aliases (entity_id, alias, mode)
         select $1, * from unnest($2::text[], $3::text[])`,
        [e.id, e.aliases.map((a) => a.alias), e.aliases.map((a) => a.mode)],
      );
    }
    // After entities: sources.about references them.
    for (const s of sources) {
      await client.query(
        `insert into sources (id, kind, url, tier, about, extract) values ($1, $2, $3, $4, $5, $6)
         on conflict (id) do update set kind = excluded.kind, url = excluded.url, tier = excluded.tier, about = excluded.about,
                                        extract = excluded.extract`,
        [s.id, s.kind, s.url, s.tier, s.about ?? null, s.extract ?? 'always'],
      );
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
  const [{ entities: n, aliases: a }] = (
    await db.query('select (select count(*) from entities)::int as entities, (select count(*) from entity_aliases)::int as aliases')
  ).rows;
  return { entities: n, aliases: a };
}

// Every alias names its canonical entity: an entity joined to another by alias_of is read as that other one.
export async function loadAliases(db: Db): Promise<AliasRow[]> {
  return (await db.query(
    `select coalesce(c.canonical, a.entity_id) as entity_id, a.alias, a.mode
     from entity_aliases a left join entity_canonical c on c.id = a.entity_id`)).rows;
}

export async function canonical(db: Db | pg.PoolClient, id: string): Promise<string> {
  return (await db.query('select canonical from entity_canonical where id = $1', [id])).rows[0]?.canonical ?? id;
}
