import { readFile } from 'node:fs/promises';
import type { Db } from './db/pool.ts';
import { runClaude, type RunClaude } from './llm.ts';
import { cleanText } from './rss.ts';
import type { EntityType } from './claim.ts';

export type Profile = {
  source: 'wikipedia' | 'coingecko' | 'stream' | 'none';
  headline: string | null;
  summary: string | null;
  image_url: string | null;
  url: string | null;
  website: string | null;
  /** The whole article intro, for the role and activity labeller; not stored. */
  intro: string | null;
};
type Target = { id: string; type: EntityType; name: string; meta: Record<string, any> };

export type Role = { title: string; org: string | null };

const NONE: Profile = { source: 'none', headline: null, summary: null, image_url: null, url: null, website: null, intro: null };
const INTRO_CHARS = 2000;
const clip = (text: string) => (cleanText(text).slice(0, INTRO_CHARS) || null);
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

/** An X account's avatar; `fallback=false` makes a missing one a 404, which the web avatar turns into initials. */
export const xAvatar = (handle: string) => `https://unavatar.io/x/${encodeURIComponent(handle.replace(/^@/, ''))}?fallback=false`;

/** Wikidata hits that are people (P31 = Q5) whose English label is the name, ignoring case. */
export function humanCandidates(entities: any[], name: string, labels: Record<string, string> = {}): { id: string; description: string }[] {
  const want = name.toLowerCase();
  const named = (e: any, p: string) => (e.claims?.[p] ?? []).map((c: any) => labels[c.mainsnak?.datavalue?.value?.id]).filter(Boolean).slice(0, 3);
  return entities
    .filter((e) => (e.claims?.P31 ?? []).some((c: any) => c.mainsnak?.datavalue?.value?.id === 'Q5'))
    .filter((e) => e.labels?.en?.value?.toLowerCase() === want)
    .map((e) => {
      const jobs = named(e, 'P106'), employers = named(e, 'P108');
      return {
        id: e.id as string,
        description: [
          (e.descriptions?.en?.value as string | undefined) ?? '(no description)',
          jobs.length && `occupation: ${jobs.join(', ')}`,
          employers.length && `employer: ${employers.join(', ')}`,
        ].filter(Boolean).join('; '),
      };
    });
}

/** Ids of the occupations (P106) and employers (P108) the human hits name, for one label lookup. */
export const jobIds = (entities: any[]) =>
  [...new Set(entities.flatMap((e) => ['P106', 'P108'].flatMap((p) => (e.claims?.[p] ?? []).slice(0, 3).map((c: any) => c.mainsnak?.datavalue?.value?.id))))].filter(Boolean) as string[];

/** What the transcript knows about a speaker: their role and the line that introduced them, plus claims they made. */
export type SpeakerContext = { role: string | null; evidence: string | null; video: string | null; claims: string[] };

/** A profile built from the broadcast alone, for a speaker no reference source has; NONE when it knows no role. */
export function streamProfile(name: string, ctx: SpeakerContext, handle: string | null): Profile {
  if (!ctx.role && !handle) return NONE;
  return {
    source: 'stream',
    headline: ctx.role,
    summary: ctx.evidence ? `Introduced on air: “${ctx.evidence}”` : null,
    intro: [name, ctx.role, ctx.evidence].filter(Boolean).join('. '),
    image_url: handle ? xAvatar(handle) : null,
    url: ctx.video ? `https://www.youtube.com/watch?v=${ctx.video}` : null,
    website: handle ? `https://x.com/${handle.replace(/^@/, '')}` : null,
  };
}

