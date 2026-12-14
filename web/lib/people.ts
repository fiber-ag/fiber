import type pg from "pg";
import { pool } from "./db.ts";

export type PersonRef = { id: string; name: string; image: string | null; headline: string | null };
/** Just enough of a tracked topic to link to it. */
export type TopicRef = { id: string; name: string };

/** A thing (not a person) that people's live claims are about: what a reader tracks as a topic. */
export type Topic = {
  id: string;
  name: string;
  type: string;
  image: string | null;
  claims: number;
  people: number;
  lastAt: string;
  /** The people who spoke on it most recently, newest first, at most three. */
  voices: { id: string; name: string; image: string | null }[];
};

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/** People by id, in the order given; ids that are not a person drop out. */
export async function peopleByIds(ids: string[], db: pg.Pool = pool): Promise<PersonRef[]> {
  if (!ids.length) return [];
  const { rows } = await db.query(
    `select en.id, en.name, ei.image_url as image, p.headline
     from entities en left join entity_images ei on ei.entity_id = en.id
     left join entity_profiles p on p.entity_id = en.id and p.source <> 'none'
     where en.id = any($1::text[]) and en.type = 'person'`,
    [ids],
  );
  const by = new Map(rows.map((r) => [r.id as string, { id: r.id, name: r.name, image: r.image ?? null, headline: r.headline ?? null }]));
  return ids.flatMap((id) => by.get(id) ?? []);
}

/** Topics by id, in the order given; ids that are a person or unknown drop out. */
export async function topicsByIds(ids: string[], db: pg.Pool = pool): Promise<TopicRef[]> {
  if (!ids.length) return [];
  const { rows } = await db.query(`select id, name from entities where id = any($1::text[]) and type <> 'person'`, [ids]);
  const by = new Map(rows.map((r) => [r.id as string, { id: r.id as string, name: r.name as string }]));
  return ids.flatMap((id) => by.get(id) ?? []);
}

/**
 * Topics ranked by how many distinct people spoke on them, then by claims. `ids` limits to those topics, `q` matches
 * the name, `days` the window, and `relatedTo` keeps only topics named in the same claims as that one.
 */
export async function listTopics(
  f: { ids?: string[]; q?: string | null; days?: number | null; relatedTo?: string | null; limit?: number; offset?: number } = {},
  db: pg.Pool = pool,
): Promise<Topic[]> {
  const params: unknown[] = [Math.min(Math.max(f.limit ?? 24, 1), 200)];
  const arg = (v: unknown) => `$${params.push(v)}`;
  let where = "";
  const exact = f.q?.trim() ? `lower(t.name) = lower(${arg(f.q.trim())})` : null;
  if (f.ids) where += ` and a.dst_id = any(${arg(f.ids)}::text[])`;
  if (f.q?.trim()) where += ` and t.name ilike ${arg(`%${f.q.trim().replace(/[\\%_]/g, "\\$&")}%`)}`;
  if (f.days && f.days > 0) where += ` and c.first_said_at >= now() - make_interval(days => ${arg(Math.trunc(f.days))}::int)`;
  if (f.relatedTo) {
    const r = arg(f.relatedTo);
    where += ` and a.dst_id <> ${r} and exists (select 1 from edges r where r.rel = 'about' and r.src_kind = 'claim' and r.src_id = a.src_id
      and r.dst_kind = 'entity' and r.dst_id = ${r} and r.retracted_at is null)`;
  }
  const { rows } = await db.query(
    `with hits as (
       select a.dst_id as topic_id, ${exact ?? "false"} as exact, c.id as claim_id, c.first_said_at as at, v.src_id as person_id
       from edges a
       join claims c on c.id::text = a.src_id and c.status = 'live'
       join entities t on t.id = a.dst_id and t.type <> 'person'
       join edges v on v.rel = 'voices' and v.src_kind = 'entity' and v.dst_kind = 'claim' and v.dst_id = a.src_id and v.retracted_at is null
       join entities pe on pe.id = v.src_id and pe.type = 'person'
       where a.rel = 'about' and a.src_kind = 'claim' and a.dst_kind = 'entity' and a.retracted_at is null
         and not exists (select 1 from edges al where al.rel = 'alias_of' and al.src_kind = 'entity' and al.src_id = a.dst_id and al.retracted_at is null)
         ${where}
     ), per_person as (
       select topic_id, person_id, max(at) as at from hits group by 1, 2
     ), ranked as (
       select topic_id, bool_or(exact) as exact, count(distinct claim_id)::int as claims, count(distinct person_id)::int as people, max(at) as at
       from hits group by 1 order by exact desc, people desc, claims desc, at desc, topic_id limit $1 offset ${arg(f.offset ?? 0)}
     )
     select t.id, t.name, t.type, ei.image_url as image, r.claims, r.people, to_char(r.at at time zone 'UTC', ${ISO}) as last_at,
       (select coalesce(json_agg(json_build_object('id', p.id, 'name', p.name, 'image', pi.image_url) order by pp.at desc), '[]')
        from (select person_id, at from per_person where topic_id = t.id order by at desc limit 3) pp
        join entities p on p.id = pp.person_id left join entity_images pi on pi.entity_id = p.id) as voices
     from ranked r join entities t on t.id = r.topic_id left join entity_images ei on ei.entity_id = t.id
     order by r.exact desc, r.people desc, r.claims desc, r.at desc, t.id`,
    params,
  );
  return rows.map((r) => ({
    id: r.id, name: r.name, type: r.type, image: r.image ?? null, claims: r.claims, people: r.people, lastAt: r.last_at, voices: r.voices,
  }));
}

/** Recent stories where two different people each have a statement about the same topic. */
export async function comparisonStories(topicId: string, days: number, db: pg.Pool = pool) {
  const { rows } = await db.query<{ id: string; title: string; people: number }>(
    `select st.id::text as id, st.title, count(distinct v.src_id)::int as people
     from edges a
     join claims c on c.id::text = a.src_id and c.status = 'live'
     join edges i on i.rel = 'in_story' and i.src_kind = 'claim' and i.src_id = a.src_id and i.dst_kind = 'story' and i.retracted_at is null
     join stories st on st.id::text = i.dst_id and st.status <> 'merged'
     join edges v on v.rel = 'voices' and v.src_kind = 'entity' and v.dst_kind = 'claim' and v.dst_id = a.src_id and v.retracted_at is null
     join entities pe on pe.id = v.src_id and pe.type = 'person'
     where a.rel = 'about' and a.src_kind = 'claim' and a.dst_kind = 'entity' and a.dst_id = $1 and a.retracted_at is null
       and ($2::int = 0 or c.first_said_at >= now() - make_interval(days => $2::int))
       and not exists (select 1 from edges other where other.rel = 'voices' and other.src_kind = 'entity' and other.dst_kind = 'claim'
          and other.dst_id = v.dst_id and other.src_id <> v.src_id and other.retracted_at is null)
     group by st.id having count(distinct v.src_id) > 1
     order by max(c.first_said_at) desc, st.id desc`,
    [topicId, days],
  );
  return rows;
}
