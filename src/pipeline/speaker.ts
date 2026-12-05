import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import type { RunClaude } from '../llm.ts';
import { turnLines, type Segment } from '../poll.ts';
import { canonical, loadAliases } from '../registry.ts';
import { buildSchema, isEvidenced, namerDecision, personNames, sessionSpeakers, stripTitles, userMessage, type Named, type Speaker } from '../speakers.ts';
import { buildMatcher } from '../triage.ts';
import { normalize } from '../extract.ts';
import type { Candidate } from './voiceprints.ts';

export const SPEAKER_PROMPT = 'v2';
const RECENT_S = 600;

// A name the transcript evidenced: fixed confidences. Voiceprint links carry their similarity instead.
const REGISTRY_CONFIDENCE = 0.9;
const CREATED_CONFIDENCE = 0.7;

type SpeakerInput = {
  episodeId: string; sessionId: string; lastSeq: string; labels: string[]; transcript: string; known: Speaker[];
  // Weak voiceprint matches per label, from matchVoices; labels a person set or retracted are never renamed.
  candidates: Record<string, Candidate[]>; locked: string[];
};

const candidateLines = (candidates: Record<string, Candidate[]>) => Object.keys(candidates).length
  ? ['Voiceprint candidates (similarity from code):',
     ...Object.entries(candidates).map(([label, cs]) => `- ${label}: ${cs.map((c) => `${c.name} ${c.similarity}`).join(', ')}`)]
  : [];

export async function speakerAgent(prompt?: Prompt): Promise<Agent<SpeakerInput, Named[], { named: number; dropped: string[] }>> {
  return {
    id: 'speaker',
    prompt: prompt ?? await loadPrompt('speaker', SPEAKER_PROMPT),
    schema: (input) => buildSchema(input.labels),
    message: (input) => userMessage(input.transcript, input.known, candidateLines(input.candidates)),
    parse: (output) => {
      const o = output as { speakers?: unknown } | null;
      if (!Array.isArray(o?.speakers)) throw new Error('no speakers array');
      return o.speakers as Named[];
    },
    store: async (tx, callId, input, proposed) => {
      const dropped: string[] = [];
      const kept = new Set<string>();
      for (const p of proposed) {
        const candidate = input.candidates[p.label]?.find((c) => c.name.toLowerCase() === stripTitles(p.name).toLowerCase());
        if (!input.labels.includes(p.label)) dropped.push(`label ${p.label}: not a voice in the transcript`);
        else if (kept.has(p.label)) dropped.push(`label ${p.label}: named twice`);
        else if (input.locked.includes(p.label)) dropped.push(`label ${p.label}: set by a person`);
        else if (candidate) {
          // A voiceprint candidate the transcript fits: the evidence must be words of one transcript line, but need not name them.
          const evidence = normalize(p.evidence);
          const lines = input.transcript.split('\n').map((l) => normalize(l.replace(/^\[[^\]]*\]\s*/, '')));
          if (evidence.split(' ').length < 3 || !lines.some((l) => l.includes(evidence))) {
            dropped.push(`label ${p.label}: evidence is not three words of one transcript line`);
            continue;
          }
          kept.add(p.label);
          await tx.query(
            `insert into stream_speakers (session_id, label, name, role, entity_id, evidence, call_id, confidence, method)
             values ($1, $2, $3, $4, $5, $6, $7, $8, 'agent+voiceprint')
             on conflict (session_id, label) do update set name = excluded.name, role = excluded.role, entity_id = excluded.entity_id,
               evidence = excluded.evidence, call_id = excluded.call_id, confidence = excluded.confidence, method = excluded.method, updated_at = now()`,
            [input.sessionId, p.label, candidate.name, p.role?.trim() || null, candidate.person_id, `voiceprint ${candidate.similarity}; ${p.evidence}`, callId, candidate.similarity]);
        } else if (!isEvidenced(p, input.transcript)) dropped.push(`label ${p.label}: evidence does not name ${p.name} in the transcript`);
        else {
          kept.add(p.label);
          // The link is cleared unless the same name was already linked from the transcript; assignSpeakers links it again in code.
          await tx.query(
            `insert into stream_speakers (session_id, label, name, role, entity_id, evidence, call_id, method) values ($1, $2, $3, $4, null, $5, $6, 'transcript')
             on conflict (session_id, label) do update set name = excluded.name, role = excluded.role,
               entity_id = case when stream_speakers.name = excluded.name and stream_speakers.method = 'transcript' then stream_speakers.entity_id end,
               confidence = case when stream_speakers.name = excluded.name and stream_speakers.method = 'transcript' then stream_speakers.confidence end,
               method = excluded.method, evidence = excluded.evidence, call_id = excluded.call_id, updated_at = now()`,
            [input.sessionId, p.label, p.name.trim(), p.role?.trim() || null, p.evidence, callId]);
        }
      }
      if (Object.keys(input.candidates).length) {
        await tx.query('update session_voices set asked_call_id = $3 where session_id = $1 and label = any($2)', [input.sessionId, Object.keys(input.candidates), callId]);
      }
      await tx.query('update llm_calls set dropped = $1 where id = $2', [dropped, callId]);
      return { named: kept.size, dropped };
    },
  };
}

