import type { Db } from '../db/pool.ts';
import { parseArguments, type EpisodeInput } from './arguments.ts';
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
     where ($1::text is null or agent_id = $1) and ($2::text is null or status = $2) order by memories.id desc`,
    [f.agent ?? null, f.status ?? null])).rows;
}

// Only an active lesson changes, once. False when the id is unknown or the lesson was already retired or promoted.
export async function setLessonStatus(db: Db, id: string, status: 'retired' | 'promoted', reason: string): Promise<boolean> {
  if (!reason.trim()) throw new Error('a status change needs a reason');
  if (!/^\d+$/.test(id)) return false;
  const r = await db.query(`update memories set status = $2, reason = $3, updated_at = now() where id = $1 and status = 'active'`, [id, status, reason]);
  return r.rowCount === 1;
}

// Video windows (prompt video-*) and X post batches (prompt x-*) keep their own lessons so article outlet rules do not
// leak into talks or X posts.
export const VIDEO_LESSON_AGENT = 'arguments-video';
export const X_LESSON_AGENT = 'arguments-x';
export const lessonAgent = (step: string, promptVersion: string) =>
  step === 'arguments' && promptVersion.startsWith('video-')
    ? VIDEO_LESSON_AGENT
    : step === 'arguments' && promptVersion.startsWith('x-')
      ? X_LESSON_AGENT
      : step;

// A fail on grounded or faithful is about one article's text; the rest are habits about a subject.
const EPISODE_CRITERIA: readonly Criterion[] = ['grounded', 'faithful'];

// Turns each failing verdict of a production review into one lesson for the agent it reviewed. Reviews of eval work, and
// of episodes or windows in the eval sets, never become lessons, so the eval never grades an agent on notes about its own answers.
// Idempotent: one lesson per (reviewed call, claim key).
const EVAL_SETS = ['arguments', 'arguments-video', 'arguments-x'] as const;

export async function mineLessons(db: Db, { dir }: { dir?: URL } = {}): Promise<{ created: number; skipped: number }> {
  const evalKeys = new Set((await Promise.all(EVAL_SETS.map((stage) =>
    readSet<{ key: string }>(stage, dir).then((r) => r.set.examples.map((e) => e.key), (err) => {
      if (err.code !== 'ENOENT') throw err;
      return [];
    }),
  ))).flat());
  // The newest successful review of each reviewed call: a new review prompt version does not mine the same claim twice.
  const { rows } = await db.query(
    `select distinct on (a.id) r.id::text as review_id, r.output as review, a.id::text as call_id, a.step, a.subject_kind, a.subject_id, a.prompt_version, a.output as draft, e.id::text as episode_id, e.source_id
     from llm_calls r join llm_calls a on a.id::text = r.subject_id
     join episodes e on e.id::text = split_part(a.subject_id, ':', 1)
     where r.step = 'review' and r.subject_kind = 'call' and r.error is null and a.subject_kind in ('episode', 'window')
     order by a.id, r.id desc`);
  let created = 0;
  let skipped = 0;
  for (const row of rows) {
    const evalKey = row.subject_kind === 'window' ? `w${row.subject_id}` : `e${row.episode_id}`;
    const claims = new Map(parseArguments(row.draft).claims.map((c) => [c.key, c]));
    for (const v of parseReview(row.review)) {
      const failed = CRITERIA.filter((c) => v[c] === false);
      const claim = claims.get(v.key);
      if (!failed.length || !claim) continue;
      if (evalKeys.has(evalKey)) {
        skipped++;
        continue;
      }
      // ponytail: scope by rule (episode for text fails, else the claim's main entity); re-scope by hand with retire + add.
      const scope: Scope = failed.some((c) => !EPISODE_CRITERIA.includes(c)) ? { kind: 'entity', id: claim.about[0] } : { kind: 'episode', id: row.episode_id };
      const example = { call_id: row.call_id, key: v.key, statement: claim.statement, failed, note: v.note, episode_id: row.episode_id, source_id: row.source_id };
      const r = await db.query(
        `insert into memories (agent_id, scope_kind, scope_id, body, example, origin, origin_call_id) values ($1, $2, $3, $4, $5, 'review', $6)
         on conflict ((example->>'call_id'), (example->>'key')) where origin = 'review' do nothing`,
        [lessonAgent(row.step, row.prompt_version), scope.kind, scope.id, `On "${claim.statement}": ${v.note || `fails ${failed.join(', ')}`}`, example, row.review_id]);
      created += r.rowCount ?? 0;
    }
  }
  return { created, skipped };
}

// On after the gate: review-eval arguments v4, judge v2, set 1f17b32f07aa: pass 0.647 -> 0.706 with context (15 lessons),
// target 0.912 -> 0.941, entities 0.853 -> 0.882, no criterion lower. Re-run the eval with --context after pruning lessons.
export const MEMORY_CONTEXT = true;
export const MAX_SPEAKERS = 8;
export const MAX_ALIASES = 5;
export const CLAIMS_PER_ENTITY = 3;
export const MAX_CLAIMS = 12;
export const MAX_LESSONS = 12;
export const CLAIM_DAYS = 30;

export type Context = {
  speakers: { id: string; name: string; claims: number }[];
  aliases: { id: string; aliases: string[] }[];
  claims: { id: string; statement: string; target: string | null; said: Date; about: string }[];
  lessons: { id: string; scope: string; body: string }[];
};

// A claim is evidenced by a span of this episode: context never shows an input its own claims.
const IN_EPISODE = `exists (select 1 from edges ev join spans s on s.id::text = ev.dst_id
  where ev.src_kind = 'claim' and ev.src_id = c.id::text and ev.rel = 'evidenced_by' and ev.dst_kind = 'span' and ev.retracted_at is null and s.episode_id::text = $EP)`;
const inEpisode = (param: string) => IN_EPISODE.replace('$EP', param);

// The graph around one input, as it stood before the input was published (no look-ahead), and the active lessons
// whose scope matches it: its episode, its candidates, its source, or global, in that order of preference.
export async function assembleContext(db: Db, input: EpisodeInput, agent = 'arguments'): Promise<Context> {
  const { episode, candidates } = input;
  const ids = candidates.map((c) => c.id as string);
  const speakers = (await db.query(
    `select v.src_id as id, en.name, count(distinct c.id)::int as claims
     from edges v join claims c on v.dst_kind = 'claim' and c.id::text = v.dst_id join entities en on en.id = v.src_id
     where v.rel = 'voices' and v.retracted_at is null and c.status = 'live' and c.first_said_at < $3
       and exists (select 1 from edges ev join spans s on s.id::text = ev.dst_id join episodes e on e.id = s.episode_id
                   where ev.src_kind = 'claim' and ev.src_id = c.id::text and ev.rel = 'evidenced_by' and ev.dst_kind = 'span' and ev.retracted_at is null and e.source_id = $1)
       and not ${inEpisode('$2')}
     group by 1, 2 order by 3 desc, 1 limit $4`, [episode.source_id, episode.id, episode.published_at, MAX_SPEAKERS])).rows;
  const aliases = (await db.query(
    `select a.entity_id as id, (array_agg(a.alias order by a.alias))[1:$2] as aliases
     from entity_aliases a join entities e on e.id = a.entity_id
     where a.entity_id = any($1) and lower(a.alias) <> lower(e.name) group by 1 order by 1`, [ids, MAX_ALIASES])).rows;
  const ranked = (await db.query(
    `select * from (
       select c.id::text, c.statement, c.target, c.first_said_at as said, ab.dst_id as about,
              row_number() over (partition by ab.dst_id order by c.first_said_at desc, c.id desc) as rn
       from edges ab join claims c on c.id::text = ab.src_id
       where ab.rel = 'about' and ab.src_kind = 'claim' and ab.retracted_at is null and ab.dst_id = any($1) and c.status = 'live'
         and c.first_said_at >= $3::timestamptz - make_interval(days => $4) and c.first_said_at < $3
         and not ${inEpisode('$2')}) x
     where rn <= $5 order by said desc, id::bigint desc`, [ids, episode.id, episode.published_at, CLAIM_DAYS, CLAIMS_PER_ENTITY])).rows;
  const seen = new Set<string>();
  const claims = ranked.filter((c) => !seen.has(c.id) && seen.add(c.id)).slice(0, MAX_CLAIMS).map(({ rn: _, ...c }) => c);
  const lessons = (await db.query(
    `select id::text, scope_kind, scope_id, body from memories
     where status = 'active' and agent_id = $1
       and (scope_kind = 'global' or (scope_kind = 'source' and scope_id = $2) or (scope_kind = 'entity' and scope_id = any($3)) or (scope_kind = 'episode' and scope_id = $4))
       -- No look-ahead: a mined lesson shows only for its own episode or for input published after the episode it came from.
       and (origin <> 'review' or example->>'episode_id' = $4 or exists (
             select 1 from episodes e where e.id::text = memories.example->>'episode_id' and coalesce(e.published_at, e.created_at) < $6))
     order by array_position(array['episode', 'entity', 'source', 'global'], scope_kind), memories.id desc limit $5`,
    [agent, episode.source_id, ids, episode.id, MAX_LESSONS, episode.published_at])).rows.map((l) => ({ id: l.id, scope: scopeLabel(l.scope_kind, l.scope_id), body: l.body }));
  return { speakers, aliases, claims, lessons };
}

const day = (d: Date) => d.toISOString().slice(0, 10);

// The block appended to an agent's message. Its header tells the model what it is, so no prompt version changes.
export function contextBlock(ctx: Context): string {
  const section = (title: string, lines: string[]) => (lines.length ? [title, ...lines] : []);
  const lines = [
    ...section('Known speakers of this source:', ctx.speakers.map((s) => `- ${s.id} | ${s.name} (${s.claims} claim${s.claims === 1 ? '' : 's'})`)),
    ...section('Other names for the candidates:', ctx.aliases.map((a) => `- ${a.id}: ${a.aliases.join(', ')}`)),
    ...section('Earlier claims about the candidates:', ctx.claims.map((c) => `- [${day(c.said)}] ${c.about} · ${c.target ?? 'no target'} · ${c.statement}`)),
    ...section('Lessons from review (mistakes made before on similar input):', ctx.lessons.map((l) => `- (${l.scope}) ${l.body}`)),
  ];
  if (!lines.length) return '';
  return [
    'Context from earlier work. It is not evidence: never cite it, quote it, or file a claim from it. Use it to name speakers, entities and targets the way earlier claims did, and to avoid the listed mistakes.',
    ...lines,
  ].join('\n');
}

export const contextTrace = (ctx: Context) => ({ lessons: ctx.lessons.map((l) => l.id), claims: ctx.claims.map((c) => c.id), speakers: ctx.speakers.map((s) => s.id) });
