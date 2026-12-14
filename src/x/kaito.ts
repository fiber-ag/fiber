import { normHandle, VALID_HANDLE } from './posts.ts';

// ponytail: fetched at runtime and never committed, because the repo has no LICENSE.
const BASE = 'https://raw.githubusercontent.com/MetaSearch-IO/KaitoPublicDataKnowledgeAssets/main/';
const BRAND_FILES = [
  'crypto_companies/crypto_companies.json',
  'PreTGE_Project/PreTGE_Project.json',
  'Exchange_Arena/Exchange_Arena.json',
  'information_markets/information_markets_projects.json',
  'ai_companies/ai_companies.json',
  'preipo_companies/preipo_companies.json',
];
const VC_FILE = 'vc/vc_twitter_affiliations.json';
const TIMEOUT_MS = 30_000;
const CACHE_MS = 86_400_000;

export type KaitoLists = { brand: ReadonlySet<string>; vc: ReadonlySet<string> };

function handles(rows: unknown, pick: (remarks: Record<string, unknown>) => unknown, file: string): string[] {
  if (!Array.isArray(rows)) throw new Error(`kaito ${file}: expected an array`);
  const out: string[] = [];
  for (const row of rows) {
    const remarks = (row as { remarks?: unknown } | null)?.remarks;
    if (!remarks || typeof remarks !== 'object') continue;
    const raw = pick(remarks as Record<string, unknown>);
    if (typeof raw !== 'string') continue;
    const h = normHandle(raw);
    if (VALID_HANDLE.test(h)) out.push(h);
  }
  if (out.length === 0) throw new Error(`kaito ${file}: no handles`);
  return out;
}

export async function fetchKaitoLists(fetchFn: typeof fetch = fetch): Promise<KaitoLists> {
  const get = async (file: string): Promise<unknown> => {
    const res = await fetchFn(BASE + file, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`kaito ${file}: HTTP ${res.status}`);
    return res.json();
  };
  const [vcRows, ...brandRows] = await Promise.all([get(VC_FILE), ...BRAND_FILES.map(get)]);
  const vc = new Set(handles(vcRows, (r) => r.twitter_username, VC_FILE));
  const brand = new Set(brandRows.flatMap((rows, i) => handles(rows, (r) => r.twitter_handle, BRAND_FILES[i])));
  for (const h of vc) brand.delete(h);
  return { brand, vc };
}

let cached: { lists: KaitoLists; at: number } | null = null;

export async function cachedKaitoLists(now: number = Date.now()): Promise<KaitoLists | null> {
  if (cached && now - cached.at < CACHE_MS) return cached.lists;
  try {
    cached = { lists: await fetchKaitoLists(), at: now };
    return cached.lists;
  } catch (err) {
    console.log(`x crowd: kaito lists unavailable, growing without them: ${(err as Error).message}`);
    return null;
  }
}
