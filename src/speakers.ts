import type { Db } from './db/pool.ts';

export type Named = { label: string; name: string; role: string | null; evidence: string };
export type Speaker = Named & { entity_id: string | null };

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

const TITLES = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'sir', 'dame', 'lord', 'madam', 'rep', 'sen', 'gov', 'representative', 'president', 'vice', 'senator', 'minister', 'premier', 'chairman',
  'secretary', 'governor', 'chancellor', 'prime', 'defence', 'defense', 'finance', 'foreign', 'congressman', 'congresswoman']);

// "Dr. Lisa Cook" is Lisa Cook, and "Rep. Jason Crow (D)" is Jason Crow. Leading titles go, never the last word, and
// so does a bracketed tag at the end, which a caption uses for a party or a state.
export function stripTitles(name: string): string {
  const parts = name.replace(/\s*\([^)]*\)\s*$/, '').trim().split(/\s+/).filter(Boolean);
  while (parts.length > 1 && TITLES.has(parts[0].replace(/\.$/, '').toLowerCase())) parts.shift();
  return parts.join(' ');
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
