import type { Db } from '../db/pool.ts';

// ponytail: thresholds guessed before any cross-session data; set them from the first real sessions' similarities.
export const MATCH = 0.75;
export const MARGIN = 0.05;
export const MIN_N = 3;

export type Candidate = { person_id: string; name: string; similarity: number };

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

// Each person's best similarity over their voiceprints, best person first.
export function rankPeople(voice: number[], prints: { person_id: string; name: string; embedding: number[] }[]): Candidate[] {
  const best = new Map<string, Candidate>();
  for (const p of prints) {
    const similarity = Math.round(cosine(voice, p.embedding) * 1000) / 1000;
    if (similarity > (best.get(p.person_id)?.similarity ?? -Infinity)) best.set(p.person_id, { person_id: p.person_id, name: p.name, similarity });
  }
  return [...best.values()].sort((a, b) => b.similarity - a.similarity);
}

// Code only. Each voice the box has not named, heard long enough, is compared with the voiceprints of other sessions.
// A clear best match names the voice as that person; anything less leaves it unnamed for the box to name.
export async function matchVoices(db: Db): Promise<{ matched: number }> {
  const voices = (await db.query(
    `select v.session_id, v.label, v.embedding, v.n from session_voices v
     where v.n >= $1 and not exists (select 1 from stream_speakers ss where ss.session_id = v.session_id and ss.label = v.label
       and (ss.entity_id is not null or ss.retracted_at is not null or ss.promo or ss.method in ('human', 'transcript', 'caption', 'description', 'thumbnail')))`, [MIN_N])).rows;
  if (voices.length === 0) return { matched: 0 };
  const prints = (await db.query(
    `select vp.session, coalesce(c.canonical, vp.person_id) as person_id, e.name, vp.embedding
     from voiceprints vp left join entity_canonical c on c.id = vp.person_id
     join entities e on e.id = coalesce(c.canonical, vp.person_id)`)).rows;
  let matched = 0;
  for (const v of voices) {
    // A voiceprint of another length came from another voice model: the two cannot be compared.
    const [top, next] = rankPeople(v.embedding, prints.filter((p) => p.session !== v.session_id && p.embedding.length === v.embedding.length));
    if (top && top.similarity >= MATCH && top.similarity - (next?.similarity ?? 0) >= MARGIN) {
      await db.query(
        // The role and organisation come with the person: the latest a caption or the transcript gave them in any session.
        `insert into stream_speakers (session_id, label, name, entity_id, evidence, confidence, method, call_id, role)
         values ($1, $2, $3, $4, $5, $6, 'voiceprint', null, (select role from stream_speakers
           where entity_id = $4 and role is not null and retracted_at is null order by updated_at desc limit 1))
         on conflict (session_id, label) do update set name = excluded.name, role = excluded.role, entity_id = excluded.entity_id, evidence = excluded.evidence,
           confidence = excluded.confidence, method = excluded.method, call_id = null, updated_at = now()`,
        [v.session_id, v.label, top.name, top.person_id, `voiceprint ${top.similarity} to ${top.person_id} (${v.n} windows)`, top.similarity]);
      matched++;
    }
  }
  return { matched };
}

// A voiceprint comes only from a name the box read on a caption or a person set: a transcript name can sit on the
// wrong voice, and a voiceprint match must never reinforce itself. One print per person and session, refreshed as the
// session's centroid grows, and gone once its voice is no longer that person's: the box names returning voices by
// these, so a print left behind by a name since corrected would keep naming the wrong voice.
export async function storeVoiceprints(db: Db): Promise<{ stored: number }> {
  await db.query(
    `delete from voiceprints vp where not exists (
       select 1 from stream_speakers ss
       left join entity_canonical c on c.id = ss.entity_id left join entity_canonical pc on pc.id = vp.person_id
       where ss.session_id = vp.session and ss.label = vp.label and ss.merged_into is null and ss.retracted_at is null and not ss.promo
         and ss.method in ('caption', 'human') and coalesce(c.canonical, ss.entity_id) = coalesce(pc.canonical, vp.person_id))`);
  const r = await db.query(
    `insert into voiceprints (person_id, embedding, session, label, n)
     -- Two labels of one session can be one person (a diarizer split); the longer-heard voice is the print.
     select distinct on (coalesce(c.canonical, ss.entity_id), v.session_id) coalesce(c.canonical, ss.entity_id), v.embedding, v.session_id, v.label, v.n
     from stream_speakers ss join session_voices v on v.session_id = ss.session_id and v.label = ss.label
     left join entity_canonical c on c.id = ss.entity_id
     where ss.entity_id is not null and ss.method in ('caption', 'human') and ss.retracted_at is null and not ss.promo and v.n >= $1
     order by coalesce(c.canonical, ss.entity_id), v.session_id, v.n desc, v.label
     on conflict (person_id, session) do update set embedding = excluded.embedding, label = excluded.label, n = excluded.n
       where voiceprints.n is distinct from excluded.n or voiceprints.embedding is distinct from excluded.embedding`, [MIN_N]);
  return { stored: r.rowCount ?? 0 };
}
