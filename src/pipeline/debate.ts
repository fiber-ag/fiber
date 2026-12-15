import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import type { DebateArgument, DebateBody } from '../debate-types.ts';
import type { RunClaude } from '../llm.ts';
import { numbersIn } from './brief.ts';
import { MAX_ATTEMPTS } from './resolve.ts';

export const DEBATE_PROMPT = 'v1';
export const MIN_VOICES = 8;
export const REGROUP_NEW = 4;
const MAX_ARGUMENTS = 5;
const MAX_TITLE = 40;
const MAX_POSITION = 60;
const SIDES = ['bullish', 'bearish'] as const;

type Side = (typeof SIDES)[number];
export type DebateClaim = { id: string; stance: Side; speaker: string | null; statement: string; quote: string };
export type { DebateArgument, DebateBody };
type DebateInput = { topic: { id: string; name: string }; claims: DebateClaim[] };

/** The reasons a grouping is rejected: an id outside the debate or used twice, a side with opinions but no position, or a number its opinions do not state. */
export function checkDebate(body: DebateBody, claims: DebateClaim[]): string[] {
  const byId = new Map(claims.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const out: string[] = [];
  body.arguments.forEach((arg, i) => {
    const where = `argument ${i}`;
    if (!arg.claims.length) out.push(`${where} cites no claims`);
    const cited: DebateClaim[] = [];
    for (const id of arg.claims) {
      const c = byId.get(id);
      if (!c) out.push(`${where} cites ${id}, not in the debate`);
      else if (seen.has(id)) out.push(`${where} cites ${id}, already in another argument`);
      else cited.push(c);
      seen.add(id);
    }
    for (const side of SIDES) {
      const own = cited.filter((c) => c.stance === side);
      if (own.length && !arg[side]) out.push(`${where} has ${side} opinions but no ${side} position`);
      const have = new Set(own.flatMap((c) => numbersIn(`${c.statement} ${c.quote}`)));
      for (const n of new Set(numbersIn(arg[side]))) if (!have.has(n)) out.push(`${where} ${side} states ${n}, not in its opinions`);
    }
    for (const n of new Set(numbersIn(arg.title))) out.push(`${where} title states ${n}`);
  });
  return out;
}

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });

// `parse` only sees the model's output, so the agent is built per topic around the claims its grouping is checked against.
export function debateAgent(prompt: Prompt, claims: DebateClaim[]): Agent<DebateInput, DebateBody, number> {
  return {
    id: 'debate',
    model: 'sonnet',
    prompt,
    schema: () => ({
      type: 'object', additionalProperties: false, required: ['arguments'],
      properties: {
        arguments: {
          type: 'array', minItems: 2, maxItems: MAX_ARGUMENTS,
          items: {
            type: 'object', additionalProperties: false, required: ['title', 'bullish', 'bearish', 'claims'],
            properties: { title: text(MAX_TITLE, 2), bullish: text(MAX_POSITION), bearish: text(MAX_POSITION), claims: { type: 'array', items: { type: 'string' } } },
          },
        },
      },
    }),
    message: ({ topic, claims }) => [
      `Topic: ${topic.name}`,
      'Opinions:',
      ...claims.map((c) => `- ${c.id} | ${c.stance} | ${c.speaker ?? 'unattributed'}\n    ${c.statement}\n    "${c.quote}"`),
    ].join('\n'),
    parse: (output) => {
      const list = (output as { arguments?: unknown } | null)?.arguments;
      if (!Array.isArray(list) || list.length < 2 || list.length > MAX_ARGUMENTS) throw new Error(`arguments must be a list of 2 to ${MAX_ARGUMENTS}`);
      const body: DebateBody = {
        arguments: list.map((x, i) => {
          const o = x as Record<string, unknown> | null;
          const str = (key: string, max: number) => {
            const v = o?.[key];
            if (typeof v !== 'string' || v.trim().length > max) throw new Error(`argument ${i} ${key} must be text of at most ${max} characters`);
            return v.trim().replace(/\.$/, '');
          };
          if (!Array.isArray(o?.claims) || o.claims.some((c) => typeof c !== 'string')) throw new Error(`argument ${i} claims must be a list of ids`);
          const title = str('title', MAX_TITLE);
          if (!title) throw new Error(`argument ${i} has no title`);
          return { title, bullish: str('bullish', MAX_POSITION), bearish: str('bearish', MAX_POSITION), claims: o.claims as string[] };
        }),
      };
      const reasons = checkDebate(body, claims);
      if (reasons.length) throw new Error(reasons.join('; '));
      return body;
    },
    store: async (tx, callId, { topic }, body) => {
      const r = await tx.query(
        `insert into topic_debates (topic, version, body, call_id)
         select $1, coalesce(max(version), 0) + 1, $2, $3 from topic_debates where topic = $1 returning version`,
        [topic.id, JSON.stringify(body), callId]);
      return r.rows[0].version;
    },
  };
}

