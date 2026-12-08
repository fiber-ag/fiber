import { setTimeout } from 'node:timers/promises';
import { cgHeaders, cgUrl } from '../coingecko-api.ts';
import { cachedMarketData, CoinGeckoError } from '../market-data.ts';
import type { AgentTool, ToolContext } from './types.ts';

export type EndpointSpec = {
  name: string;
  description: string;
  plan: 'free' | 'pro';
  path: string | ((args: Record<string, unknown>) => string);
  query?: Record<string, string | ((args: Record<string, unknown>) => string | number | boolean | undefined)>;
  ttlMs?: number;
  input_schema: Record<string, unknown>;
};

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MIN = 60_000;

function reqStr(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`Missing required string parameter: ${key}`);
  }
  return encodeURIComponent(val.trim());
}

function optStr(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  return typeof val === 'string' && val.trim() ? encodeURIComponent(val.trim()) : undefined;
}

function defaultStr(key: string, fallback: string) {
  return (args: Record<string, unknown>) => {
    const val = args[key];
    return typeof val === 'string' && val.trim() ? val.trim() : fallback;
  };
}

export async function fetchCoinGecko(path: string, ctx: ToolContext, ttlMs?: number): Promise<unknown> {
  if (ctx.db && ttlMs && !ctx.fetch) {
    return cachedMarketData(ctx.db, path, ttlMs);
  }
  const fetchFn = ctx.fetch ?? globalThis.fetch;
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(cgUrl(path), {
      headers: cgHeaders(),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) return res.json();
    if (attempt >= 3 || (res.status !== 429 && res.status < 500)) {
      throw new CoinGeckoError(res.status, path);
    }
    await res.body?.cancel?.();
    if (ctx.fetch) {
      await setTimeout(1);
    } else {
      const retryAfter = Number(res.headers.get('retry-after'));
      await setTimeout(retryAfter > 0 ? retryAfter * 1000 : res.status === 429 ? 60_000 : 1000 * 2 ** attempt);
    }
  }
}

export function buildCoinGeckoTool(spec: EndpointSpec): AgentTool {
  const required = Array.isArray(spec.input_schema.required) ? (spec.input_schema.required as string[]) : [];
  return {
    name: spec.name,
    description: spec.description,
    input_schema: spec.input_schema,
    plan: spec.plan,
    async execute(input, ctx) {
      const args = input && typeof input === 'object' ? input : {};
      for (const key of required) {
        const val = args[key];
        if (val === undefined || val === null || (typeof val === 'string' && !val.trim())) {
          throw new Error(`Missing required parameter: ${key}`);
        }
      }
      const basePath = typeof spec.path === 'function' ? spec.path(args) : spec.path;
      const params = new URLSearchParams();
      for (const [param, source] of Object.entries(spec.query ?? {})) {
        const val = typeof source === 'function' ? source(args) : args[source];
        if (val !== undefined && val !== null && val !== '') {
          params.set(param, String(val));
        }
      }
      const qs = params.toString();
      const fullPath = qs ? `${basePath}?${qs}` : basePath;
      return fetchCoinGecko(fullPath, ctx, spec.ttlMs);
    },
  };
}

