import type { Db } from '../db/pool.ts';
import { parseArguments } from './arguments.ts';
import { readSet } from './evals.ts';
import { CRITERIA, parseReview, type Criterion } from './review.ts';

// Working memory: lessons (corrections to an agent's output, scoped to where they apply) and the context an agent's
// message gets from the graph around its input. A lesson never changes a prompt; a person promotes it by hand.

export const SCOPE_KINDS = ['global', 'source', 'entity', 'episode'] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];
export type Scope = { kind: ScopeKind; id: string | null };

export function parseScope(s: string): Scope {
  if (s === 'global') return { kind: 'global', id: null };
  const i = s.indexOf(':');
  const kind = s.slice(0, i) as ScopeKind;
  const id = s.slice(i + 1);
  if (i < 0 || !id || kind === 'global' || !SCOPE_KINDS.includes(kind)) throw new Error('scope must be global, source:ID, entity:ID or episode:ID');
  return { kind, id };
}

export const scopeLabel = (kind: ScopeKind, id: string | null) => (id === null ? kind : `${kind}:${id}`);

export type Lesson = {
  id: string;
  agent_id: string;
  scope_kind: ScopeKind;
  scope_id: string | null;
  body: string;
  example: Record<string, unknown> | null;
  origin: 'review' | 'human';
  status: 'active' | 'retired' | 'promoted';
  reason: string | null;
  created_at: Date;
};

export async function addLesson(
  db: Db,
  l: { agent: string; scope: Scope; body: string; example?: object | null; origin?: 'review' | 'human'; originCallId?: string | null },
): Promise<string> {
  const { rows: [r] } = await db.query(
    `insert into memories (agent_id, scope_kind, scope_id, body, example, origin, origin_call_id) values ($1, $2, $3, $4, $5, $6, $7) returning id::text`,
    [l.agent, l.scope.kind, l.scope.id, l.body, l.example ?? null, l.origin ?? 'human', l.originCallId ?? null]);
  return r.id;
}

export async function listLessons(db: Db, f: { agent?: string; status?: Lesson['status'] } = {}): Promise<Lesson[]> {
  return (await db.query(
    `select id::text, agent_id, scope_kind, scope_id, body, example, origin, status, reason, created_at from memories
     where ($1::text is null or agent_id = $1) and ($2::text is null or status = $2) order by id desc`,
    [f.agent ?? null, f.status ?? null])).rows;
}

// Only an active lesson changes, once. False when the id is unknown or the lesson was already retired or promoted.
export async function setLessonStatus(db: Db, id: string, status: 'retired' | 'promoted', reason: string): Promise<boolean> {
  if (!reason.trim()) throw new Error('a status change needs a reason');
  if (!/^\d+$/.test(id)) return false;
  const r = await db.query(`update memories set status = $2, reason = $3, updated_at = now() where id = $1 and status = 'active'`, [id, status, reason]);
  return r.rowCount === 1;
}

// A fail on grounded or faithful is about one article's text; the rest are habits about a subject.
const EPISODE_CRITERIA: readonly Criterion[] = ['grounded', 'faithful'];

// Turns each failing verdict of a production review into one lesson for the agent it reviewed. Reviews of eval work, and
// of episodes in the eval set, never become lessons, so the eval never grades an agent on notes about its own answers.
// Idempotent: one lesson per (review call, claim key).
export async function mineLessons(db: Db, { dir }: { dir?: URL } = {}): Promise<{ created: number; skipped: number }> {
  const evalKeys = await readSet<{ key: string }>('arguments', dir).then((r) => new Set(r.set.examples.map((e) => e.key)), (err) => {
    if (err.code !== 'ENOENT') throw err;
    return new Set<string>();
  });
  const { rows } = await db.query(
    `select r.id::text as review_id, r.output as review, a.id::text as call_id, a.step, a.output as draft, e.id::text as episode_id, e.source_id
     from llm_calls r join llm_calls a on a.id::text = r.subject_id
     join episodes e on e.id::text = split_part(a.subject_id, ':', 1)
     where r.step = 'review' and r.subject_kind = 'call' and r.error is null and a.subject_kind in ('episode', 'window')
     order by r.id`);
  let created = 0;
  let skipped = 0;
  for (const row of rows) {
    const claims = new Map(parseArguments(row.draft).claims.map((c) => [c.key, c]));
    for (const v of parseReview(row.review)) {
      const failed = CRITERIA.filter((c) => v[c] === false);
      const claim = claims.get(v.key);
      if (!failed.length || !claim) continue;
      if (evalKeys.has(`e${row.episode_id}`)) {
        skipped++;
        continue;
      }
      // ponytail: scope by rule (episode for text fails, else the claim's main entity); re-scope by hand with retire + add.
      const scope: Scope = failed.some((c) => !EPISODE_CRITERIA.includes(c)) ? { kind: 'entity', id: claim.about[0] } : { kind: 'episode', id: row.episode_id };
      const example = { call_id: row.call_id, key: v.key, statement: claim.statement, failed, note: v.note, episode_id: row.episode_id, source_id: row.source_id };
      const r = await db.query(
        `insert into memories (agent_id, scope_kind, scope_id, body, example, origin, origin_call_id) values ($1, $2, $3, $4, $5, 'review', $6)
         on conflict (origin_call_id, (example->>'key')) where origin = 'review' do nothing`,
        [row.step, scope.kind, scope.id, `On "${claim.statement}": ${v.note || `fails ${failed.join(', ')}`}`, example, row.review_id]);
      created += r.rowCount ?? 0;
    }
  }
  return { created, skipped };
}
