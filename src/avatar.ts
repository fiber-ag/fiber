import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { loadPrompt } from './agent.ts';
import type { Db } from './db/pool.ts';
import { runClaude, type Model, type RunClaude } from './llm.ts';
import { eachConcurrent } from './pipeline/concurrent.ts';
import { fetchImage, fetchPage, savePhoto, type ImageBytes } from './profile.ts';
import { runToolLoop, type Budget, type Final, type Step, type Tool } from './tool-loop.ts';

export const AVATAR_VERSION = 'avatar-v1';
export const AVATAR_BUDGET: Budget = { turns: 5, fetches: 12, costUsd: 0.05 };
type EntityType = 'person' | 'org';
type Provenance = { kind: 'profile' | 'metadata' | 'x' | 'wikidata' | 'site-image' | 'site-icon' | 'site-touch-icon' | 'web'; source: string; grounded: boolean };
type Dossier = {
  id: string; name: string; type: EntityType; aliases: string[];
  headline: string | null; summary: string | null; website: string | null; profileUrl: string | null; qid: string | null;
  context: { statement: string; quote: string | null }[];
  seeds: { url: string; provenance: Provenance }[];
};
type Verified = { image: ImageBytes; provenance: Provenance };
export type AvatarDeps = { run?: RunClaude; fetch?: typeof fetch; model?: Model; budget?: Budget };
export type AvatarOptions = { ids?: string[]; limit?: number; concurrency?: number; force?: boolean; dryRun?: boolean };
export type AvatarSession = {
  dossier: Dossier; surfaced: Map<string, Provenance>; surfacedPages: Map<string, Provenance>; qids: Set<string>;
  verified: Map<string, Verified>; deps: AvatarDeps; dryRun: boolean; transientErrors?: number;
};
type Done = { kind: 'found'; ref: string; imageUrl: string | null; reason: string } | { kind: 'gave-up'; reason: string };

export function acceptImage(image: ImageBytes, type: EntityType): string | null {
  if (image.bytes.length > 5 * 1024 * 1024) return 'larger than 5 MB';
  const min = type === 'person' ? 96 : 64;
  const wideOrgLogo = type === 'org' && Math.max(image.width, image.height) >= 128 && Math.min(image.width, image.height) >= 24;
  if (Math.min(image.width, image.height) < min && !wideOrgLogo) return `smaller than ${min}px`;
  const ratio = image.width / image.height;
  if (!Number.isFinite(ratio) || ratio < (type === 'person' ? 0.55 : 0.2) || ratio > (type === 'person' ? 1.8 : 6)) return 'unsuitable aspect ratio';
  return null;
}

const remote = (value: unknown): value is string => typeof value === 'string' && value.startsWith('https://') && URL.canParse(value);
const domainIconUrl = (host: string) => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=256`;
const xUrl = (handle: string) => `https://unavatar.io/x/${encodeURIComponent(handle.replace(/^@/, ''))}?fallback=false`;

