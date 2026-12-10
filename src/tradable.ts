import { coingeckoToolMap, pickCoinGeckoTools } from './tools/coingecko.ts';
import { TOKENIZED_STOCK_ID } from './registry.ts';
import type { AgentTool } from './tools/types.ts';

// What the arguments agent may look up before it puts a stance on an org not yet known to be tradable.
export const STANCE_COINGECKO_TOOLS = pickCoinGeckoTools(['coingecko_search', 'coingecko_coin_detail', 'coingecko_entities_list']);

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

// xStocks are minted natively on Solana, so one is tried before the other issuers of the same company.
const issuerRank = (id: string) => (/-xstocks?$/.test(id) ? 0 : 1);

// CoinGecko search hits that are tokenized US stocks backed by the shares of `orgName`, xStocks first.
export function matchTokenizedStocks(
  orgName: string, coins: Array<{ id?: string; name?: string; symbol?: string }>,
): { coingecko_id: string; symbol: string | null }[] {
  return coins
    .filter((c): c is { id: string; name: string; symbol?: string } =>
      !!c.id && !!c.name && (TOKENIZED_STOCK_ID.test(c.id) || TOKENIZED_NAME.test(c.name)) && sameCompany(orgName, c.name.replace(UNDERLYING_SUFFIX, '')))
    .map((c) => ({ coingecko_id: c.id, symbol: c.symbol ?? null }))
    .sort((a, b) => issuerRank(a.coingecko_id) - issuerRank(b.coingecko_id));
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
// A tokenized stock counts only with a Solana mint: Fiber prices and reads stocks on Solana, not BNB Chain or Ethereum.
export async function verifyOrgTradableViaCoinGecko(
  org: { id: string; name: string }, tools: { search?: AgentTool; detail?: AgentTool; entitiesList?: AgentTool } = {},
): Promise<TradableCheck> {
  const search = tools.search ?? coingeckoToolMap.get('coingecko_search')!;
  const detail = tools.detail ?? coingeckoToolMap.get('coingecko_coin_detail')!;
  const entitiesList = tools.entitiesList ?? coingeckoToolMap.get('coingecko_entities_list')!;
  try {
    const found = await search.execute({ query: org.name }, {}) as { coins?: { id?: string; name?: string; symbol?: string }[] };
    for (const stock of matchTokenizedStocks(org.name, found?.coins ?? [])) {
      const coin = await detail.execute(
        { id: stock.coingecko_id, localization: false, tickers: false, market_data: false, community_data: false, developer_data: false }, {},
      ) as { platforms?: Record<string, unknown> };
      if (typeof coin?.platforms?.solana === 'string' && coin.platforms.solana) return { coingecko_stock_id: stock.coingecko_id };
    }
    const entities = await entitiesList.execute({ entity_type: 'company', per_page: 250, page: 1 }, {});
    const listed = matchUsTreasuryEntity(org.name, Array.isArray(entities) ? entities : []);
    return listed ? { us_ticker: listed.us_ticker } : null;
  } catch (err) {
    console.log(`tradable check ${org.id} -> ERROR ${(err as Error).message}`);
    return null;
  }
}