export type SpeakerSummary = { calls: number; errors: number; named: number; dropped: number; cost_usd: number };

// Names the voices of each stream session from its last ten minutes, once per batch of new segments, and only when
// the new text names someone the session has not named yet. The cursor advances even after a failed call: the next
// call re-reads the last ten minutes, so nothing is lost and a failing session is not retried every pass.
export async function nameStreamSpeakers(db: Db, { run, prompt, limit = null }: { run?: RunClaude; prompt?: Prompt; limit?: number | null } = {}): Promise<SpeakerSummary> {
  const sum: SpeakerSummary = { calls: 0, errors: 0, named: 0, dropped: 0, cost_usd: 0 };
  const sessions = (await db.query(
    `select e.id::text as episode_id, s.id as session_id, s.named_seq, x.last_seq
     from episodes e join stream_sessions s on s.id::text = e.stream_session_id
     cross join lateral (select max(seq) as last_seq from stream_segments g where g.session_id = s.id) x
     where e.kind = 'stream' and x.last_seq > s.named_seq order by e.id limit $1`, [limit])).rows;
  if (sessions.length === 0) return sum;
  const match = buildMatcher(await loadAliases(db));
  const persons = new Set<string>((await db.query(`select id from entities where type = 'person'`)).rows.map((r) => r.id));
  const agent = await speakerAgent(prompt);

  for (const s of sessions) {
    const advance = () => db.query('update stream_sessions set named_seq = greatest(named_seq, $2) where id = $1', [s.session_id, s.last_seq]);
    const segments: Segment[] = (await db.query(
      `select id, t0, t1, text, speaker from stream_segments
       where session_id = $1 and seq <= $2
         and t1 >= (select max(t1) from stream_segments where session_id = $1 and seq <= $2) - $3
       order by t0, seq`, [s.session_id, s.last_seq, RECENT_S])).rows;
    const labels = [...new Set(segments.map((g) => g.speaker).filter((l): l is string => l !== null))].sort();
    const known = await sessionSpeakers(db, s.session_id);
    const fresh: string = (await db.query(
      `select coalesce(string_agg(text, ' ' order by t0, seq), '') as text from stream_segments where session_id = $1 and seq > $2 and seq <= $3`,
      [s.session_id, s.named_seq, s.last_seq])).rows[0].text;
    const voices = (await db.query(
      `select v.label, v.candidates, v.asked_call_id from session_voices v
       where v.session_id = $1 and v.candidates is not null and v.label = any($2)
         and not exists (select 1 from stream_speakers ss where ss.session_id = v.session_id and ss.label = v.label and ss.entity_id is not null)`,
      [s.session_id, labels])).rows;
    const candidates: Record<string, Candidate[]> = Object.fromEntries(voices.map((v) => [v.label, v.candidates]));
    const unasked = voices.filter((v) => v.asked_call_id === null).map((v) => v.label);
    const named = labels.length ? namerDecision(personNames(fresh, match, persons), known.map((k) => k.name)) : { call: false, reason: 'skip (no voices)' };
    const decision = !named.call && unasked.length ? { call: true, reason: `call (voiceprint candidates: ${unasked.join(', ')})` } : named;
    if (!decision.call) {
      await advance();
      continue;
    }
    const locked: string[] = (await db.query(
      `select label from stream_speakers where session_id = $1 and (method = 'human' or retracted_at is not null)`, [s.session_id])).rows.map((r) => r.label);
    const input: SpeakerInput = { episodeId: s.episode_id, sessionId: s.session_id, lastSeq: s.last_seq, labels, transcript: turnLines({ t0: 0, t1: 0, segments }), known, candidates, locked };
    const r = await runAgent(db, agent, { kind: 'episode', id: s.episode_id }, input, run);
    await advance();
    sum.calls++;
    sum.cost_usd += r.meta.cost_usd ?? 0;
    if (r.error) sum.errors++;
    sum.named += r.result?.named ?? 0;
    sum.dropped += r.result?.dropped.length ?? 0;
    console.log(`speaker episode ${s.episode_id} ${decision.reason} -> ${r.error ? `ERROR ${r.error}` : `${r.result!.named} named`}`);
  }
  return sum;
}

