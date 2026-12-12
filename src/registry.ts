import { readFile } from 'node:fs/promises';
import type pg from 'pg';
import type { Db } from './db/pool.ts';
import { fetchSolanaAssets } from './solana-registry.ts';
import { cgHeaders, cgUrl } from './coingecko-api.ts';
import type { EntityType } from './claim.ts';
import { entityId } from './pipeline/new-entities.ts';
import { syncSeeds } from './x/crowd.ts';

export type Mode = 'word_ci' | 'exact_cs';
export type AliasRow = { entity_id: string; alias: string; mode: Mode };
export type Entity = {
  id: string;
  type: 'asset' | 'person' | 'org' | 'topic';
  name: string;
  meta: Record<string, unknown>;
  aliases: { alias: string; mode: Mode }[];
};
// CoinGecko ids of backed tokenized stocks. Fiber reads stocks on Solana only: xStocks and Ondo carry a Solana mint,
// bStocks live on BNB Chain alone, so a tokenized stock without a mint in meta.platforms.solana is not tradable here.
export const TOKENIZED_STOCK_ID = /-(xstocks?|ondo-tokenized-stock|bstocks|bstocks-tokenized-stock)$/;
// An asset row `e` that is not a tokenized stock stranded off Solana.
export const ON_SOLANA_SQL = `not (coalesce(e.meta->>'coingecko_id', '') ~ '${TOKENIZED_STOCK_ID.source}' and e.meta#>>'{platforms,solana}' is null)`;
// What a claim can take a stance on: a coin, or a company listed on a US exchange or as a backed tokenized stock.
export const TRADABLE_SQL = `((e.type = 'asset' and ${ON_SOLANA_SQL}) or (e.type = 'org' and (nullif(e.meta->>'us_ticker', '') is not null or nullif(e.meta->>'coingecko_stock_id', '') is not null)))`;
export function isTradable(e: { type: EntityType; meta?: Record<string, unknown> }): boolean {
  const set = (k: string) => typeof e.meta?.[k] === 'string' && (e.meta[k] as string).length > 0;
  if (e.type === 'asset') {
    const mint = (e.meta?.platforms as { solana?: unknown } | undefined)?.solana;
    return !(TOKENIZED_STOCK_ID.test(String(e.meta?.coingecko_id ?? '')) && !mint);
  }
  return e.type === 'org' && (set('us_ticker') || set('coingecko_stock_id'));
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
  // a wrapper name that would become a duplicate org (Circle is o:circle) or is no company at all
  'circle internet group': 'skip', 'semicon bull 3x etf': 'skip',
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

const XSTOCK_ID = /-xstocks?$/;
const underlying = (e: Entity) => e.name.replace(/\s*xStock$/, '').toLowerCase();
// Wrappers CoinGecko names after the bare company ("Anthropic", "OpenAI"): Ondo and bStocks tokenized stocks, pre-IPO and Backpack tokens.
const COMPANY_WRAPPER_ID = /-(ondo-tokenized-stock|bstocks?|bstocks-tokenized-stock|pre-ipo|backpack-securities)$/;

/** Entities that already own a name (keyed by lowercase alias) or an id, which companiesOfWrappers must not create again. */
export function heldEntities(entities: Entity[]): Map<string, Entity> {
  return new Map(entities.flatMap((e) => [[e.id, e] as const, ...e.aliases.map((a) => [a.alias.toLowerCase(), e] as const)]));
}

/**
 * A company mention means the company, not a token wrapping its shares: each wrapper's bare-name alias moves to an org
 * for that company, which prices through the company's Solana xStock when it has one. A company with only an xStock gets
 * that org too, named by the bare company name. A name another entity already holds (`held`, keyed by lowercase alias)
 * makes no new org, and neither does an org id another entity already has (`held` is keyed by id too): that entity, when
 * an org, takes the xStock instead. Wrappers keep their tickers, so text that names the instrument still finds it.
 */
export function companiesOfWrappers(assets: Entity[], held: Map<string, Entity>): Entity[] {
  const xstock = new Map(assets.filter((e) => XSTOCK_ID.test(String(e.meta.coingecko_id)) && (e.meta.platforms as { solana?: string } | undefined)?.solana)
    .map((e) => [underlying(e), e]));
  const orgs = new Map<string, Entity>();
  const company = (name: string, aliases: Entity['aliases']) => {
    const key = name.toLowerCase();
    const stock = xstock.get(key)?.meta.coingecko_id;
    const holder = held.get(key) ?? held.get(entityId('org', name));
    if (holder) {
      if (stock && holder.type === 'org') holder.meta.coingecko_stock_id ??= stock;
      return;
    }
    if (!aliases.length || orgs.has(key)) return;
    orgs.set(key, { id: entityId('org', name), type: 'org', name, meta: stock ? { coingecko_stock_id: stock } : {}, aliases });
  };
  for (const e of assets) {
    if (!COMPANY_WRAPPER_ID.test(String(e.meta.coingecko_id))) continue;
    const bare = e.aliases.filter((a) => a.alias.toLowerCase() === e.name.toLowerCase());
    e.aliases = e.aliases.filter((a) => !bare.includes(a));
    company(e.name, bare);
  }
  for (const x of xstock.values()) {
    const name = x.name.replace(/\s*xStock$/, '');
    const rule = AMBIGUOUS[name.toLowerCase()];
    company(name, name.length > 2 && rule !== 'skip' ? [{ alias: name, mode: rule ?? 'word_ci' }] : []);
  }
  return [...orgs.values()];
}

// Bridged and wrapped copies of a coin (Solana Bridged TRX, Wrapped SOL), whose ticker belongs to the native coin.
const DERIVED_ID = /bridged|wrapped/;

/** An alias two assets share stays with the native coin over a bridged or wrapped copy, whatever their ranks, then with the better-ranked one. */
export function dedupeAssetAliases(assets: Entity[]): Entity[] {
  const rank = (e: Entity) => (e.meta.market_cap_rank as number | null) ?? Infinity;
  const derived = (e: Entity) => (DERIVED_ID.test(String(e.meta.coingecko_id)) ? 1 : 0);
  const taken = new Set<string>();
  for (const e of [...assets].sort((a, b) => derived(a) - derived(b) || rank(a) - rank(b))) {
    e.aliases = e.aliases.filter((a) => !taken.has(a.alias.toLowerCase()));
    for (const a of e.aliases) taken.add(a.alias.toLowerCase());
  }
  return assets;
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
  const orgs = companiesOfWrappers([...assets.values()], heldEntities([...holders, ...hand]));
  const entities = [...dedupeAssetAliases([...assets.values()]), ...orgs, ...holders, ...hand];
  const sources = await readJson<{ id: string; kind: string; url: string; tier: number; about?: string; extract?: 'gate' | 'always'; speech?: boolean }[]>('sources.json');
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
        // speech is the operator's switch (`fiber speech on|off`): the registry only sets it for a new source.
        `insert into sources (id, kind, url, tier, about, extract, speech) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (id) do update set kind = excluded.kind, url = excluded.url, tier = excluded.tier, about = excluded.about,
                                        extract = excluded.extract`,
        [s.id, s.kind, s.url, s.tier, s.about ?? null, s.extract ?? 'always', s.speech ?? s.kind === 'stream'],
      );
    }
    await retireMissingSources(client, sources.map((s) => s.id));
    await relinkToXStocks(client, entities.filter((e) => e.type === 'asset'));
    await syncSeeds(client);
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

