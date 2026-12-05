import type { Db } from '../db/pool.ts';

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
