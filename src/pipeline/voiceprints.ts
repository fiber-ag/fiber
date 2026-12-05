import type { Db } from '../db/pool.ts';

// ponytail: thresholds guessed before any cross-session data; set them from the first real sessions' similarities.
export const MATCH = 0.75;
export const MARGIN = 0.05;
export const WEAK = 0.55;
export const MIN_N = 3;
export const TOP = 3;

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

// Code only. Each unnamed voice heard long enough is compared with the voiceprints of other sessions. A clear best
// match names the voice with no model call; a weak one leaves its top candidates for the speaker agent.
export async function matchVoices(db: Db): Promise<{ matched: number; weak: number }> {
  const voices = (await db.query(
    `select v.session_id, v.label, v.embedding, v.n from session_voices v
     where v.n >= $1 and not exists (select 1 from stream_speakers ss where ss.session_id = v.session_id and ss.label = v.label
       and (ss.entity_id is not null or ss.retracted_at is not null or ss.method in ('human', 'transcript')))`, [MIN_N])).rows;
  if (voices.length === 0) return { matched: 0, weak: 0 };
  const prints = (await db.query(
    `select vp.session, coalesce(c.canonical, vp.person_id) as person_id, e.name, vp.embedding
     from voiceprints vp left join entity_canonical c on c.id = vp.person_id
     join entities e on e.id = coalesce(c.canonical, vp.person_id)`)).rows;
  let matched = 0, weak = 0;
  for (const v of voices) {
    const ranked = rankPeople(v.embedding, prints.filter((p) => p.session !== v.session_id));
    const [top, next] = ranked;
    if (top && top.similarity >= MATCH && top.similarity - (next?.similarity ?? 0) >= MARGIN) {
      await db.query(
        `insert into stream_speakers (session_id, label, name, entity_id, evidence, confidence, method, call_id) values ($1, $2, $3, $4, $5, $6, 'voiceprint', null)
         on conflict (session_id, label) do update set name = excluded.name, role = null, entity_id = excluded.entity_id, evidence = excluded.evidence,
           confidence = excluded.confidence, method = excluded.method, call_id = null, updated_at = now()`,
        [v.session_id, v.label, top.name, top.person_id, `voiceprint ${top.similarity} to ${top.person_id} (${v.n} windows)`, top.similarity]);
      await db.query('update session_voices set candidates = null where session_id = $1 and label = $2', [v.session_id, v.label]);
      matched++;
      continue;
    }
    const strong = ranked.filter((c) => c.similarity >= WEAK).slice(0, TOP);
    await db.query('update session_voices set candidates = $3 where session_id = $1 and label = $2',
      [v.session_id, v.label, strong.length ? JSON.stringify(strong) : null]);
    if (strong.length) weak++;
  }
  return { matched, weak };
}

// A voiceprint comes only from a link the transcript or a person evidenced, so a wrong voiceprint match never
// reinforces itself. One print per person and session, refreshed as the session's centroid grows.
export async function storeVoiceprints(db: Db): Promise<{ stored: number }> {
  const r = await db.query(
    `insert into voiceprints (person_id, embedding, session, label, n)
     -- Two labels of one session can be one person (a diarizer split); the longer-heard voice is the print.
     select distinct on (coalesce(c.canonical, ss.entity_id), v.session_id) coalesce(c.canonical, ss.entity_id), v.embedding, v.session_id, v.label, v.n
     from stream_speakers ss join session_voices v on v.session_id = ss.session_id and v.label = ss.label
     left join entity_canonical c on c.id = ss.entity_id
     where ss.entity_id is not null and ss.method in ('transcript', 'human') and ss.retracted_at is null and v.n >= $1
     order by coalesce(c.canonical, ss.entity_id), v.session_id, v.n desc, v.label
     on conflict (person_id, session) do update set embedding = excluded.embedding, label = excluded.label, n = excluded.n
       where voiceprints.n is distinct from excluded.n or voiceprints.embedding is distinct from excluded.embedding`, [MIN_N]);
  return { stored: r.rowCount ?? 0 };
}
