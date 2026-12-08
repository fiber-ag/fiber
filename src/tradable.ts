import { coingeckoToolMap, pickCoinGeckoTools } from './tools/coingecko.ts';
import type { AgentTool } from './tools/types.ts';

// What the arguments agent may look up before it puts a stance on an org not yet known to be tradable.
export const STANCE_COINGECKO_TOOLS = pickCoinGeckoTools(['coingecko_search', 'coingecko_coin_detail', 'coingecko_entities_list']);

const TOKENIZED_ID = /-(xstock|ondo-tokenized-stock|bstocks|bstocks-tokenized-stock)$/;
const TOKENIZED_NAME = /(xStock|\(Ondo Tokenized Stock\)|\(bStocks Tokenized Stock\))$/;
const UNDERLYING_SUFFIX = /\s*(xStock|\((Ondo|bStocks|Coinbase) Tokenized Stock\))$/;
const LEGAL = /( (inc|corp|corporation|co|company|holdings?|ltd|limited|plc))+$/;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(LEGAL, '');

// "JPMorgan" names "JPMorgan Chase", but "SEC" never names "Securitize": a prefix must end on a word boundary,
// and a name under three letters must match exactly.
function sameCompany(orgName: string, name: string): boolean {
  const org = norm(orgName);
  const other = norm(name);
  if (org.length < 2) return false;
  return other === org || (org.length >= 3 && other.startsWith(org + ' '));
}

// A CoinGecko search hit that is a tokenized US stock backed by the shares of `orgName`.
export function matchTokenizedStock(
  orgName: string, coins: Array<{ id?: string; name?: string; symbol?: string }>,
): { coingecko_id: string; symbol: string | null } | null {
  for (const c of coins) {
    if (!c.id || !c.name || !(TOKENIZED_ID.test(c.id) || TOKENIZED_NAME.test(c.name))) continue;
    if (sameCompany(orgName, c.name.replace(UNDERLYING_SUFFIX, ''))) return { coingecko_id: c.id, symbol: c.symbol ?? null };
  }
  return null;
}

// A CoinGecko treasury company listed on a US exchange (a ".US" symbol) under `orgName`.
export function matchUsTreasuryEntity(
  orgName: string, entities: Array<{ id?: string; name?: string; symbol?: string | null }>,
): { us_ticker: string; coingecko_treasury_id: string } | null {
  const e = entities.find((e) => e.id && e.name && e.symbol?.endsWith('.US') && sameCompany(orgName, e.name));
  return e ? { us_ticker: e.symbol!.slice(0, -3), coingecko_treasury_id: e.id! } : null;
}

export type TradableCheck = { us_ticker?: string; coingecko_stock_id?: string } | null;

// Null when CoinGecko shows no US listing, or cannot be asked (no key, outage): the stance is then dropped, the claim kept.
export async function verifyOrgTradableViaCoinGecko(
  org: { id: string; name: string }, tools: { search?: AgentTool; entitiesList?: AgentTool } = {},
): Promise<TradableCheck> {
  const search = tools.search ?? coingeckoToolMap.get('coingecko_search')!;
  const entitiesList = tools.entitiesList ?? coingeckoToolMap.get('coingecko_entities_list')!;
  try {
    const found = await search.execute({ query: org.name }, {}) as { coins?: { id?: string; name?: string; symbol?: string }[] };
    const stock = matchTokenizedStock(org.name, found?.coins ?? []);
    if (stock) return { coingecko_stock_id: stock.coingecko_id };
    const entities = await entitiesList.execute({ entity_type: 'company', per_page: 250, page: 1 }, {});
    const listed = matchUsTreasuryEntity(org.name, Array.isArray(entities) ? entities : []);
    return listed ? { us_ticker: listed.us_ticker } : null;
  } catch (err) {
    console.log(`tradable check ${org.id} -> ERROR ${(err as Error).message}`);
    return null;
  }
}
