import { readFile } from 'node:fs/promises';
import type { Db } from './db/pool.ts';
import { runClaude, type RunClaude } from './llm.ts';
import { cleanText } from './rss.ts';

type EntityType = 'asset' | 'person' | 'org';
export type Profile = {
  source: 'wikipedia' | 'coingecko' | 'none';
  headline: string | null;
  summary: string | null;
  image_url: string | null;
  url: string | null;
  website: string | null;
};
type Target = { id: string; type: EntityType; name: string; meta: Record<string, any> };

export type Role = { title: string; org: string | null };

const NONE: Profile = { source: 'none', headline: null, summary: null, image_url: null, url: null, website: null };
const UA = 'fiber-research/0.1 (entity profiles)';

// Wikimedia throttles bursts with 429 and a Retry-After of tens of seconds.
async function getJson(url: string, headers: Record<string, string> = {}, tries = 4): Promise<any> {
  const res = await fetch(url, { headers: { 'user-agent': UA, ...headers }, signal: AbortSignal.timeout(20_000) });
  if (res.status === 429 && tries > 1) {
    await new Promise((r) => setTimeout(r, (Number(res.headers.get('retry-after')) || 30) * 1000));
    return getJson(url, headers, tries - 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}`);
  return res.json();
}

export function firstSentences(text: string, n = 3): string | null {
  const clean = cleanText(text).replace(/\s+([.,;:!?])/g, '$1');
  if (!clean) return null;
  return clean.split(/(?<=[.!?])\s+(?=[A-Z“"])/).slice(0, n).join(' ');
}

const cap = (s: string | null | undefined) => (s ? s[0].toUpperCase() + s.slice(1) : null);

// Hand-written entities pin meta.wikidata; search is the fallback for auto-seeded treasury companies.
// A hit counts only when its label is the name and its description reads as an organisation,
// so "MARA" does not become the Malaysian agency or "Silvia" the Colombian town.
const ORG_HINT = /\b(company|corporation|firm|bank|exchange|business|holding|miner|mining|fund|manager|conglomerate|startup|provider|operator|developer|treasury)\b/i;

export function pickHit(hits: { id: string; label?: string; description?: string }[], name: string): string | null {
  const want = name.toLowerCase();
  return hits.find((h) => h.label?.toLowerCase() === want && h.description && ORG_HINT.test(h.description))?.id ?? null;
}

const claim = (e: any, p: string): string | undefined => e.claims?.[p]?.[0]?.mainsnak?.datavalue?.value;

export function wikidataProfile(e: any, type: EntityType, extract: string | null): Profile {
  // A person's portrait lives in P18 (image), an organisation's mark in P154 (logo).
  const file = type === 'person' ? claim(e, 'P18') ?? claim(e, 'P154') : claim(e, 'P154') ?? claim(e, 'P18');
  const title: string | undefined = e.sitelinks?.enwiki?.title;
  const website = claim(e, 'P856') ?? null;
  // ponytail: Google's favicon service as the last resort for an organisation without a Commons logo; low-res on some sites.
  const favicon = type !== 'person' && website && URL.canParse(website) ? `https://www.google.com/s2/favicons?domain=${new URL(website).host}&sz=128` : null;
  return {
    source: 'wikipedia',
    headline: cap(e.descriptions?.en?.value),
    summary: extract ? firstSentences(extract) : null,
    image_url: file ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=256` : favicon,
    url: title ? `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replaceAll(' ', '_'))}` : `https://www.wikidata.org/wiki/${e.id}`,
    website,
  };
}

const GENERIC_CATEGORY = /ecosystem|portfolio|holdings|launchpad|made in|smart contract platform/i;

export function coinProfile(c: any): Profile {
  return {
    source: 'coingecko',
    headline: [c.symbol?.toUpperCase(), (c.categories ?? []).find((x: string | null) => x && !GENERIC_CATEGORY.test(x))].filter(Boolean).join(' · ') || null,
    summary: firstSentences(c.description?.en ?? ''),
    image_url: c.image?.large ?? null,
    url: `https://www.coingecko.com/en/coins/${c.id}`,
    website: c.links?.homepage?.find(Boolean) ?? null,
  };
}

async function fromWikidata(t: Target): Promise<Profile> {
  const qid: string | null = t.meta.wikidata ?? (t.type === 'org'
    ? pickHit((await getJson(`https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&limit=7&search=${encodeURIComponent(t.name)}`)).search ?? [], t.name)
    : null);
  if (!qid) return NONE;
  const e = (await getJson(
    `https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&ids=${qid}&props=claims|descriptions|sitelinks&languages=en&sitefilter=enwiki`,
  )).entities?.[qid];
  if (!e || e.missing !== undefined) return NONE;
  const title = e.sitelinks?.enwiki?.title;
  const page = title
    ? Object.values<any>((await getJson(
        `https://en.wikipedia.org/w/api.php?action=query&format=json&prop=extracts&exintro=1&explaintext=1&redirects=1&titles=${encodeURIComponent(title)}`,
      )).query?.pages ?? {})[0]
    : null;
  return wikidataProfile(e, t.type, page?.extract ?? null);
}