type Pending = { id: string; name: string; ids: string[] };

// A topic is regrouped when it has no grouping or REGROUP_NEW voices outside the last one; `subject` pins the attempt cap to the newest claim.
async function pendingTopics(db: Db): Promise<Pending[]> {
  const { rows } = await db.query(
    `select v.topic as id, e.name, array_agg(v.id::text order by v.id) as ids,
       (select coalesce(jsonb_agg(c), '[]') from (select b.body from topic_debates b where b.topic = v.topic order by b.version desc limit 1) last,
          jsonb_array_elements(last.body->'arguments') a, jsonb_array_elements_text(a->'claims') c) as grouped,
       exists (select 1 from topic_debates b where b.topic = v.topic) as has_body,
       (select count(*)::int from llm_calls l where l.step = 'debate' and l.subject_kind = 'entity'
          and l.subject_id = v.topic || '@' || max(v.id) and l.prompt_version = $2) as attempts
     from debate_voices v join entities e on e.id = v.topic
     group by v.topic, e.name having count(distinct v.stance) = 2 and count(*) >= $1
     order by count(*) desc`, [MIN_VOICES, DEBATE_PROMPT]);
  return rows
    .filter((r) => r.attempts < MAX_ATTEMPTS && (!r.has_body || r.ids.filter((id: string) => !r.grouped.includes(id)).length >= REGROUP_NEW))
    .map((r) => ({ id: r.id, name: r.name, ids: r.ids }));
}

async function loadDebateClaims(db: Db, ids: string[]): Promise<DebateClaim[]> {
  const { rows } = await db.query(
    `select c.id::text, c.stance, c.statement, coalesce(ev.meta->>'quote', '') as quote, ev.meta->>'speaker_name' as speaker
     from claims c left join lateral (
       select e.meta from edges e join spans s on s.id::text = e.dst_id
       where e.rel = 'evidenced_by' and e.src_kind = 'claim' and e.src_id = c.id::text and e.retracted_at is null
       order by s.said_at, s.id limit 1) ev on true
     where c.id = any($1::bigint[]) order by c.id`, [ids]);
  return rows;
}

export type DebatesSummary = { calls: number; written: number; rejected: number; cost_usd: number };

/** Groups each two-sided topic's voices by the sub-question they argue over; a grouping that fails its check is not stored. */
export async function debatesOnce(db: Db, { run }: { run?: RunClaude } = {}): Promise<DebatesSummary> {
  const sum: DebatesSummary = { calls: 0, written: 0, rejected: 0, cost_usd: 0 };
  const topics = await pendingTopics(db);
  const prompt = topics.length ? await loadPrompt('debate', DEBATE_PROMPT) : null;
  for (const topic of topics) {
    const claims = await loadDebateClaims(db, topic.ids);
    const subject = { kind: 'entity' as const, id: `${topic.id}@${topic.ids.at(-1)}` };
    const r = await runAgent(db, debateAgent(prompt!, claims), subject, { topic, claims }, run);
    sum.calls++;
    sum.cost_usd += r.meta.cost_usd ?? 0;
    if (r.error) sum.rejected++; else sum.written++;
    console.log(`debate ${subject.id} -> ${r.error ? `ERROR ${r.error}` : `v${r.result}`}`);
  }
  return sum;
}