export async function loadDossier(db: Db, entityId: string): Promise<Dossier | null> {
  const row = (await db.query(
    `select e.*, p.source, p.headline, p.summary, p.image_url, p.url as profile_url, p.website,
       xa.avatar_url as x_avatar_url,
       (select coalesce(json_agg(alias), '[]') from entity_aliases where entity_id = e.id) as aliases
     from entities e left join entity_profiles p on p.entity_id = e.id
     left join x_authors xa on xa.handle = lower(regexp_replace(btrim(coalesce(e.meta->>'x_handle', '')), '^@', ''))
     where e.id = $1`, [entityId],
  )).rows[0];
  if (!row || row.source === 'manual' || !['person', 'org'].includes(row.type)) return null;
  const context = (await db.query(
    `select c.statement, (select s.text from edges ev join spans s on s.id::text = ev.dst_id
        where ev.src_kind = 'claim' and ev.src_id = c.id::text and ev.rel = 'evidenced_by' and ev.retracted_at is null limit 1) as quote
     from claims c where exists (select 1 from edges ed where ed.retracted_at is null and
       ((ed.src_kind = 'entity' and ed.src_id = $1 and ed.dst_kind = 'claim' and ed.dst_id = c.id::text)
        or (ed.dst_kind = 'entity' and ed.dst_id = $1 and ed.src_kind = 'claim' and ed.src_id = c.id::text)))
     order by c.first_said_at desc limit 5`, [entityId],
  )).rows;
  const seeds: Dossier['seeds'] = [];
  // Official/editorial portraits come first; X avatars are backup seeds only.
  if (remote(row.image_url)) seeds.push({ url: row.image_url, provenance: { kind: 'profile', source: row.profile_url ?? row.source, grounded: true } });
  if (remote(row.meta.image)) seeds.push({ url: row.meta.image, provenance: { kind: 'metadata', source: entityId, grounded: true } });
  if (remote(row.x_avatar_url)) seeds.push({ url: row.x_avatar_url, provenance: { kind: 'x', source: row.meta.x_handle ?? entityId, grounded: true } });
  if (typeof row.meta.x_handle === 'string' && row.meta.x_handle) seeds.push({ url: xUrl(row.meta.x_handle), provenance: { kind: 'x', source: row.meta.x_handle, grounded: true } });
  return {
    id: row.id, name: row.name, type: row.type, aliases: row.aliases, headline: row.headline, summary: row.summary,
    website: remote(row.website) ? row.website : remote(row.meta.website) ? row.meta.website : null,
    profileUrl: remote(row.profile_url) ? row.profile_url : null,
    qid: /^Q\d+$/.test(row.meta.wikidata ?? row.meta.qid ?? '') ? row.meta.wikidata ?? row.meta.qid : null,
    context, seeds,
  };
}

function surface(session: AvatarSession, url: unknown, provenance: Provenance, page = false): void {
  if (!remote(url)) return;
  const target = page ? session.surfacedPages : session.surfaced;
  const key = new URL(url).href;
  const before = target.get(key);
  if (!before || (!before.grounded && provenance.grounded)) target.set(key, provenance);
}

const TRANSIENT_FETCH_ERROR = /HTTP (429|5\d\d)|timeout|abort|ECONN|ENOTFOUND|EAI_AGAIN|socket|fetch failed/i;

async function inspect(session: AvatarSession, url: string): Promise<string> {
  const key = URL.canParse(url) ? new URL(url).href : url;
  const provenance = session.surfaced.get(key);
  if (!provenance) return 'refused: URL was not surfaced by a source';
  const r = await fetchImage(key, { fetch: session.deps.fetch });
  if (!r.ok) {
    if (TRANSIENT_FETCH_ERROR.test(r.error)) session.transientErrors = (session.transientErrors ?? 0) + 1;
    return `refused: ${r.error}`;
  }
  const rejection = acceptImage(r.image, session.dossier.type);
  if (rejection) return `refused: ${rejection}`;
  const ref = `img${session.verified.size + 1}`;
  session.verified.set(ref, { image: r.image, provenance });
  return `ref ${ref}: ${r.image.mime} ${r.image.width}x${r.image.height} ${Math.ceil(r.image.bytes.length / 1024)}KB via ${JSON.stringify(provenance)}`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string | null => typeof value === 'string' ? value : null;
function claims(entity: Record<string, unknown>, property: string): unknown[] {
  return list(record(entity.claims)[property]).map((c) => record(record(record(c).mainsnak).datavalue).value);
}

async function mediawikiJson(session: AvatarSession, host: string, params: Record<string, string>): Promise<Record<string, unknown>> {
  const url = new URL(`https://${host}/w/api.php`);
  url.search = new URLSearchParams({ format: 'json', language: 'en', ...params }).toString();
  const headers = { 'user-agent': 'Fiber/0.1 (https://github.com/fiber; profile-images)', accept: 'application/json' };
  const fetcher = session.deps.fetch ?? fetch;
  let response = await fetcher(url.href, { redirect: 'error', headers, signal: AbortSignal.timeout(20_000) });
  if (response.status === 429 && !session.deps.fetch) {
    const wait = Math.min(Number(response.headers.get('retry-after')) || 2, 5);
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    response = await fetcher(url.href, { redirect: 'error', headers, signal: AbortSignal.timeout(20_000) });
  }
  return record(JSON.parse(await responseText(response)));
}

async function responseText(response: Response): Promise<string> {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (reader) try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 512 * 1024) throw new Error('response too large');
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

const decode = (value: string) => value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(x[0-9a-f]+|\d+);/gi, (_m, n: string) => {
  const point = n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n);
  return point <= 0x10ffff ? String.fromCodePoint(point) : '';
});
function attributes(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) result[match[1].toLowerCase()] = decode(match[2] ?? match[3] ?? match[4]);
  return result;
}

