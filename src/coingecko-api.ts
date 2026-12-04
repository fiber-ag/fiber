// One place for the CoinGecko host and key header. COINGECKO_API_PLAN=demo switches to the free Demo API,
// so a judge without a paid key can run Fiber; anything else uses Pro.
const PRO = 'https://pro-api.coingecko.com/api/v3';
const DEMO = 'https://api.coingecko.com/api/v3';
const demo = () => process.env.COINGECKO_API_PLAN === 'demo';

/** A path ("/coins/list") or a full Pro URL (as stored in registry/sources.json), on the configured host. */
export function cgUrl(pathOrUrl: string): string {
  const path = pathOrUrl.startsWith(PRO) ? pathOrUrl.slice(PRO.length) : pathOrUrl;
  return (demo() ? DEMO : PRO) + path;
}

export function cgHeaders(): Record<string, string> {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new Error('COINGECKO_API_KEY is not set');
  return { [demo() ? 'x-cg-demo-api-key' : 'x-cg-pro-api-key']: key };
}