export function wikidataProfile(e: any, type: EntityType, extract: string | null): Profile {
  // A person's portrait lives in P18 (image), an organisation's mark in P154 (logo).
  const file = type === 'person' ? claim(e, 'P18') ?? claim(e, 'P154') : claim(e, 'P154') ?? claim(e, 'P18');
  // A person without a Commons portrait often still has an X account (P2002), whose avatar stands in.
  const handle = type === 'person' ? claim(e, 'P2002') : undefined;
  const title: string | undefined = e.sitelinks?.enwiki?.title;
  const website = claim(e, 'P856') ?? null;
  // ponytail: Google's favicon service as the last resort for an organisation without a Commons logo; low-res on some sites.
  const favicon = type !== 'person' && website && URL.canParse(website) ? `https://www.google.com/s2/favicons?domain=${new URL(website).host}&sz=128` : null;
  return {
    source: 'wikipedia',
    headline: cap(e.descriptions?.en?.value),
    summary: extract ? firstSentences(extract) : null,
    intro: extract ? clip(extract) : null,
    image_url: file ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=256` : handle ? xAvatar(handle) : favicon,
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
    intro: clip(c.description?.en ?? ''),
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
    .map((r) => ({ title: r.title.trim(), org: r.org?.trim() || null }))
    // One role per organisation, the first (most senior) one; the prompt asks for this but the model slips.
    .filter((r, i, all) => r.org === null || all.findIndex((x) => x.org?.toLowerCase() === r.org!.toLowerCase()) === i)
    .slice(0, 3);
}

export const ACTIVITIES_VERSION = 'activities-v2';
const ACTIVITIES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tags'],
  properties: { tags: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: 30 } } },
};

// Tags that say nothing about what it does ("Publicly traded", "Japanese company", "Crypto firm").
const GENERIC_TAG = /^(publicly traded|(\S+ )?(company|firm|agency|platform|organi[sz]ation))$/i;

/** What an organisation or coin does, as role chips without an organisation ("Crypto exchange"). */
export function activityTags(output: unknown, name: string): Role[] {
  const tags = (output as { tags?: unknown } | null)?.tags;
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  return tags
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim())
    .filter((t) => t !== '' && !GENERIC_TAG.test(t) && t.toLowerCase() !== name.toLowerCase() && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .slice(0, 3)
    .map((title) => ({ title, org: null }));
}

// People get their current jobs, organisations and coins what they do; both render as role chips.
const LABELS = {
  person: { step: 'roles', version: ROLES_VERSION, prompt: ROLES_PROMPT, schema: ROLES_SCHEMA, parse: (o: unknown, _t: Target, text: string) => verifiedRoles(o, text) },
  company: {
    step: 'activities',
    version: ACTIVITIES_VERSION,
    prompt: new URL('../prompts/activities/v2.md', import.meta.url),
    schema: ACTIVITIES_SCHEMA,
    parse: (o: unknown, t: Target) => activityTags(o, t.name),
  },
};

async function askLabels(db: Db, t: Target, p: Profile, run: RunClaude): Promise<Role[]> {
  const person = t.type === 'person';
  // The whole intro, not the stored three-sentence summary: Strategy's bitcoin holdings come after its software history.
  const intro = p.intro ?? p.summary;
  // A person's roles are checked against the intro; a company may have only its one-line headline.
  const text = person ? intro : [p.headline, intro].filter(Boolean).join('. ');
  if (!text) return [];
  const kind = LABELS[person ? 'person' : 'company'];
  const input = `Name: ${t.name}\nArticle: ${text}`;
  const { output, meta } = await run({ system: await readFile(kind.prompt, 'utf8'), schema: kind.schema, user: input, model: 'haiku', thinking: false });
  await db.query(
    `insert into llm_calls (step, prompt_version, model, input, output, error, duration_ms, usage) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [kind.step, kind.version, meta.model, input, output === null ? null : JSON.stringify(output), meta.error, meta.duration_ms, meta.usage && { ...meta.usage, cost_usd: meta.cost_usd }],
  );
  return kind.parse(output, t, text);
}

export const PERSON_MATCH_VERSION = 'person-match-v2';
const PERSON_MATCH_PROMPT = new URL('../prompts/person-match/v2.md', import.meta.url);
const PERSON_MATCH_SCHEMA = { type: 'object', additionalProperties: false, required: ['qid'], properties: { qid: { type: ['string', 'null'] } } };

async function speakerContext(db: Db, id: string): Promise<SpeakerContext> {
  const [spoke, said] = await Promise.all([
    db.query(
      `select sp.role, sp.evidence, ss.video_id from stream_speakers sp join stream_sessions ss on ss.id = sp.session_id
       where sp.entity_id = $1 and sp.retracted_at is null
       -- A role printed on a caption or a thumbnail card, or typed by a person, before one heard in the transcript.
       order by (sp.role is null), (sp.method in ('human', 'caption', 'thumbnail')) desc, sp.updated_at desc limit 1`,
      [id],
    ),
    db.query(
      `select c.statement from edges e join claims c on c.id::text = e.dst_id and c.status = 'live'
       where e.rel = 'voices' and e.src_kind = 'entity' and e.src_id = $1 and e.retracted_at is null order by c.first_said_at desc limit 3`,
      [id],
    ),
  ]);
  const r = spoke.rows[0];
  return { role: r?.role ?? null, evidence: r?.evidence ?? null, video: r?.video_id ?? null, claims: said.rows.map((x) => x.statement) };
}

