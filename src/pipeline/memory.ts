import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import { transaction, type Db } from '../db/pool.ts';
import { embed, EMBED_MODEL } from '../embed.ts';
import type { RunClaude } from '../llm.ts';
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
  origin: 'review' | 'human' | 'consolidated';
  status: 'active' | 'retired' | 'promoted';
  reason: string | null;
  shown: number;
  repeated: number;
  created_at: Date;
};

// Shown to enough reviewed calls, and the mistake came back in at least half: a person should retire or rewrite it.
export const isIneffective = (l: Pick<Lesson, 'shown' | 'repeated'>) => l.shown >= 3 && l.repeated * 2 >= l.shown;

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
    `select id::text, agent_id, scope_kind, scope_id, body, example, origin, status, reason, shown, repeated, created_at from memories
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
// Off until review-eval --context --semantic beats --context alone on the same set and judge.
export const SEMANTIC_LESSONS = false;
// ponytail: cosine cut-off picked by hand for MiniLM; tune it with the eval that flips SEMANTIC_LESSONS.
export const SIMILAR_MIN = 0.5;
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

// Active lessons of agent `a` that an input of episode `ep`, published at `pub`, may see. A lesson mined from a review,
// or consolidated from mined ones, shows only for its own episode or for input published after the episode it came from.
const visibleLessons = (a: string, ep: string, pub: string) => `memories.status = 'active' and memories.agent_id = ${a}
  and (memories.origin = 'human' or memories.example->>'episode_id' is null or memories.example->>'episode_id' = ${ep} or exists (
    select 1 from episodes e where e.id::text = memories.example->>'episode_id' and coalesce(e.published_at, e.created_at) < ${pub}))`;

// A lesson proven not to work sinks below the rest of its scope; otherwise the newest still lead. Ranking by repeat
// rate instead would let a few lessons shown hundreds of times hold the cap forever, so new lessons never get shown.
const INEFFECTIVE_LAST = '(memories.shown >= 3 and memories.repeated * 2 >= memories.shown)';

// The graph around one input, as it stood before the input was published (no look-ahead), and the active lessons
// whose scope matches it: its episode, its candidates, its source, or global, in that order of preference, ineffective
// ones last. With `semantic`, lessons of other scopes whose text is close to the input fill the room left.
export async function assembleContext(
  db: Db, input: EpisodeInput, agent = 'arguments', { semantic = SEMANTIC_LESSONS, embedFn = embed }: { semantic?: boolean; embedFn?: Embed } = {},
): Promise<Context> {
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
     where ${visibleLessons('$1', '$4', '$6')}
       and (scope_kind = 'global' or (scope_kind = 'source' and scope_id = $2) or (scope_kind = 'entity' and scope_id = any($3)) or (scope_kind = 'episode' and scope_id = $4))
     -- ponytail: shown/repeated count every review to date, so an eval sees today's demotions; per-input counts if that ever matters.
     order by array_position(array['episode', 'entity', 'source', 'global'], scope_kind), ${INEFFECTIVE_LAST}, memories.id desc limit $5`,
    [agent, episode.source_id, ids, episode.id, MAX_LESSONS, episode.published_at])).rows.map((l) => ({ id: l.id, scope: scopeLabel(l.scope_kind, l.scope_id), body: l.body }));
  if (semantic && lessons.length < MAX_LESSONS) lessons.push(...await similarLessons(db, input, agent, lessons.map((l) => l.id), MAX_LESSONS - lessons.length, embedFn));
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

type Embed = (texts: string[]) => Promise<Float32Array[]>;
const toBytes = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const toVec = (b: Buffer) => new Float32Array(new Uint8Array(b).buffer);
const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, x, i) => sum + x * b[i], 0);

