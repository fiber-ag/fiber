import type { Db } from '../db/pool.ts';
import { canonical } from '../registry.ts';
import { stripTitles } from '../speakers.ts';

// The confidence of a name-to-person link: a registry person, or a person entity made for the name.
const REGISTRY_CONFIDENCE = 0.9;
const CREATED_CONFIDENCE = 0.7;

const slug = (name: string) => name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// A speaker's name to a person entity: the registry person with that exact full name, else the person entity made
// for that name before (from any session), else, when `create` allows it, a new one. A new entity gets no alias, so
// triage never matches it in text. A first name alone is not enough to name a person.
export async function speakerEntity(db: Db, name: string, session: string, evidence: string, create = true): Promise<{ id: string; confidence: number } | null> {
  const clean = stripTitles(name);
  if (clean.split(' ').length < 2 || !slug(clean)) return null;
  const id = `p:${slug(clean)}`;
  const found = (await db.query(
    `select id, meta->>'origin' as origin from entities where type = 'person' and (lower(name) = lower($1) or id = $2)
     order by (meta->>'origin' = 'speaker') nulls first, id limit 1`, [clean, id])).rows[0];
  if (found) return { id: await canonical(db, found.id), confidence: found.origin === 'speaker' ? CREATED_CONFIDENCE : REGISTRY_CONFIDENCE };
  if (!create) return null;
  await db.query(
    `insert into entities (id, type, name, meta) values ($1, 'person', $2, $3) on conflict (id) do nothing`,
    [id, clean, { origin: 'speaker', session, evidence }]);
  return { id, confidence: CREATED_CONFIDENCE };
}

// Code only. The box names a voice; this links that name to a person, then gives each conversation turn by a linked
// voice its person, with the confidence of the link and the words that named the voice. How the voice was named and
// how sure the box is of the name (method, confidence) stay as the box sent them. A voice renamed later moves its turns.
// A name heard in the transcript is spelt as the recogniser heard it, so it links only to a person already known and
// never makes a new one: that takes a name read off a caption, a video's description or its thumbnail (all spelt by the
// publisher), or a human.
export async function assignSpeakers(db: Db): Promise<{ linked: number; assigned: number }> {
  const unlinked = (await db.query(
    `select session_id, label, name, evidence, method from stream_speakers where entity_id is null and retracted_at is null and not promo and name like '% %'`)).rows;
  let linked = 0;
  for (const u of unlinked) {
    const e = await speakerEntity(db, u.name, u.session_id, u.evidence, ['caption', 'description', 'thumbnail', 'human'].includes(u.method));
    if (!e) continue;
    await db.query(`update stream_speakers set entity_id = $3, link_confidence = $4, method = coalesce(method, 'transcript') where session_id = $1 and label = $2`,
      [u.session_id, u.label, e.id, e.confidence]);
    linked++;
  }
  const r = await db.query(
    `update spans sp set person_id = ss.entity_id, person_evidence = ss.evidence, person_call_id = ss.call_id,
       person_confidence = coalesce(ss.link_confidence, ss.confidence)
     from episodes e, stream_speakers ss
     where sp.episode_id = e.id and e.kind = 'stream' and ss.session_id::text = e.stream_session_id and ss.label = sp.voice_label
       and ss.entity_id is not null and ss.retracted_at is null and sp.noise = 'conversation'
       and (sp.person_id is distinct from ss.entity_id or sp.person_confidence is distinct from coalesce(ss.link_confidence, ss.confidence))`);
  return { linked, assigned: r.rowCount ?? 0 };
}
