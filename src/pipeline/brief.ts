import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import type { RunClaude } from '../llm.ts';
import type { Brief, BriefItem } from '../brief-types.ts';
import { eachConcurrent } from './concurrent.ts';
import { MAX_ATTEMPTS } from './resolve.ts';

export const BRIEF_PROMPT = 'v4';
const MAX_TITLE = 60;
export const FIRST_BRIEF_CLAIMS = 3;
export const REWRITE_CLAIMS = 6;
const MAX_TIMELINE = 6;
const MAX_VIEWS = 4;
const MAX_QUESTIONS = 3;
const STANCES = ['bullish', 'bearish', 'neutral'] as const;

export type { Brief, BriefItem };
export type BriefClaim = { id: string; statement: string; quote: string; speaker: string | null; stance: string | null; source_id: string; first_said_at: Date };
type BriefInput = { story: { id: string; title: string }; claims: BriefClaim[] };

const NUMBER_WORDS = 'zero two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million billion trillion half quarter double triple dozen';
const NUMBER_RE = new RegExp(`\\.\\d+|\\d[\\d,]*(?:\\.\\d+)?|\\b(?:${NUMBER_WORDS.replaceAll(' ', '|')})\\b`, 'gi');

/** Numeric tokens and number words in `text`, normalised: `$48,000` is `48000`, `.5` is `0.5`, `Twenty` is `twenty`. */
export function numbersIn(text: string): string[] {
  return (text.match(NUMBER_RE) ?? []).map((n) => {
    if (/^[a-z]/i.test(n)) return n.toLowerCase();
    const d = n.replace(/,/g, '').replace(/\.$/, '');
    return d.startsWith('.') ? `0${d}` : d;
  });
}

const isDate = (d: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
};

const SECTIONS = ['timeline', 'views', 'open_questions'] as const;

/** The reasons a brief is rejected: an item cites nothing or a claim outside the story, or states a number its cited claims do not. */
export function checkBrief(brief: Brief, claims: BriefClaim[]): string[] {
  const byId = new Map(claims.map((c) => [c.id, c]));
  const known = (c: BriefClaim) => new Set(numbersIn(`${c.statement} ${c.quote}`));
  const out: string[] = [];
  const all = new Set(claims.flatMap((c) => [...known(c)]));
  for (const n of new Set(numbersIn(brief.question ?? ''))) if (!all.has(n)) out.push(`question states ${n}, not in the story's claims`);
  for (const n of new Set(numbersIn(brief.headline))) if (!all.has(n)) out.push(`headline states ${n}, not in the story's claims`);
  for (const n of new Set(numbersIn(brief.title ?? ''))) if (!all.has(n)) out.push(`title states ${n}, not in the story's claims`);
  for (const section of SECTIONS) {
    brief[section].forEach((item, i) => {
      const where = `${section} ${i}`;
      if (!item.claims.length) return out.push(`${where} cites no claims`);
      const cited: BriefClaim[] = [];
      for (const id of item.claims) {
        const c = byId.get(id);
        if (c) cited.push(c); else out.push(`${where} cites ${id}, not in story`);
      }
      const date = (item as { date?: string }).date;
      if (date !== undefined) {
        if (!isDate(date)) out.push(`${where} date ${date} is not a valid YYYY-MM-DD date`);
        else if (cited.length && date > cited.map((c) => c.first_said_at.toISOString().slice(0, 10)).reduce((a, b) => (a > b ? a : b))) out.push(`${where} date ${date} is after its cited claims`);
      }
      const have = new Set(cited.flatMap((c) => [...known(c)]));
      for (const n of new Set(numbersIn(item.text))) if (!have.has(n)) out.push(`${where} states ${n}, not in its cited claims`);
    });
  }
  return out;
}

const itemSchema = (extra: Record<string, object> = {}) => ({
  type: 'object', additionalProperties: false, required: ['text', 'claims', ...Object.keys(extra)],
  properties: { text: { type: 'string', minLength: 1 }, claims: { type: 'array', items: { type: 'string' } }, ...extra },
});