// Visible lessons of the agent outside `exclude` whose text is closest to the input, best first. Episode lessons are
// about one article's text, so they never carry over to another; ineffective lessons are left out. Embeds any lesson
// that has no vector from the current model yet, so the table fills itself.
async function similarLessons(db: Db, { episode, spans }: EpisodeInput, agent: string, exclude: string[], n: number, embedFn: Embed): Promise<Context['lessons']> {
  const rows: { id: string; scope_kind: ScopeKind; scope_id: string | null; body: string; vec: Buffer | null }[] = (await db.query(
    `select memories.id::text, scope_kind, scope_id, body, v.vec from memories
     left join lesson_embeddings v on v.memory_id = memories.id and v.model = $5
     where ${visibleLessons('$1', '$2', '$3')} and not (memories.id::text = any($4)) and scope_kind <> 'episode' and not ${INEFFECTIVE_LAST}`,
    [agent, episode.id, episode.published_at, exclude, EMBED_MODEL])).rows;
  if (!rows.length) return [];
  const missing = rows.filter((r) => !r.vec);
  if (missing.length) {
    // One batch of thousands pads every text to the longest and stalls for minutes; 64 at a time takes ~3 ms a lesson.
    for (let i = 0; i < missing.length; i += 64) {
      const batch = missing.slice(i, i + 64);
      (await embedFn(batch.map((r) => r.body))).forEach((v, j) => (batch[j].vec = toBytes(v)));
    }
    await db.query(
      `insert into lesson_embeddings (memory_id, model, vec) select * from unnest($1::bigint[], $2::text[], $3::bytea[])
       on conflict (memory_id) do update set model = excluded.model, vec = excluded.vec`,
      [missing.map((r) => r.id), missing.map(() => EMBED_MODEL), missing.map((r) => r.vec)]);
  }
  const [q] = await embedFn([[episode.title, ...spans.map((s) => s.text)].join('\n').slice(0, 2000)]);
  return rows.map((r) => ({ r, score: dot(q, toVec(r.vec!)) }))
    .filter((x) => x.score >= SIMILAR_MIN)
    .sort((a, b) => b.score - a.score || Number(b.r.id) - Number(a.r.id))
    .slice(0, n)
    .map(({ r, score }) => ({ id: r.id, scope: `similar ${score.toFixed(2)}, ${scopeLabel(r.scope_kind, r.scope_id)}`, body: r.body }));
}