// A source missing from registry/sources.json stops being polled; its items and claims stay.
export async function retireMissingSources(db: Db | pg.PoolClient, ids: string[]): Promise<void> {
  await db.query('update sources set retired_at = case when id = any($1) then null else coalesce(retired_at, now()) end', [ids]);
}

/**
 * Claims linked to another wrapper of a company that has an xStock move to the xStock: the old about edge is retracted,
 * a new one added, the stance follows, and the wrapper's price moves are dropped for the moves job to redo on the xStock.
 * Safe to rerun: a second pass finds no active edge to move.
 */
export async function relinkToXStocks(db: Db | pg.PoolClient, assets: Entity[]): Promise<number> {
  const xstock = new Map(assets.filter((e) => XSTOCK_ID.test(String(e.meta.coingecko_id))).map((e) => [underlying(e), e]));
  let moved = 0;
  for (const e of assets) {
    const id = String(e.meta.coingecko_id);
    const to = TOKENIZED_STOCK_ID.test(id) && !XSTOCK_ID.test(id) ? xstock.get(underlying(e)) : undefined;
    if (!to) continue;
    const { rows } = await db.query<{ claim_id: string }>(
      `with old as (
         update edges set retracted_at = now()
         where rel = 'about' and src_kind = 'claim' and dst_kind = 'entity' and dst_id = $1 and retracted_at is null
         returning src_id, confidence, meta, call_id
       ), added as (
         insert into edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id)
         select 'claim', src_id, 'about', 'entity', $2, confidence, meta, call_id from old
         on conflict do nothing
       )
       select src_id as claim_id from old`,
      [e.id, to.id],
    );
    if (!rows.length) continue;
    const ids = rows.map((r) => r.claim_id);
    await db.query('update claims set stance_entity_id = $2 where stance_entity_id = $1 and id::text = any($3)', [e.id, to.id, ids]);
    await db.query('delete from claim_moves where target = $1 and claim_id::text = any($2)', [`coin:${id}`, ids]);
    console.log(`relinked ${rows.length} claims ${e.id} -> ${to.id}`);
    moved += rows.length;
  }
  return moved;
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