export const AVATAR_TOOLS: readonly Tool<AvatarSession>[] = [
  {
    name: 'lookup_company', description: 'Search company names to find official domains and high-res domain icons (returns up to 5 {name, domain, website, iconUrl}).', args: ['query'],
    execute: async (s, args) => {
      const response = await (s.deps.fetch ?? fetch)(`https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(args.query)}`, {
        redirect: 'error', signal: AbortSignal.timeout(20_000),
      });
      const parsed: unknown = JSON.parse(await responseText(response));
      const hits = list(parsed).flatMap((item) => {
        const hit = record(item);
        const name = text(hit.name)?.trim(), domain = text(hit.domain)?.trim().toLowerCase();
        if (!name || !domain || domain.length > 253 || !domain.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return [];
        return [{ name, domain, website: `https://${domain}/`, iconUrl: domainIconUrl(domain) }];
      }).slice(0, 5);
      for (const hit of hits) {
        surface(s, hit.website, { kind: 'web', source: hit.website, grounded: true }, true);
        surface(s, hit.iconUrl, { kind: 'site-touch-icon', source: hit.website, grounded: true });
      }
      return JSON.stringify(hits);
    },
  },
  {
    name: 'search_commons', description: 'Search Wikimedia Commons for portraits or logos when Wikidata has no image.', args: ['query'],
    execute: async (s, args) => {
      const result = await mediawikiJson(s, 'commons.wikimedia.org', { action: 'query', list: 'search', srnamespace: '6', srlimit: '5', srsearch: args.query });
      const hits = list(record(result.query).search).slice(0, 5).flatMap((item) => {
        const hit = record(item); const title = text(hit.title);
        if (!title?.startsWith('File:')) return [];
        const url = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(title.slice(5))}?width=512`;
        surface(s, url, { kind: 'wikidata', source: title, grounded: true });
        return [{ title, snippet: text(hit.snippet), url }];
      });
      return JSON.stringify(hits);
    },
  },
  {
    name: 'search_wikidata', description: 'Search entity names, returning up to 7 QIDs and descriptions. Compare with the dossier.', args: ['query'],
    execute: async (s, args) => {
      const result = await mediawikiJson(s, 'www.wikidata.org', { action: 'wbsearchentities', search: args.query, limit: '7' });
      const hits = list(result.search).slice(0, 7).map((h) => {
        const hit = record(h); const qid = text(hit.id);
        if (qid && /^Q\d+$/.test(qid)) s.qids.add(qid);
        return { qid, label: text(hit.label), description: text(hit.description) };
      });
      return JSON.stringify(hits);
    },
  },
  {
    name: 'search_wikipedia', description: 'Full-text search English Wikipedia by name and context to surface Wikidata QIDs when search_wikidata misses.', args: ['query'],
    execute: async (s, args) => {
      const search = await mediawikiJson(s, 'en.wikipedia.org', { action: 'query', list: 'search', srlimit: '5', srsearch: args.query });
      const rawHits = list(record(search.query).search).slice(0, 5).map((item) => {
        const hit = record(item);
        return { title: text(hit.title), snippet: text(hit.snippet) };
      }).filter((h): h is { title: string; snippet: string | null } => h.title !== null);
      if (!rawHits.length) return '[]';
      const qidByTitle = new Map<string, string>();
      try {
        const props = await mediawikiJson(s, 'en.wikipedia.org', { action: 'query', prop: 'pageprops', ppprop: 'wikibase_item', titles: rawHits.map((h) => h.title).join('|') });
        for (const page of Object.values(record(record(props.query).pages))) {
          const title = text(record(page).title);
          const qid = text(record(record(page).pageprops).wikibase_item);
          if (title && qid && /^Q\d+$/.test(qid)) {
            qidByTitle.set(title, qid);
            s.qids.add(qid);
          }
        }
      } catch { /* Wikipedia pageprops failures must not drop search snippets. */ }
      return JSON.stringify(rawHits.map((h) => ({ title: h.title, qid: qidByTitle.get(h.title) ?? null, snippet: h.snippet })));
    },
  },
  {
    name: 'wikidata_entity', description: 'Read a previously surfaced QID, including identity, aliases, portrait, logo, website and X handle.', args: ['qid'],
    execute: async (s, args) => {
      if (!/^Q\d+$/.test(args.qid) || !s.qids.has(args.qid)) return 'refused: QID was not surfaced';
      const result = await mediawikiJson(s, 'www.wikidata.org', { action: 'wbgetentities', ids: args.qid, props: 'labels|aliases|descriptions|claims|sitelinks', languages: 'en' });
      const entity = record(record(result.entities)[args.qid]);
      const label = text(record(record(entity.labels).en).value);
      const enAliases = list(record(entity.aliases).en).map((a) => text(record(a).value)).filter((v): v is string => v !== null);
      const description = text(record(record(entity.descriptions).en).value);
      const p31 = claims(entity, 'P31').map((x) => text(record(x).id));
      const wikiNames = [label, ...enAliases].filter((v): v is string => v !== null).map((v) => v.toLowerCase());
      const named = [s.dossier.name, ...s.dossier.aliases].some((name) => wikiNames.includes(name.toLowerCase()));
      const grounded = s.dossier.qid === args.qid || (named && (s.dossier.type === 'person' ? p31.includes('Q5') : !p31.includes('Q5')));
      const provenance: Provenance = { kind: 'wikidata', source: args.qid, grounded };
      const urls: string[] = [], pages: string[] = [];
      for (const prop of ['P18', 'P154']) for (const file of claims(entity, prop)) {
        if (typeof file !== 'string') continue;
        const url = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=512`;
        surface(s, url, provenance); urls.push(url);
      }
      const enwikiTitle = text(record(record(entity.sitelinks).enwiki).title);
      if (enwikiTitle) try {
        const result = await mediawikiJson(s, 'en.wikipedia.org', { action: 'query', prop: 'pageimages', piprop: 'thumbnail|original', pithumbsize: '512', titles: enwikiTitle });
        for (const page of Object.values(record(record(result.query).pages))) {
          for (const image of [record(page).thumbnail, record(page).original]) {
            const url = record(image).source;
            if (remote(url)) { surface(s, url, provenance); urls.push(url); }
          }
        }
      } catch { /* Wikipedia outages must not discard Wikidata images or identity evidence. */ }
      for (const handle of claims(entity, 'P2002')) if (typeof handle === 'string') {
        const url = xUrl(handle); surface(s, url, { ...provenance, kind: 'x' }); urls.push(url);
      }
      for (const url of claims(entity, 'P856')) if (remote(url)) {
        surface(s, url, provenance, true); pages.push(url);
        if (s.dossier.type === 'org') {
          const icon = domainIconUrl(new URL(url).hostname);
          surface(s, icon, { ...provenance, kind: 'site-touch-icon' }); urls.push(icon);
        }
      }
      return JSON.stringify({ qid: args.qid, label, aliases: enAliases, description, p31, grounded, images: urls, websites: pages });
    },
  },
  {
    name: 'site_images', description: 'Read a surfaced official website or profile for social images, JSON-LD images, icons and X handle.', args: ['url'],
    execute: async (s, args) => {
      const key = URL.canParse(args.url) ? new URL(args.url).href : args.url;
      const parent = s.surfacedPages.get(key);
      if (!parent) return 'refused: website was not surfaced';
      const page = await fetchPage(key, { fetch: s.deps.fetch });
      if (!page.ok) return `refused: ${page.error}`;
      const found: { url: string; provenance: Provenance }[] = [];
      const add = (raw: string, kind: Provenance['kind']) => {
        if (!URL.canParse(raw, page.finalUrl)) return;
        const url = new URL(raw, page.finalUrl).href;
        if (!remote(url)) return;
        const provenance = { ...parent, kind, source: key };
        surface(s, url, provenance); found.push({ url, provenance });
      };
      for (const match of page.html.matchAll(/<(meta|link)\b[^>]*>/gi)) {
        const a = attributes(match[0]); const name = (a.property ?? a.name ?? '').toLowerCase();
        if (['og:image', 'og:image:url', 'twitter:image', 'twitter:image:src'].includes(name) && a.content) add(a.content, 'site-image');
        if (name === 'twitter:site' && a.content && /^@?[\w]{1,30}$/.test(a.content)) add(xUrl(a.content), 'x');
        if (/^apple-touch-icon(?:-precomposed)?$/i.test(a.rel ?? '') && a.href) add(a.href, 'site-touch-icon');
        if (/^(icon|shortcut icon)$/i.test(a.rel ?? '') && a.href) add(a.href, 'site-icon');
      }
      const images = (value: unknown): void => {
        if (typeof value === 'string') { add(value, 'site-image'); return; }
        if (Array.isArray(value)) { value.forEach(images); return; }
        const obj = record(value);
        if (typeof obj.url === 'string') add(obj.url, 'site-image');
        if (typeof obj.contentUrl === 'string') add(obj.contentUrl, 'site-image');
      };
      const visit = (value: unknown, depth = 0): void => {
        if (depth > 15) return;
        if (Array.isArray(value)) { value.forEach((v) => visit(v, depth + 1)); return; }
        for (const [key, v] of Object.entries(record(value))) {
          if (key === 'logo' || key === 'image') images(v);
          else if (typeof v === 'object') visit(v, depth + 1);
        }
      };
      for (const match of page.html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (attributes(match[1]).type?.toLowerCase() !== 'application/ld+json') continue;
        try { visit(JSON.parse(match[2])); } catch { /* Sites sometimes emit invalid JSON-LD alongside valid metadata. */ }
      }
      return JSON.stringify(found);
    },
  },
  { name: 'inspect_image', description: 'Fetch a surfaced image, validate bytes and dimensions, and mint an opaque ref for choose.', args: ['url'], execute: (s, args) => inspect(s, args.url) },
];

async function lockEntity(tx: pg.PoolClient, id: string): Promise<boolean> {
  await tx.query('select id from entities where id = $1 for update', [id]);
  return (await tx.query(`select 1 from entity_profiles where entity_id = $1 and source = 'manual'`, [id])).rowCount === 0;
}

export const AVATAR_FINALS: readonly Final<AvatarSession, Done>[] = [
  {
    name: 'choose', description: 'Choose a verified ref only when it depicts the dossier identity. Explain the identity match.', args: ['ref', 'reason'],
    commit: async (tx, callId, s, args) => {
      const v = s.verified.get(args.ref);
      if (!v) return { rejected: 'unknown image ref' };
      const rejection = acceptImage(v.image, s.dossier.type);
      if (rejection) return { rejected: rejection };
      const siteIcon = v.provenance.kind === 'site-icon' || v.provenance.kind === 'site-touch-icon';
      if (!v.provenance.grounded || (siteIcon && s.dossier.type === 'person')) return { rejected: 'image lacks authoritative identity grounding' };
      if (!(await lockEntity(tx, s.dossier.id))) return { rejected: 'profile is manually pinned' };
      if (s.dryRun) return { done: { kind: 'found', ref: args.ref, imageUrl: null, reason: args.reason } };
      const imageUrl = await savePhoto(tx, s.dossier.id, v.image);
      await tx.query(
        `insert into entity_avatars (entity_id, status, image_url, origin_url, provenance, sha256, mime, width, height, reason, call_id)
         values ($1, 'found', $2, $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict (entity_id) do update set status = 'found', image_url = excluded.image_url, origin_url = excluded.origin_url,
           provenance = excluded.provenance, sha256 = excluded.sha256, mime = excluded.mime, width = excluded.width, height = excluded.height,
           reason = excluded.reason, call_id = excluded.call_id, attempts = entity_avatars.attempts + 1, updated_at = now()`,
        [s.dossier.id, imageUrl, v.image.origin, JSON.stringify(v.provenance), v.image.sha256, v.image.mime, v.image.width, v.image.height, args.reason, callId],
      );
      return { done: { kind: 'found', ref: args.ref, imageUrl, reason: args.reason } };
    },
  },
  { name: 'give_up', description: 'Stop when no identity-grounded usable image exists, or namesakes remain ambiguous.', args: ['reason'], commit: async (_tx, _id, _s, args) => ({ done: { kind: 'gave-up', reason: args.reason } }) },
];

export async function pendingAvatars(db: Db, opts: AvatarOptions = {}): Promise<string[]> {
  const limit = opts.limit ?? null;
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) throw new Error('avatar limit must be a positive integer');
  const { rows } = await db.query(
    `select e.id from entities e left join entity_profiles p on p.entity_id = e.id
     left join entity_avatars a on a.entity_id = e.id left join entity_images ei on ei.entity_id = e.id
     where e.type in ('person', 'org') and (p.source is null or p.source <> 'manual')
       -- A card person's thumbnail photo is the publisher's own; no agent looks for another.
       and not (p.source = 'card' and p.image_url is not null)
       and ($1::text[] is null or e.id = any($1))
       and (a.entity_id is null or $2
         or (a.status = 'none' and a.attempts < 3 and a.updated_at < now() - interval '30 days')
         or (a.status = 'error' and a.attempts < 3 and a.updated_at < now() - interval '24 hours'))
     order by (ei.image_url is null) desc,
       ((select count(*) from signal_entities se where se.entity_id = e.id) +
        (select count(*) from edges ed where ed.retracted_at is null and ((ed.src_kind = 'entity' and ed.src_id = e.id) or (ed.dst_kind = 'entity' and ed.dst_id = e.id)))) desc, e.id
     limit $3`, [opts.ids?.length ? opts.ids : null, opts.force ?? false, limit],
  );
  return rows.map((r) => r.id);
}