async function fromCoinGecko(t: Target): Promise<Profile> {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new Error('COINGECKO_API_KEY is not set');
  return coinProfile(await getJson(
    `https://pro-api.coingecko.com/api/v3/coins/${t.meta.coingecko_id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`,
    { 'x-cg-pro-api-key': key },
  ));
}

export const ROLES_VERSION = 'roles-v2';
const ROLES_PROMPT = new URL('../prompts/roles/v2.md', import.meta.url);
const ROLES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['roles'],
  properties: {
    roles: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'org'],
        properties: { title: { type: 'string', maxLength: 40 }, org: { type: ['string', 'null'], maxLength: 60 } },
      },
    },
  },
};

/** Keeps a role only when its organisation is named in the summary, so the model cannot invent an employer. */
export function verifiedRoles(output: unknown, summary: string): Role[] {
  const roles = (output as { roles?: unknown } | null)?.roles;
  if (!Array.isArray(roles)) return [];
  const text = summary.toLowerCase();
  return roles
    .filter((r): r is Role => typeof r?.title === 'string' && r.title.trim() !== '' && (r.org === null || typeof r.org === 'string'))
    .filter((r) => r.org === null || text.includes(r.org.toLowerCase()))
    .slice(0, 3)
    .map((r) => ({ title: r.title.trim(), org: r.org?.trim() || null }));
}

async function askRoles(db: Db, t: Target, summary: string, run: RunClaude): Promise<Role[]> {
  const input = `Name: ${t.name}\nArticle: ${summary}`;
  const { output, meta } = await run({ system: await readFile(ROLES_PROMPT, 'utf8'), schema: ROLES_SCHEMA, user: input, model: 'haiku', thinking: false });
  await db.query(
    `insert into llm_calls (step, prompt_version, model, input, output, error, duration_ms, usage) values ('roles', $1, $2, $3, $4, $5, $6, $7)`,
    [ROLES_VERSION, meta.model, input, output === null ? null : JSON.stringify(output), meta.error, meta.duration_ms, meta.usage && { ...meta.usage, cost_usd: meta.cost_usd }],
  );
  return verifiedRoles(output, summary);
}

const SOURCE: Record<EntityType, (t: Target) => Promise<Profile>> = { asset: fromCoinGecko, person: fromWikidata, org: fromWikidata };

/** Profiles for entities without one; by default only entities that have a signal. Misses are stored as 'none' so they are not retried. */
export async function enrich(db: Db, opts: { all?: boolean; force?: boolean; ids?: string[]; run?: RunClaude } = {}) {
  const targets: Target[] = (await db.query(
    `select e.id, e.type, e.name, e.meta from entities e
     where ($1::text[] is null or e.id = any($1))
       and ($2 or not exists (select 1 from entity_profiles p where p.entity_id = e.id))
       and ($3 or $1::text[] is not null
            or exists (select 1 from signals s where s.speaker_entity_id = e.id)
            or exists (select 1 from signal_entities se where se.entity_id = e.id))
     order by e.id`,
    [opts.ids?.length ? opts.ids : null, !!opts.force, !!opts.all],
  )).rows;
  const found: string[] = [];
  const missed: string[] = [];
  const failed: string[] = [];
  const queue = [...targets];
  const worker = async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      try {
        const p = await SOURCE[t.type](t);
        // Only people: an organisation's or coin's headline already says what it is.
        const roles = t.type === 'person' && p.summary ? await askRoles(db, t, p.summary, opts.run ?? runClaude) : [];
        await db.query(
          `insert into entity_profiles (entity_id, source, headline, summary, image_url, url, website, roles)
           values ($1, $2, $3, $4, $5, $6, $7, $8)
           on conflict (entity_id) do update set source = excluded.source, headline = excluded.headline, summary = excluded.summary,
             image_url = excluded.image_url, url = excluded.url, website = excluded.website, roles = excluded.roles, fetched_at = now()`,
          [t.id, p.source, p.headline, p.summary, p.image_url, p.url, p.website, JSON.stringify(roles)],
        );
        (p.source === 'none' ? missed : found).push(t.id);
      } catch (err) {
        failed.push(`${t.id} (${(err as Error).message})`);
      }
    }
  };
  await Promise.all(Array.from({ length: 2 }, worker));
  return { targets: targets.length, found, missed, failed };
}
