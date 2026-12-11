import { readFile } from 'node:fs/promises';
import nlp from 'compromise';
import type { Db } from './db/pool.ts';
import { normalize } from './extract.ts';
import { runClaude, type RunClaude } from './llm.ts';
import { turnLines, type Segment } from './poll.ts';
import { loadAliases } from './registry.ts';
import { buildMatcher, type Matcher } from './triage.ts';

export const SPEAKERS_VERSION = 'speakers-v1';
const PROMPT = new URL('../prompts/speakers/v1.md', import.meta.url);
const RECENT_S = 600;

export type Named = { label: string; name: string; role: string | null; evidence: string };
export type Speaker = Named & { entity_id: string | null };

export function buildSchema(labels: string[]) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['speakers'],
    properties: {
      speakers: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['label', 'name', 'role', 'evidence'],
          properties: {
            label: { type: 'string', enum: labels },
            name: { type: 'string', minLength: 1 },
            role: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
            evidence: { type: 'string', minLength: 1 },
          },
        },
      },
    },
  };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWord = (text: string, word: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${escape(word)}(?![\\p{L}\\p{N}])`, 'iu').test(text);

// The evidence must be verbatim transcript text, and must itself carry the name (or its surname).
export function isEvidenced(n: Pick<Named, 'name' | 'evidence'>, transcript: string): boolean {
  const evidence = normalize(n.evidence);
  const name = normalize(n.name);
  if (!evidence || !name || !normalize(transcript).includes(evidence)) return false;
  return hasWord(evidence, name) || hasWord(evidence, name.split(' ').at(-1)!);
}

export function linkEntity(name: string, match: Matcher, persons: Set<string>): string | null {
  const hits = match(name).filter((m) => persons.has(m.entity_id));
  return hits.length === 1 ? hits[0].entity_id : null;
}

export function describe(s: Pick<Named, 'name' | 'role'>): string {
  return s.role ? `${s.name}, ${s.role}` : s.name;
}

const TURN = /^\[((?:\d+:)?\d+:\d+) (S\d+)\]/;

// `[01:02 S2] text` becomes `[01:02 S2 = Guy Johnson, Bloomberg anchor] text` for named labels.
export function relabel(body: string, speakers: Map<string, Pick<Named, 'name' | 'role'>>): string {
  return body
    .split('\n')
    .map((line) => line.replace(TURN, (m, clock, label) => (speakers.has(label) ? `[${clock} ${label} = ${describe(speakers.get(label)!)}]` : m)))
    .join('\n');
}

// Same behaviour as web/lib/format.ts speakerFromQuote; the two are tested on the same cases.
const quoteKey = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
const LINE = /^\[(?:(\d+):)?(\d+):(\d+)(?:\s+(S\d+))?\]\s*(.*)$/;

export function speakerFromQuote(body: string, quote: string): { speaker: string | null; offset: number } | null {
  const lines = body.split('\n').flatMap((raw) => {
    const m = LINE.exec(raw.trim());
    if (!m) return [];
    const offset = Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    return [{ speaker: m[4] ?? null, offset, text: quoteKey(m[5]) }];
  });
  const q = quoteKey(quote);
  // Quotes can straddle two lines, so fall back to matching their opening words.
  for (const needle of [q, q.split(' ').slice(0, 8).join(' ')]) {
    if (!needle) continue;
    const hit = lines.find((l) => l.text.includes(needle));
    if (hit) return { speaker: hit.speaker, offset: hit.offset };
  }
  return null;
}

// The names a session has given its voices. The box pushes a voice before it names it, so a row may have no name yet:
// that voice is not a name already given.
export async function sessionSpeakers(db: Db, sessionId: string): Promise<Speaker[]> {
  return (await db.query(
    `select label, name, role, evidence, entity_id from stream_speakers where session_id = $1 and retracted_at is null and name is not null
     order by length(label), label`,
    [sessionId],
  )).rows;
}

export function userMessage(transcript: string, known: Speaker[], extra: string[] = []): string {
  return [
    'Names already given:',
    ...(known.length ? known.map((s) => `- ${s.label} = ${describe(s)}`) : ['- none']),
    '',
    ...(extra.length ? [...extra, ''] : []),
    'Transcript:',
    transcript,
  ].join('\n');
}

const TITLES = new Set(['mr', 'mrs', 'ms', 'dr', 'sir', 'madam', 'president', 'vice', 'senator', 'minister', 'premier', 'chairman',
  'secretary', 'governor', 'chancellor', 'prime', 'defence', 'defense', 'finance', 'foreign', 'congressman', 'congresswoman']);

// "Dr. Lisa Cook" is Lisa Cook. Only leading titles go, and never the last word.
export function stripTitles(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  while (parts.length > 1 && TITLES.has(parts[0].replace(/\.$/, '').toLowerCase())) parts.shift();
  return parts.join(' ');
}

const words = (name: string) => name.toLowerCase().split(' ').filter(Boolean);
const within = (name: string, other: string) => words(name).every((w) => words(other).includes(w));

// Person names in transcript text: compromise's people, plus runs of two or more capitalised proper nouns it does
// not know as places or organisations (it misses unfamiliar names such as "Sundar Pichai"), plus registry people.
// Titles are dropped so "Mr. Wong" compares as "Wong".
export function personNames(text: string, match: Matcher, persons: Set<string>): string[] {
  const doc = nlp(text);
  const runs = doc.match('#ProperNoun+').not('(#Place|#Organization)').out('array') as string[];
  const found = [...(doc.people().out('array') as string[]), ...runs.filter((r) => r.trim().split(/\s+/).length > 1)]
    .map((n) => n.replace(/[^\p{L}\p{N}' -]/gu, ' ').split(/\s+/).filter((w) => w && !TITLES.has(w.toLowerCase())).join(' '))
    .filter((n) => /^\p{Lu}/u.test(n));
  const registry = match(text).filter((m) => persons.has(m.entity_id)).map((m) => m.alias);
  const names: string[] = [];
  for (const n of [...found, ...registry]) if (!names.some((m) => within(n, m))) names.push(n);
  return names;
}

export type Decision = { call: boolean; reason: string };

// The namer can only help when the new text names someone the session's mapping does not already cover.
export function namerDecision(names: string[], mapped: string[]): Decision {
  if (names.length === 0) return { call: false, reason: 'skip (no names)' };
  const fresh = names.filter((n) => !mapped.some((m) => within(n, m)));
  return fresh.length ? { call: true, reason: `call (new: ${fresh.join(', ')})` } : { call: false, reason: `skip (known: ${names.join(', ')})` };
}

export type NameResult = { called: boolean; named: Speaker[]; dropped: Named[]; error: string | null; decision: string | null };

// Names the voices of one session from its last ten minutes, at most once per new segment batch.
export async function nameSpeakers(db: Db, sessionId: string, run: RunClaude = runClaude): Promise<NameResult> {
  const none: NameResult = { called: false, named: [], dropped: [], error: null, decision: null };
  const session = (await db.query(
    `select named_seq, (select max(seq) from stream_segments where session_id = $1) as last_seq
     from stream_sessions where id = $1`,
    [sessionId],
  )).rows[0];
  if (!session?.last_seq || Number(session.named_seq) >= Number(session.last_seq)) return none;
  const lastSeq = session.last_seq;

  const segments: Segment[] = (await db.query(
    `select id, t0, t1, text, speaker from stream_segments
     where session_id = $1 and seq <= $2
       and t1 >= (select max(t1) from stream_segments where session_id = $1 and seq <= $2) - $3
     order by t0, seq`,
    [sessionId, lastSeq, RECENT_S],
  )).rows;
  const labels = [...new Set(segments.map((g) => g.speaker).filter((l) => l !== null))].sort();
  const advance = () => db.query('update stream_sessions set named_seq = $2 where id = $1', [sessionId, lastSeq]);
  if (labels.length === 0) {
    await advance();
    return { ...none, decision: 'skip (no voices)' };
  }

  const known = await sessionSpeakers(db, sessionId);
  const match = buildMatcher(await loadAliases(db));
  const persons = new Set<string>((await db.query(`select id from entities where type = 'person'`)).rows.map((r) => r.id));
  const fresh: string = (await db.query(
    `select coalesce(string_agg(text, ' ' order by t0, seq), '') as text from stream_segments
     where session_id = $1 and seq > $2 and seq <= $3`,
    [sessionId, session.named_seq, lastSeq],
  )).rows[0].text;
  const decision = namerDecision(personNames(fresh, match, persons), known.map((s) => s.name));
  if (!decision.call) {
    await advance();
    return { ...none, decision: decision.reason };
  }

  const transcript = turnLines({ t0: 0, t1: 0, segments });
  const input = userMessage(transcript, known);
  const { output, meta } = await run({ system: await readFile(PROMPT, 'utf8'), schema: buildSchema(labels), user: input });
  const proposed = (output as { speakers?: Named[] } | null)?.speakers;
  const error = meta.error ?? (output !== null && !Array.isArray(proposed) ? 'structured_output has no speakers array' : null);

  const callId: string = (await db.query(
    `insert into llm_calls (item_id, step, prompt_version, model, input, output, error, duration_ms, usage)
     values (null, 'speakers', $1, $2, $3, $4, $5, $6, $7) returning id`,
    [SPEAKERS_VERSION, meta.model, input, output === null ? null : JSON.stringify(output), error, meta.duration_ms,
     meta.usage && { ...meta.usage, cost_usd: meta.cost_usd }],
  )).rows[0].id;
  if (error) return { ...none, called: true, error, decision: decision.reason };

  const named: Speaker[] = [];
  const dropped: Named[] = [];
  for (const p of proposed!) {
    if (!labels.includes(p.label) || named.some((n) => n.label === p.label) || !isEvidenced(p, transcript)) dropped.push(p);
    else named.push({ ...p, name: p.name.trim(), role: p.role?.trim() || null, entity_id: linkEntity(p.name, match, persons) });
  }

  const client = await db.connect();
  try {
    await client.query('begin');
    for (const s of named) {
      await client.query(
        `insert into stream_speakers (session_id, label, name, role, entity_id, evidence, call_id, method, confidence)
         values ($1, $2, $3, $4, $5, $6, $7, 'transcript', case when $5::text is null then null else 0.9 end)
         on conflict (session_id, label) do update set name = excluded.name, role = excluded.role, entity_id = excluded.entity_id,
           evidence = excluded.evidence, call_id = excluded.call_id, method = excluded.method, confidence = excluded.confidence, updated_at = now()
         where stream_speakers.method is distinct from 'human' and stream_speakers.retracted_at is null`,
        [sessionId, s.label, s.name, s.role, s.entity_id, s.evidence, callId],
      );
    }
    // Signals extracted before their voice was named pick up the speaker now.
    await client.query(
      `update signals s set speaker_entity_id = sp.entity_id
       from items i, stream_speakers sp
       where i.id = s.item_id and i.stream_session_id = $1 and sp.session_id = $1 and sp.label = s.speaker_label
         and sp.entity_id is not null and s.speaker_entity_id is null`,
      [sessionId],
    );
    await client.query('update stream_sessions set named_seq = $2 where id = $1', [sessionId, lastSeq]);
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
  return { called: true, named, dropped, error: null, decision: decision.reason };
}

// One-off: stream signals extracted before speaker_label existed get it from their item's turn lines.
export async function backfillSpeakerLabels(db: Db): Promise<{ scanned: number; labelled: number }> {
  const rows: { id: string; body: string; quote: string }[] = (await db.query(
    `select s.id, i.body, s.quote from signals s join items i on i.id = s.item_id
     where i.stream_session_id is not null and s.speaker_label is null`,
  )).rows;
  let labelled = 0;
  for (const r of rows) {
    const label = speakerFromQuote(r.body, r.quote)?.speaker;
    if (!label) continue;
    await db.query('update signals set speaker_label = $2 where id = $1', [r.id, label]);
    labelled++;
  }
  await db.query(
    `update signals s set speaker_entity_id = sp.entity_id
     from items i, stream_speakers sp
     where i.id = s.item_id and sp.session_id = i.stream_session_id and sp.label = s.speaker_label
       and sp.entity_id is not null and s.speaker_entity_id is null`,
  );
  return { scanned: rows.length, labelled };
}