async function recordFailure(db: Db, id: string, status: 'none' | 'error', reason: string, callId: string | null) {
  const client = await db.connect();
  try {
    await client.query('begin');
    if (await lockEntity(client, id)) await client.query(
      `insert into entity_avatars (entity_id, status, reason, call_id) values ($1, $2, $3, $4)
       on conflict (entity_id) do update set status = excluded.status, reason = excluded.reason, call_id = excluded.call_id,
         image_url = null, sha256 = null, origin_url = null, provenance = null, mime = null, width = null, height = null,
         attempts = entity_avatars.attempts + 1, updated_at = now()
       where entity_avatars.status <> 'found'`, [id, status, reason, callId],
    );
    await client.query('commit');
  } catch (err) { await client.query('rollback'); throw err; }
  finally { client.release(); }
}

export async function findAvatar(db: Db, entityId: string, deps: AvatarDeps = {}, opts: AvatarOptions = {}) {
  if (!(await pendingAvatars(db, { ...opts, ids: [entityId], limit: 1 })).length) return { kind: 'skipped' as const, entityId };
  const dossier = await loadDossier(db, entityId);
  if (!dossier) return { kind: 'skipped' as const, entityId };
  const budget = deps.budget ?? AVATAR_BUDGET;
  const session: AvatarSession = { dossier, deps, dryRun: opts.dryRun ?? false, surfaced: new Map(), surfacedPages: new Map(), qids: new Set(dossier.qid ? [dossier.qid] : []), verified: new Map() };
  if (dossier.website) surface(session, dossier.website, { kind: 'profile', source: dossier.id, grounded: true }, true);
  if (dossier.profileUrl) surface(session, dossier.profileUrl, { kind: 'profile', source: dossier.id, grounded: true }, true);
  const initial: Step[] = [];
  const hasNonXSeed = dossier.seeds.some((s) => s.provenance.kind !== 'x');
  const xOnlyAuto = dossier.id.startsWith('p:x-') && !hasNonXSeed && !dossier.qid && !dossier.website && !dossier.profileUrl;
  for (const seed of dossier.seeds) surface(session, seed.url, seed.provenance);
  for (const url of [...session.surfaced.keys()].slice(0, budget.fetches)) {
    const observation = await inspect(session, url);
    initial.push({ action: { note: 'Known dossier image', tool: 'inspect_image', args: { url } }, observation, fetches: 1 });
    // For X-only auto-promoted accounts, stop once the primary X avatar verifies so unavatar fallback is not fetched unnecessarily.
    if (xOnlyAuto && [...session.verified.values()].some((v) => v.provenance.kind === 'x' && v.provenance.grounded)) break;
  }
  const directX = xOnlyAuto ? [...session.verified.entries()].find(([, v]) => v.provenance.kind === 'x' && v.provenance.grounded) : undefined;
  if (directX) {
    const [ref, verified] = directX;
    const reason = `Grounded X profile picture for ${verified.provenance.source}`;
    if (opts.dryRun) return { kind: 'done' as const, value: { kind: 'found' as const, ref, imageUrl: null, reason }, callId: null, entityId };
    const client = await db.connect();
    try {
      await client.query('begin');
      if (!(await lockEntity(client, entityId))) {
        await client.query('rollback');
        return { kind: 'skipped' as const, entityId };
      }
      const imageUrl = await savePhoto(client, entityId, verified.image);
      await client.query(
        `insert into entity_avatars (entity_id, status, image_url, origin_url, provenance, sha256, mime, width, height, reason, call_id)
         values ($1, 'found', $2, $3, $4, $5, $6, $7, $8, $9, null)
         on conflict (entity_id) do update set status = 'found', image_url = excluded.image_url, origin_url = excluded.origin_url,
           provenance = excluded.provenance, sha256 = excluded.sha256, mime = excluded.mime, width = excluded.width, height = excluded.height,
           reason = excluded.reason, call_id = null, attempts = entity_avatars.attempts + 1, updated_at = now()`,
        [entityId, imageUrl, verified.image.origin, JSON.stringify(verified.provenance), verified.image.sha256, verified.image.mime, verified.image.width, verified.image.height, reason],
      );
      await client.query('commit');
      return { kind: 'done' as const, value: { kind: 'found' as const, ref, imageUrl, reason }, callId: null, entityId };
    } catch (err) { await client.query('rollback'); throw err; }
    finally { client.release(); }
  }
  const hasXSeed = dossier.seeds.some((s) => s.provenance.kind === 'x' && s.provenance.grounded);
  if (hasXSeed && session.verified.size === 0 && (session.transientErrors ?? 0) > 0 && !dossier.qid && !dossier.website && !dossier.profileUrl) {
    const reason = 'X avatar seed transiently unavailable; deferring retry without LLM';
    if (!opts.dryRun) await recordFailure(db, entityId, 'error', reason, null);
    return { kind: 'error' as const, error: reason, callId: null, entityId };
  }
  if (dossier.type === 'org' && dossier.website) surface(session, domainIconUrl(new URL(dossier.website).hostname), { kind: 'site-touch-icon', source: dossier.website, grounded: true });
  const result = await runToolLoop(db, {
    id: 'avatar', prompt: await loadPrompt('avatar', AVATAR_VERSION), subject: { kind: 'entity', id: entityId },
    dossier: JSON.stringify(dossier), attempt: randomUUID(), budget, tools: AVATAR_TOOLS, finals: AVATAR_FINALS, model: deps.model ?? 'haiku', thinking: false,
  }, session, deps.run ?? runClaude, initial);
  if (!opts.dryRun && (result.kind !== 'done' || result.value.kind === 'gave-up')) {
    const reason = result.kind === 'done' ? result.value.reason : result.kind === 'error' ? result.error : 'budget exhausted';
    const transient = result.kind === 'done' && session.verified.size === 0 && (session.transientErrors ?? 0) > 0;
    await recordFailure(db, entityId, result.kind === 'done' && !transient ? 'none' : 'error', reason, result.callId);
  }
  return { ...result, entityId };
}

export async function findAvatars(db: Db, opts: AvatarOptions = {}, deps: AvatarDeps = {}) {
  const concurrency = opts.concurrency ?? 2;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('avatar concurrency must be a positive integer');
  const ids = await pendingAvatars(db, opts);
  const results: Awaited<ReturnType<typeof findAvatar>>[] = [];
  await eachConcurrent(ids, concurrency, async (id) => { results.push(await findAvatar(db, id, deps, opts)); }, (id) => [id]);
  return results;
}