// Recounts, for every lesson, the reviewed calls that had it in context (`shown`) and those whose newest review still
// failed one of the lesson's criteria on a claim in its scope (`repeated`). A lesson with no recorded criteria (a
// person's) counts any failure. Recomputed in full, so it is safe to re-run. Returns how many lessons were shown.
export async function scoreLessons(db: Db): Promise<number> {
  // Read and write under one lock, so two runs cannot leave the older counts last.
  return transaction(db, async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtext('scoreLessons'))`);
    const { rows } = await tx.query(
      `select distinct on (a.id, m.id) a.id::text as call_id, m.id::text as lesson_id, m.scope_kind, m.scope_id, m.example->'failed' as failed, a.output as draft, r.output as review
       from llm_calls a
       cross join lateral jsonb_array_elements_text(a.context->'lessons') as l(id)
       join memories m on m.id::text = l.id
       join llm_calls r on r.step = 'review' and r.subject_kind = 'call' and r.subject_id = a.id::text and r.error is null
       where a.error is null and jsonb_typeof(a.context->'lessons') = 'array'
       order by a.id, m.id, r.id desc`);
    const stats = new Map<string, { shown: number; repeated: number }>();
    for (const row of rows) {
      let repeated: boolean;
      try {
        const criteria: readonly Criterion[] = row.failed ?? CRITERIA;
        const inScope = new Set(parseArguments(row.draft).claims.filter((c) => row.scope_kind !== 'entity' || c.about.includes(row.scope_id)).map((c) => c.key));
        repeated = parseReview(row.review).some((v) => inScope.has(v.key) && criteria.some((c) => v[c] === false));
      } catch (err) {
        console.error(`scoreLessons: call ${row.call_id} skipped: ${(err as Error).message}`);
        continue;
      }
      const s = stats.get(row.lesson_id) ?? { shown: 0, repeated: 0 };
      s.shown++;
      if (repeated) s.repeated++;
      stats.set(row.lesson_id, s);
    }
    const ids = [...stats.keys()];
    await tx.query(`update memories set shown = 0, repeated = 0 where shown <> 0 or repeated <> 0`);
    await tx.query(
      `update memories m set shown = s.shown, repeated = s.repeated from unnest($1::bigint[], $2::int[], $3::int[]) as s(id, shown, repeated) where m.id = s.id`,
      [ids, ids.map((id) => stats.get(id)!.shown), ids.map((id) => stats.get(id)!.repeated)]);
    return ids.length;
  });
}

export const CONSOLIDATE_PROMPT = 'v1';
// The newest lessons merged per run; run again to fold the next batch, with the earlier result among them.
export const MAX_CONSOLIDATE = 20;
export type ConsolidateInput = { agent: string; entity: string; lessons: Pick<Lesson, 'id' | 'body'>[] };

function consolidateAgent(prompt: Prompt): Agent<ConsolidateInput, { body: string }, null> {
  return {
    id: 'lesson-consolidate',
    prompt,
    schema: () => ({ type: 'object', additionalProperties: false, required: ['body'], properties: { body: { type: 'string' } } }),
    message: ({ agent, entity, lessons }) => [`Agent: ${agent}`, `Entity: ${entity}`, 'Lessons:', ...lessons.map((l) => `- ${l.body}`)].join('\n'),
    parse: (output) => {
      const body = (output as { body?: unknown } | null)?.body;
      if (typeof body !== 'string' || !body.trim()) throw new Error('body must be a non-empty string');
      return { body: body.trim() };
    },
    store: async () => null,
  };
}

export type Consolidation = { sources: string[]; draft: string; callId: string; applied: string | null };

// The model drafts one lesson in place of an entity's active lessons; nothing changes until a person re-runs with
// `apply`, which files that same draft and retires the sources in one transaction. The draft is keyed by the exact
// source ids and prompt version, so a changed set drafts again and a repeat run reuses the stored draft at no cost.
export async function consolidateLessons(
  db: Db, { agent, entity, apply = false, run }: { agent: string; entity: string; apply?: boolean; run?: RunClaude },
): Promise<Consolidation> {
  // A new:N id is a placeholder local to one draft, so lessons scoped to it are about unrelated subjects.
  if (entity.startsWith('new:')) throw new Error(`${entity} is a draft placeholder, not an entity`);
  const sources = (await listLessons(db, { agent, status: 'active' })).filter((l) => l.scope_kind === 'entity' && l.scope_id === entity).slice(0, MAX_CONSOLIDATE).reverse();
  if (sources.length < 2) throw new Error(`entity:${entity} has ${sources.length} active ${agent} lesson(s); consolidating needs 2 or more`);
  const ids = sources.map((l) => l.id);
  const subject = { kind: 'entity' as const, id: `${agent}:${entity}:${ids.join(',')}` };
  const stored = async () => (await db.query(
    `select id::text, output from llm_calls where step = 'lesson-consolidate' and subject_kind = $1 and subject_id = $2 and prompt_version = $3 and error is null order by id desc limit 1`,
    [subject.kind, subject.id, CONSOLIDATE_PROMPT])).rows[0] as { id: string; output: unknown } | undefined;
  let call = await stored();
  if (!call) {
    if (apply) throw new Error('no draft for these lessons yet: run without --apply first and read it');
    const r = await runAgent(db, consolidateAgent(await loadPrompt('lesson-consolidate', CONSOLIDATE_PROMPT)), subject, { agent, entity, lessons: sources }, run);
    if (r.error) throw new Error(`lesson-consolidate: ${r.error}`);
    call = await stored();
  }
  const draft = consolidateAgent({ version: CONSOLIDATE_PROMPT, body: '' }).parse(call!.output).body;
  if (!apply) return { sources: ids, draft, callId: call!.id, applied: null };
  const examples = sources.map((l) => l.example as { failed?: Criterion[]; episode_id?: string } | null);
  // Any source without recorded criteria (a person's lesson) makes the result count every failure.
  const failed = examples.every((e) => e?.failed) ? [...new Set(examples.flatMap((e) => e!.failed!))] : null;
  const applied = await transaction(db, async (tx) => {
    // The newest source episode: the consolidated lesson must not reach input published before any of its sources.
    const episode = (await tx.query(
      `select id::text from episodes where id::text = any($1) order by coalesce(published_at, created_at) desc, id desc limit 1`,
      [examples.map((e) => e?.episode_id).filter(Boolean)])).rows[0]?.id ?? null;
    const id = (await tx.query(
      `insert into memories (agent_id, scope_kind, scope_id, body, example, origin, origin_call_id) values ($1, 'entity', $2, $3, $4, 'consolidated', $5) returning id::text`,
      [agent, entity, draft, { sources: ids, failed, ...(episode ? { episode_id: episode } : {}) }, call!.id])).rows[0].id as string;
    const r = await tx.query(
      `update memories set status = 'retired', reason = $2, updated_at = now() where id = any($1::bigint[]) and status = 'active'`,
      [ids, `consolidated into ${id}`]);
    if (r.rowCount !== ids.length) throw new Error('a source lesson changed while consolidating; run again');
    return id;
  });
  return { sources: ids, draft, callId: call!.id, applied };
}