function asItems(v: unknown, what: string, max: number): Record<string, unknown>[] {
  if (!Array.isArray(v)) throw new Error(`${what} must be a list`);
  if (v.length > max) throw new Error(`${what} has more than ${max} items`);
  return v.map((x, i) => {
    const o = x as { text?: unknown; claims?: unknown } | null;
    if (typeof o?.text !== 'string' || !o.text.trim()) throw new Error(`${what} ${i} has no text`);
    if (!Array.isArray(o.claims) || o.claims.some((c) => typeof c !== 'string')) throw new Error(`${what} ${i} claims must be a list of ids`);
    return o as Record<string, unknown>;
  });
}

// `parse` only sees the model's output, so the agent is built per story around the claims its brief is checked against.
export function briefAgent(prompt: Prompt, claims: BriefClaim[]): Agent<BriefInput, Brief, number> {
  return {
    id: 'story-brief',
    model: 'sonnet',
    prompt,
    schema: () => ({
      type: 'object', additionalProperties: false, required: ['title', 'question', 'headline', 'timeline', 'views', 'open_questions'],
      properties: {
        title: { type: 'string', minLength: 2, maxLength: MAX_TITLE },
        question: { type: 'string', minLength: 2, maxLength: 140 },
        headline: { type: 'string', minLength: 1 },
        timeline: { type: 'array', maxItems: MAX_TIMELINE, items: itemSchema({ date: { type: 'string', format: 'date' } }) },
        views: { type: 'array', maxItems: MAX_VIEWS, items: itemSchema({ stance: { enum: [...STANCES] }, point: { type: 'string', minLength: 1 } }) },
        open_questions: { type: 'array', maxItems: MAX_QUESTIONS, items: itemSchema() },
      },
    }),
    message: ({ story, claims }) => [
      `Story: ${story.title}`,
      'Claims:',
      ...claims.map((c) => `- ${c.id} | ${c.first_said_at.toISOString().slice(0, 10)} | ${c.stance ?? 'neutral'} | ${c.speaker ?? 'unattributed'}\n    ${c.statement}\n    "${c.quote}"`),
    ].join('\n'),
    parse: (output) => {
      const o = output as Record<string, unknown> | null;
      if (typeof o?.headline !== 'string' || !o.headline.trim()) throw new Error('headline is required');
      const title = typeof o.title === 'string' ? o.title.trim().replace(/\.$/, '') : '';
      if (!title || title.length > MAX_TITLE) throw new Error(`title must be 1 to ${MAX_TITLE} characters`);
      const timeline = asItems(o.timeline, 'timeline', MAX_TIMELINE).map((x, i) => {
        if (typeof x.date !== 'string') throw new Error(`timeline ${i} has no date`);
        return x as BriefItem & { date: string };
      });
      const views = asItems(o.views, 'views', MAX_VIEWS).map((x, i) => {
        if (!STANCES.includes(x.stance as never)) throw new Error(`views ${i} has no stance`);
        // A point the text does not contain verbatim is dropped, not rejected: the view still stands without a highlight.
        const point = typeof x.point === 'string' && x.point.trim() && (x.text as string).includes(x.point.trim()) ? x.point.trim() : undefined;
        return { text: x.text, claims: x.claims, stance: x.stance, ...(point && { point }) } as Brief['views'][number];
      });
      const open_questions = asItems(o.open_questions, 'open_questions', MAX_QUESTIONS) as BriefItem[];
      const question = typeof o.question === 'string' ? o.question.trim() : '';
      const brief: Brief = { title, ...(question.endsWith('?') && question.length <= 140 ? { question } : {}), headline: o.headline.trim(), timeline, views, open_questions };
      const reasons = checkBrief(brief, claims);
      if (reasons.length) throw new Error(reasons.join('; '));
      return brief;
    },
    store: async (tx, callId, { story, claims }, brief) => {
      await tx.query(`select 1 from stories where id = $1 for update`, [story.id]);
      const r = await tx.query(
        `insert into story_briefs (story_id, version, body, claim_count, call_id)
         select $1, coalesce(max(version), 0) + 1, $2, $3, $4 from story_briefs where story_id = $1 returning version`,
        [story.id, JSON.stringify(brief), claims.length, callId]);
      // The brief sees every claim and the first-claim title does not, so each brief renames its story.
      await tx.query(`update stories set title = $2 where id = $1`, [story.id, brief.title]);
      return r.rows[0].version;
    },
  };
}