export const COINGECKO_ENDPOINTS: readonly EndpointSpec[] = [
  {
    name: 'coingecko_news',
    description: 'Fetch latest crypto news articles from CoinGecko.',
    plan: 'pro',
    path: '/news',
    query: { page: 'page', per_page: 'per_page' },
    ttlMs: 5 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        page: { type: 'integer', description: 'Page number (1-indexed).' },
        per_page: { type: 'integer', description: 'Results per page.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_public_treasury_transactions',
    description: 'Fetch historical crypto buy/sell treasury transactions for a public entity.',
    plan: 'pro',
    path: (a) => `/public_treasury/${reqStr(a, 'entity_id')}/transaction_history`,
    query: { coin_ids: 'coin_ids', page: 'page', per_page: 'per_page', order: 'order' },
    ttlMs: HOUR,
    input_schema: {
      type: 'object',
      properties: {
        entity_id: { type: 'string', description: 'CoinGecko public treasury entity ID.' },
        coin_ids: { type: 'string', description: 'Comma-separated CoinGecko coin IDs to filter.' },
        page: { type: 'integer', description: 'Page number.' },
        per_page: { type: 'integer', description: 'Results per page.' },
        order: { type: 'string', description: 'Sort order (e.g. date_desc, date_asc).' },
      },
      required: ['entity_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_public_treasury_holding_chart',
    description: 'Fetch historical holding balance chart for a public treasury entity and coin.',
    plan: 'pro',
    path: (a) => `/public_treasury/${reqStr(a, 'entity_id')}/${reqStr(a, 'coin_id')}/holding_chart`,
    query: { days: 'days' },
    ttlMs: HOUR,
    input_schema: {
      type: 'object',
      properties: {
        entity_id: { type: 'string', description: 'CoinGecko public treasury entity ID.' },
        coin_id: { type: 'string', description: 'CoinGecko coin ID (e.g. solana, bitcoin).' },
        days: { type: 'string', description: 'Lookback window in days (e.g. 30, 90, 365, max).' },
      },
      required: ['entity_id', 'coin_id', 'days'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_public_treasury_by_coin',
    description: 'Fetch public companies holding bitcoin or ethereum treasuries.',
    plan: 'free',
    path: (a) => `/companies/public_treasury/${reqStr(a, 'coin_id')}`,
    ttlMs: HOUR,
    input_schema: {
      type: 'object',
      properties: {
        coin_id: { type: 'string', enum: ['bitcoin', 'ethereum'], description: 'Treasury asset: bitcoin or ethereum.' },
      },
      required: ['coin_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_entities_list',
    description: 'List public treasury entities tracked by CoinGecko.',
    plan: 'pro',
    path: '/entities/list',
    query: { entity_type: 'entity_type', per_page: 'per_page', page: 'page' },
    ttlMs: DAY,
    input_schema: {
      type: 'object',
      properties: {
        entity_type: { type: 'string', description: 'Filter by entity type (e.g. company, government).' },
        per_page: { type: 'integer', description: 'Results per page.' },
        page: { type: 'integer', description: 'Page number.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_coins_markets',
    description: 'Fetch coin market data (price, market cap, volume, 24h change) sorted by market metrics.',
    plan: 'free',
    path: '/coins/markets',
    query: {
      vs_currency: defaultStr('vs_currency', 'usd'),
      ids: 'ids',
      category: 'category',
      order: 'order',
      per_page: 'per_page',
      page: 'page',
      sparkline: 'sparkline',
      price_change_percentage: 'price_change_percentage',
    },
    ttlMs: 5 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        vs_currency: { type: 'string', description: 'Target currency (default usd).' },
        ids: { type: 'string', description: 'Comma-separated CoinGecko coin IDs.' },
        category: { type: 'string', description: 'Category ID filter.' },
        order: { type: 'string', description: 'Sort order (e.g. market_cap_desc, volume_desc).' },
        per_page: { type: 'integer', description: 'Results per page (1-250).' },
        page: { type: 'integer', description: 'Page number.' },
        sparkline: { type: 'boolean', description: 'Include 7d sparkline array.' },
        price_change_percentage: { type: 'string', description: 'Comma-separated change windows (e.g. 1h,24h,7d).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_coins_list',
    description: 'List all supported coins with ID, symbol, and name.',
    plan: 'free',
    path: '/coins/list',
    query: { include_platform: 'include_platform', status: 'status' },
    ttlMs: DAY,
    input_schema: {
      type: 'object',
      properties: {
        include_platform: { type: 'boolean', description: 'Include platform contract addresses.' },
        status: { type: 'string', description: 'Filter by status (e.g. active, inactive).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_coins_list_new',
    description: 'Fetch the most recently listed coins on CoinGecko.',
    plan: 'pro',
    path: '/coins/list/new',
    ttlMs: 15 * MIN,
    input_schema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_top_gainers_losers',
    description: 'Fetch top gaining and losing coins over a chosen duration.',
    plan: 'pro',
    path: '/coins/top_gainers_losers',
    query: {
      vs_currency: defaultStr('vs_currency', 'usd'),
      duration: 'duration',
      top_coins: 'top_coins',
    },
    ttlMs: 5 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        vs_currency: { type: 'string', description: 'Target currency (default usd).' },
        duration: { type: 'string', description: 'Time window (e.g. 1h, 24h, 7d, 14d, 30d, 60d, 1y).' },
        top_coins: { type: 'string', description: 'Market cap scope (e.g. 300, 500, 1000, all).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_coin_detail',
    description: 'Fetch full metadata, links, description, and market data for a single coin.',
    plan: 'free',
    path: (a) => `/coins/${reqStr(a, 'id')}`,
    query: {
      localization: 'localization',
      tickers: 'tickers',
      market_data: 'market_data',
      community_data: 'community_data',
      developer_data: 'developer_data',
      sparkline: 'sparkline',
    },
    ttlMs: 15 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'CoinGecko coin ID (e.g. bitcoin, solana).' },
        localization: { type: 'boolean', description: 'Include localized descriptions.' },
        tickers: { type: 'boolean', description: 'Include exchange tickers.' },
        market_data: { type: 'boolean', description: 'Include current market data.' },
        community_data: { type: 'boolean', description: 'Include community metrics.' },
        developer_data: { type: 'boolean', description: 'Include developer metrics.' },
        sparkline: { type: 'boolean', description: 'Include 7d sparkline.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_coin_market_chart_range',
    description: 'Fetch historical price, market cap, and volume series for a coin between two unix timestamps.',
    plan: 'free',
    path: (a) => `/coins/${reqStr(a, 'id')}/market_chart/range`,
    query: {
      vs_currency: defaultStr('vs_currency', 'usd'),
      from: 'from',
      to: 'to',
      interval: 'interval',
      precision: 'precision',
    },
    ttlMs: HOUR,
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'CoinGecko coin ID.' },
        vs_currency: { type: 'string', description: 'Target currency (default usd).' },
        from: { type: 'integer', description: 'Start timestamp in unix seconds.' },
        to: { type: 'integer', description: 'End timestamp in unix seconds.' },
        interval: { type: 'string', description: 'Data interval (e.g. 5m, hourly, daily).' },
        precision: { type: 'string', description: 'Decimal precision for prices.' },
      },
      required: ['id', 'from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_coins_categories',
    description: 'Fetch crypto coin categories with market cap and volume data.',
    plan: 'free',
    path: '/coins/categories',
    query: { order: 'order' },
    ttlMs: HOUR,
    input_schema: {
      type: 'object',
      properties: {
        order: { type: 'string', description: 'Sort order (e.g. market_cap_desc, market_cap_change_24h_desc).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_global_market_cap_chart',
    description: 'Fetch historical global crypto market cap chart.',
    plan: 'pro',
    path: '/global/market_cap_chart',
    query: { days: 'days', vs_currency: 'vs_currency' },
    ttlMs: HOUR,
    input_schema: {
      type: 'object',
      properties: {
        days: { type: 'string', description: 'Lookback days (e.g. 1, 7, 30, 90, 365, max).' },
        vs_currency: { type: 'string', description: 'Target currency (e.g. usd).' },
      },
      required: ['days'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_simple_price',
    description: 'Fetch current spot prices and optional 24h metrics for one or more coin IDs.',
    plan: 'free',
    path: '/simple/price',
    query: {
      ids: 'ids',
      vs_currencies: defaultStr('vs_currencies', 'usd'),
      include_market_cap: 'include_market_cap',
      include_24hr_vol: 'include_24hr_vol',
      include_24hr_change: 'include_24hr_change',
      include_last_updated_at: 'include_last_updated_at',
    },
    ttlMs: MIN,
    input_schema: {
      type: 'object',
      properties: {
        ids: { type: 'string', description: 'Comma-separated CoinGecko coin IDs.' },
        vs_currencies: { type: 'string', description: 'Comma-separated target currencies (default usd).' },
        include_market_cap: { type: 'boolean', description: 'Include market cap.' },
        include_24hr_vol: { type: 'boolean', description: 'Include 24h volume.' },
        include_24hr_change: { type: 'boolean', description: 'Include 24h price change percentage.' },
        include_last_updated_at: { type: 'boolean', description: 'Include last updated unix timestamp.' },
      },
      required: ['ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_search',
    description: 'Search CoinGecko for coins, exchanges, categories, and NFTs by query string.',
    plan: 'free',
    path: '/search',
    query: { query: 'query' },
    ttlMs: 15 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query text.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_onchain_token_pools',
    description: 'Fetch top onchain DEX liquidity pools for a token address on a given network.',
    plan: 'pro',
    path: (a) => `/onchain/networks/${reqStr(a, 'network')}/tokens/${reqStr(a, 'token_address')}/pools`,
    query: { include: 'include', page: 'page', sort: 'sort' },
    ttlMs: 5 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        network: { type: 'string', description: 'Onchain network ID (e.g. solana, eth, base).' },
        token_address: { type: 'string', description: 'Token contract or mint address.' },
        include: { type: 'string', description: 'Comma-separated related resources to include.' },
        page: { type: 'integer', description: 'Page number.' },
        sort: { type: 'string', description: 'Sort order (e.g. h24_volume_usd_liquidity_desc).' },
      },
      required: ['network', 'token_address'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_onchain_pool_ohlcv',
    description: 'Fetch OHLCV candles for an onchain DEX pool.',
    plan: 'pro',
    path: (a) =>
      `/onchain/networks/${reqStr(a, 'network')}/pools/${reqStr(a, 'pool_address')}/ohlcv/${reqStr(a, 'timeframe')}`,
    query: {
      aggregate: 'aggregate',
      before_timestamp: 'before_timestamp',
      limit: 'limit',
      currency: 'currency',
      token: 'token',
      include_empty_intervals: 'include_empty_intervals',
    },
    ttlMs: 5 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        network: { type: 'string', description: 'Onchain network ID.' },
        pool_address: { type: 'string', description: 'DEX pool address.' },
        timeframe: { type: 'string', enum: ['day', 'hour', 'minute'], description: 'Candle timeframe.' },
        aggregate: { type: 'integer', description: 'Aggregation interval multiplier.' },
        before_timestamp: { type: 'integer', description: 'Return candles before this unix timestamp.' },
        limit: { type: 'integer', description: 'Maximum candles to return.' },
        currency: { type: 'string', description: 'Quote currency (usd or token).' },
        token: { type: 'string', description: 'Base or quote token selector (base, quote, or address).' },
        include_empty_intervals: { type: 'boolean', description: 'Fill empty intervals.' },
      },
      required: ['network', 'pool_address', 'timeframe'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_onchain_search_pools',
    description: 'Search onchain DEX pools by symbol, name, or address.',
    plan: 'pro',
    path: '/onchain/search/pools',
    query: { query: 'query', network: 'network', include: 'include', page: 'page' },
    ttlMs: 5 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (symbol, name, or address).' },
        network: { type: 'string', description: 'Optional network ID filter.' },
        include: { type: 'string', description: 'Comma-separated related resources to include.' },
        page: { type: 'integer', description: 'Page number.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_onchain_pool_trades',
    description: 'Fetch recent swaps/trades for an onchain DEX pool.',
    plan: 'pro',
    path: (a) => `/onchain/networks/${reqStr(a, 'network')}/pools/${reqStr(a, 'pool_address')}/trades`,
    query: {
      trade_volume_in_usd_greater_than: 'trade_volume_in_usd_greater_than',
      token: 'token',
    },
    ttlMs: MIN,
    input_schema: {
      type: 'object',
      properties: {
        network: { type: 'string', description: 'Onchain network ID.' },
        pool_address: { type: 'string', description: 'DEX pool address.' },
        trade_volume_in_usd_greater_than: { type: 'number', description: 'Minimum trade size in USD.' },
        token: { type: 'string', description: 'Base or quote token selector.' },
      },
      required: ['network', 'pool_address'],
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_onchain_trending_pools',
    description: 'Fetch trending onchain DEX pools across all networks or for a specific network.',
    plan: 'pro',
    path: (a) => {
      const network = optStr(a, 'network');
      return network ? `/onchain/networks/${network}/trending_pools` : '/onchain/networks/trending_pools';
    },
    query: { include: 'include', page: 'page', duration: 'duration' },
    ttlMs: 5 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        network: { type: 'string', description: 'Optional network ID (omit for all networks).' },
        include: { type: 'string', description: 'Comma-separated related resources to include.' },
        page: { type: 'integer', description: 'Page number.' },
        duration: { type: 'string', description: 'Trending window (e.g. 5m, 1h, 6h, 24h).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'coingecko_onchain_megafilter_pools',
    description: 'Filter onchain DEX pools across networks and DEXes by FDV, liquidity, and 24h volume.',
    plan: 'pro',
    path: '/onchain/pools/megafilter',
    query: {
      page: 'page',
      networks: 'networks',
      dexes: 'dexes',
      sort: 'sort',
      fdv_usd_min: 'fdv_usd_min',
      fdv_usd_max: 'fdv_usd_max',
      reserve_in_usd_min: 'reserve_in_usd_min',
      h24_volume_usd_min: 'h24_volume_usd_min',
    },
    ttlMs: 5 * MIN,
    input_schema: {
      type: 'object',
      properties: {
        page: { type: 'integer', description: 'Page number.' },
        networks: { type: 'string', description: 'Comma-separated network IDs.' },
        dexes: { type: 'string', description: 'Comma-separated DEX IDs.' },
        sort: { type: 'string', description: 'Sort order.' },
        fdv_usd_min: { type: 'number', description: 'Minimum fully diluted valuation in USD.' },
        fdv_usd_max: { type: 'number', description: 'Maximum fully diluted valuation in USD.' },
        reserve_in_usd_min: { type: 'number', description: 'Minimum pool liquidity reserve in USD.' },
        h24_volume_usd_min: { type: 'number', description: 'Minimum 24h trading volume in USD.' },
      },
      additionalProperties: false,
    },
  },
];

export const coingeckoTools: readonly AgentTool[] = COINGECKO_ENDPOINTS.map(buildCoinGeckoTool);
export const coingeckoProTools: readonly AgentTool[] = coingeckoTools.filter((t) => t.plan === 'pro');
export const coingeckoToolMap: Map<string, AgentTool> = new Map(coingeckoTools.map((t) => [t.name, t]));

export function pickCoinGeckoTools(names: readonly string[]): AgentTool[] {
  return names.map((name) => {
    const tool = coingeckoToolMap.get(name);
    if (!tool) throw new Error(`Unknown CoinGecko tool: ${name}`);
    return tool;
  });
}