/** The candidate a model picks as this person, from what the source said about them; null when none clearly fits. */
async function matchPerson(db: Db, t: Target, ctx: SpeakerContext, candidates: { id: string; description: string }[], run: RunClaude) {
  if (!ctx.role && !ctx.evidence && !ctx.claims.length) return null;
  const input = [
    `Name: ${t.name}`,
    ctx.role && `Role: ${ctx.role}`,
    ctx.evidence && `Introduced as: "${ctx.evidence}"`,
    ctx.claims.length ? `Claims they made:\n${ctx.claims.map((c) => `- ${c}`).join('\n')}` : null,
    `Candidates:\n${candidates.map((c) => `- ${c.id}: ${c.description}`).join('\n')}`,
  ].filter(Boolean).join('\n');
  const { output, meta } = await run({ system: await readFile(PERSON_MATCH_PROMPT, 'utf8'), schema: PERSON_MATCH_SCHEMA, user: input, model: 'haiku', thinking: false });
  await db.query(
    `insert into llm_calls (step, prompt_version, model, input, output, error, duration_ms, usage) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    ['person-match', PERSON_MATCH_VERSION, meta.model, input, output === null ? null : JSON.stringify(output), meta.error, meta.duration_ms, meta.usage && { ...meta.usage, cost_usd: meta.cost_usd }],
  );
  const qid = (output as { qid?: unknown } | null)?.qid;
  return typeof qid === 'string' && candidates.some((c) => c.id === qid) ? qid : null;
}

/**
 * A person's profile from several sources, each filling what the last lacked: Wikidata and Wikipedia (a pinned id,
 * else a name search the model disambiguates against the broadcast), then the X avatar, then the broadcast itself.
 */
async function fromPerson(db: Db, t: Target, run: RunClaude): Promise<Profile> {
  const ctx = await speakerContext(db, t.id);
  const handle: string | null = t.meta.x_handle ?? null;
  let qid: string | null = t.meta.wikidata ?? null;
  if (!qid) {
    const hits: { id: string }[] = (await getJson(
      `https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&type=item&limit=7&search=${encodeURIComponent(t.name)}`,
    )).search ?? [];
    if (hits.length) {
      const found = (await getJson(
        `https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&ids=${hits.map((h) => h.id).join('|')}&props=claims|descriptions|labels&languages=en`,
      )).entities ?? {};
      const people = humanCandidates(Object.values(found), t.name).map((h) => found[h.id]);
      const ids = jobIds(people).slice(0, 50);
      const labels: Record<string, string> = {};
      if (ids.length) {
        const named = (await getJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&ids=${ids.join('|')}&props=labels&languages=en`)).entities ?? {};
        for (const [id, e] of Object.entries<any>(named)) if (e.labels?.en?.value) labels[id] = e.labels.en.value;
      }
      const humans = humanCandidates(people, t.name, labels);
      if (humans.length) qid = await matchPerson(db, t, ctx, humans, run);
    }
  }
  const p = qid ? await fromWikidata({ ...t, meta: { ...t.meta, wikidata: qid } }) : NONE;
  if (p.source !== 'none') return !p.image_url && handle ? { ...p, image_url: xAvatar(handle) } : p;
  return streamProfile(t.name, ctx, handle);
}

const SOURCE: Record<Exclude<EntityType, 'person'>, (t: Target) => Promise<Profile>> = {
  asset: fromCoinGecko,
  org: fromWikidata,
  // Topics (t:rates, t:oil) have no reference page; NONE is stored so they are not retried every pass.
  topic: async () => NONE,
};

/** Profiles for entities without one; by default only entities that have a signal or a live claim edge. Misses are stored as 'none' so they are not retried. */
export async function enrich(db: Db, opts: { all?: boolean; force?: boolean; ids?: string[]; run?: RunClaude } = {}) {
  const targets: Target[] = (await db.query(
    `select e.id, e.type, e.name, e.meta from entities e
     where ($1::text[] is null or e.id = any($1))
       -- A role copied off a caption or a thumbnail card ('card') still waits for a reference profile.
       and ($2 or not exists (select 1 from entity_profiles p where p.entity_id = e.id and p.source <> 'card'))
       and not exists (select 1 from entity_profiles p where p.entity_id = e.id and p.source = 'manual')
       and ($3 or $1::text[] is not null
            or exists (select 1 from entity_profiles p where p.entity_id = e.id and p.source = 'card')
            or exists (select 1 from signals s where s.speaker_entity_id = e.id)
            or exists (select 1 from signal_entities se where se.entity_id = e.id)
            or exists (select 1 from edges x where x.retracted_at is null
                         and ((x.rel = 'voices' and x.src_id = e.id) or (x.rel = 'about' and x.dst_kind = 'entity' and x.dst_id = e.id))))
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
        const run = opts.run ?? runClaude;
        const p = t.type === 'person' ? await fromPerson(db, t, run) : await SOURCE[t.type](t);
        const roles = p.source === 'none' ? [] : await askLabels(db, t, p, run);
        await db.query(
          `insert into entity_profiles (entity_id, source, headline, summary, image_url, url, website, roles)
           values ($1, $2, $3, $4, $5, $6, $7, $8)
           -- A card profile keeps its role and photo where the lookup found none, and a miss leaves it as a broadcast
           -- profile ('stream'), so it is not looked up again every pass.
           on conflict (entity_id) do update set
             source = case when excluded.source = 'none' and entity_profiles.source = 'card' then 'stream' else excluded.source end,
             headline = coalesce(excluded.headline, case when entity_profiles.source = 'card' then entity_profiles.headline end),
             summary = excluded.summary,
             image_url = coalesce(excluded.image_url, case when entity_profiles.source = 'card' then entity_profiles.image_url end),
             url = excluded.url, website = excluded.website, roles = excluded.roles, fetched_at = now()
           where entity_profiles.source <> 'manual'`,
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