async function pendingStories(db: Db, limit: number | null): Promise<{ id: string; title: string; count: number }[]> {
  const { rows } = await db.query(
    `select s.id::text, s.title, n.count::int from stories s
     cross join lateral (
       select count(*) from edges e join claims c on c.id::text = e.src_id and c.status = 'live'
       where e.rel = 'in_story' and e.dst_kind = 'story' and e.dst_id = s.id::text and e.retracted_at is null) n
     left join lateral (
       select b.claim_count, l.prompt_version from story_briefs b left join llm_calls l on l.id = b.call_id
       where b.story_id = s.id order by b.version desc limit 1) last on true
     where s.status <> 'merged'
       and ((last.claim_count is null and n.count >= $2)
            or (last.claim_count is not null and n.count - last.claim_count >= $3)
            -- An open story's brief from an older prompt is rewritten once, so a new brief field reaches live stories.
            or (s.status = 'open' and last.claim_count is not null and n.count >= $2 and last.prompt_version is distinct from $1))
       and not exists (select 1 from llm_calls l where l.step = 'story-brief' and l.subject_kind = 'story' and l.subject_id = s.id || '@' || n.count
                       and l.prompt_version = $1 and l.error is null)
       and (select count(*) from llm_calls l where l.step = 'story-brief' and l.subject_kind = 'story' and l.subject_id = s.id || '@' || n.count
            and l.prompt_version = $1 and l.error is not null) < $4
     order by s.id limit $5`, [BRIEF_PROMPT, FIRST_BRIEF_CLAIMS, REWRITE_CLAIMS, MAX_ATTEMPTS, limit]);
  return rows.map((r) => ({ id: r.id, title: r.title, count: r.count }));
}

async function loadBriefClaims(db: Db, storyId: string): Promise<BriefClaim[]> {
  const { rows } = await db.query(
    `select c.id::text, c.statement, c.stance, c.first_said_at,
       coalesce(ev.meta->>'quote', '') as quote, ev.meta->>'speaker_name' as speaker, coalesce(ev.source_id, '') as source_id
     from edges m join claims c on c.id::text = m.src_id and c.status = 'live'
     left join lateral (
       select e.meta, ep.source_id from edges e join spans s on s.id::text = e.dst_id join episodes ep on ep.id = s.episode_id
       where e.rel = 'evidenced_by' and e.src_kind = 'claim' and e.src_id = c.id::text and e.retracted_at is null
       order by s.said_at, s.id limit 1) ev on true
     where m.rel = 'in_story' and m.dst_kind = 'story' and m.dst_id = $1 and m.retracted_at is null
     order by c.first_said_at, c.id`, [storyId]);
  return rows;
}

export type BriefsSummary = { calls: number; written: number; rejected: number; cost_usd: number };

/** Writes a brief for each story with 3 or more live claims and no brief, or 6 or more live claims since the last one; a brief that fails its check is not stored. */
export async function briefsOnce(db: Db, { run, limit = null, concurrency = 1 }: { run?: RunClaude; limit?: number | null; concurrency?: number } = {}): Promise<BriefsSummary> {
  const sum: BriefsSummary = { calls: 0, written: 0, rejected: 0, cost_usd: 0 };
  const stories = await pendingStories(db, limit);
  const prompt = stories.length ? await loadPrompt('story-brief', BRIEF_PROMPT) : null;
  await eachConcurrent(stories, concurrency, async (story) => {
    const claims = await loadBriefClaims(db, story.id);
    const r = await runAgent(db, briefAgent(prompt!, claims), { kind: 'story', id: `${story.id}@${story.count}` }, { story, claims }, run);
    sum.calls++;
    sum.cost_usd += r.meta.cost_usd ?? 0;
    if (r.error) sum.rejected++; else sum.written++;
    console.log(`story-brief ${story.id}@${story.count} -> ${r.error ? `ERROR ${r.error}` : `v${r.result}`}`);
  });
  return sum;
}
