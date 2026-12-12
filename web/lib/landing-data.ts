import type pg from "pg";
import { pool } from "./db.ts";
import { pickImages, pickPerspectives, type ImageCandidate, type LandingStory, type VoicedClaim } from "./landing.ts";
import type { StoryRowView } from "./stories.ts";

function push<V>(m: Map<string, V[]>, k: string, v: V) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

/** A story's live claims through active membership edges; `$1` is the story ids. */
const MEMBER = `
  select i.dst_id as story_id, c.id as claim_id, c.statement, c.first_said_at
  from edges i join claims c on c.id::text = i.src_id and c.status = 'live'
  where i.rel = 'in_story' and i.src_kind = 'claim' and i.dst_kind = 'story' and i.retracted_at is null and i.dst_id = any($1::text[])`;

/**
 * Per story, the pictures of the articles its live claims are evidenced by, with how many of its claims cite each and
 * how many items anywhere carry it (one pass over items for the page, not one per picture).
 */
async function imagesFor(db: pg.Pool, ids: string[]): Promise<Map<string, ImageCandidate[]>> {
  const { rows } = await db.query(
    `with member as (${MEMBER}), pic as (
       select m.story_id, it.image_url as url, count(distinct m.claim_id)::int as claims, max(m.first_said_at) as at
       from member m
       join edges ev on ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.src_id = m.claim_id::text and ev.dst_kind = 'span'
         and ev.retracted_at is null
       join spans sp on sp.id::text = ev.dst_id
       join episode_items ei on ei.episode_id = sp.episode_id
       join items it on it.id = ei.item_id and it.image_url is not null
       group by 1, 2
     ), uses as (
       -- ponytail: items.image_url has no index, so this scans items once per page; index it if items reach the millions.
       select image_url as url, count(*)::int as uses from items where image_url in (select url from pic) group by 1
     )
     select p.story_id, p.url, p.claims, u.uses from pic p join uses u using (url) order by p.story_id, p.at desc, p.url`,
    [ids]);
  const out = new Map<string, ImageCandidate[]>();
  for (const r of rows) push(out, r.story_id, { url: r.url, uses: r.uses, claims: r.claims });
  return out;
}

/** Per story, each named person's live claims in it, with how many people voice each claim. */
async function voicedFor(db: pg.Pool, ids: string[]): Promise<Map<string, VoicedClaim[]>> {
  const { rows } = await db.query(
    `select m.story_id, m.claim_id::text as claim_id, m.statement,
       to_char(m.first_said_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
       en.id, en.name, im.image_url as image, count(*) over (partition by m.story_id, m.claim_id)::int as voices
     from (${MEMBER}) m
     join edges v on v.rel = 'voices' and v.src_kind = 'entity' and v.dst_kind = 'claim' and v.dst_id = m.claim_id::text and v.retracted_at is null
     join entities en on en.id = v.src_id and en.type = 'person'
     left join entity_images im on im.entity_id = en.id`,
    [ids]);
  const out = new Map<string, VoicedClaim[]>();
  for (const r of rows) {
    push(out, r.story_id, {
      person: { id: r.id, name: r.name, image: r.image ?? null },
      claim: { id: r.claim_id, statement: r.statement, at: r.at },
      voices: r.voices,
    });
  }
  return out;
}

/** Trending rows as landing stories: two batched queries for the page, whatever its length. */
export async function landingStories(stories: StoryRowView[], db: pg.Pool = pool): Promise<LandingStory[]> {
  const ids = stories.map((s) => s.id);
  if (!ids.length) return [];
  const [images, voiced] = await Promise.all([imagesFor(db, ids), voicedFor(db, ids)]);
  const picked = pickImages(ids, images);
  return stories.map((s) => ({ ...s, images: picked.get(s.id) ?? [], perspectives: pickPerspectives(voiced.get(s.id) ?? []) }));
}