const slug = (name: string) => name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// A speaker's name to a person entity: the registry person with that exact full name, else the person entity made
// for that name before (from any session), else a new one. A new entity gets no alias, so triage never matches it in
// text. A first name alone is not enough to name a person.
export async function speakerEntity(db: Db, name: string, session: string, evidence: string): Promise<{ id: string; confidence: number } | null> {
  const clean = stripTitles(name);
  if (clean.split(' ').length < 2 || !slug(clean)) return null;
  const id = `p:${slug(clean)}`;
  const found = (await db.query(
    `select id, meta->>'origin' as origin from entities where type = 'person' and (lower(name) = lower($1) or id = $2)
     order by (meta->>'origin' = 'speaker') nulls first, id limit 1`, [clean, id])).rows[0];
  if (found) return { id: await canonical(db, found.id), confidence: found.origin === 'speaker' ? CREATED_CONFIDENCE : REGISTRY_CONFIDENCE };
  await db.query(
    `insert into entities (id, type, name, meta) values ($1, 'person', $2, $3) on conflict (id) do nothing`,
    [id, clean, { origin: 'speaker', session, evidence }]);
  return { id, confidence: CREATED_CONFIDENCE };
}

// Code only: links named voices to people, then gives each conversation turn by a linked voice its person, with
// the confidence of the link and the transcript words that named the voice. A voice renamed later moves its turns.
export async function assignSpeakers(db: Db): Promise<{ linked: number; assigned: number }> {
  const unlinked = (await db.query(
    `select session_id, label, name, evidence from stream_speakers where entity_id is null and retracted_at is null and name like '% %'`)).rows;
  let linked = 0;
  for (const u of unlinked) {
    const e = await speakerEntity(db, u.name, u.session_id, u.evidence);
    if (!e) continue;
    await db.query(`update stream_speakers set entity_id = $3, confidence = $4, method = 'transcript' where session_id = $1 and label = $2`,
      [u.session_id, u.label, e.id, e.confidence]);
    linked++;
  }
  const r = await db.query(
    `update spans sp set person_id = ss.entity_id, person_evidence = ss.evidence, person_call_id = ss.call_id, person_confidence = ss.confidence
     from episodes e, stream_speakers ss
     where sp.episode_id = e.id and e.kind = 'stream' and ss.session_id::text = e.stream_session_id and ss.label = sp.voice_label
       and ss.entity_id is not null and ss.retracted_at is null and sp.noise = 'conversation'
       and (sp.person_id is distinct from ss.entity_id or sp.person_confidence is distinct from ss.confidence)`);
  return { linked, assigned: r.rowCount ?? 0 };
}
