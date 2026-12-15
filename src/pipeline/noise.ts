import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import type { RunClaude } from '../llm.ts';

export const NOISE = ['conversation', 'promo', 'prompting', 'replay', 'other'] as const;
export type Noise = (typeof NOISE)[number];
export const NOISE_PROMPT = 'v1';

const BATCH = 40;
const MAX_ATTEMPTS = 3;

export type NoiseInput = { episodeId: string; spans: { id: string; ord: number; voice_label: string | null; text: string }[] };
export type NoiseDraft = { labels: { ord: number; noise: Noise }[] };

export const turnLine = (s: { ord: number; voice_label?: string | null; text: string }, voice = s.voice_label) =>
  `[${s.ord}] ${voice ? `(${voice}) ` : ''}${s.text}`;

// Each broken part of the answer is dropped with a reason; a span left without a label is tried again next pass.
export function checkNoise(draft: NoiseDraft, input: NoiseInput): { labels: Map<string, Noise>; dropped: string[] } {
  const byOrd = new Map(input.spans.map((s) => [s.ord, s.id]));
  const count = new Map<number, number>();
  const dropped: string[] = [];
  for (const l of draft.labels) {
    if (!byOrd.has(l.ord)) dropped.push(`span ${l.ord} not in batch`);
    else count.set(l.ord, (count.get(l.ord) ?? 0) + 1);
  }
  const labels = new Map<string, Noise>();
  for (const l of draft.labels) {
    const n = count.get(l.ord);
    if (n === 1 && (NOISE as readonly string[]).includes(l.noise)) labels.set(byOrd.get(l.ord)!, l.noise);
    else if (n !== undefined && n > 1 && !dropped.includes(`span ${l.ord} labelled twice`)) dropped.push(`span ${l.ord} labelled twice`);
    else if (n === 1) dropped.push(`span ${l.ord}: label ${l.noise} not allowed`);
  }
  for (const s of input.spans) if (!count.has(s.ord)) dropped.push(`span ${s.ord}: no label`);
  return { labels, dropped };
}

export async function noiseAgent(prompt?: Prompt): Promise<Agent<NoiseInput, NoiseDraft, { labelled: number; dropped: string[] }>> {
  return {
    id: 'noise',
    model: 'haiku',
    thinking: false,
    prompt: prompt ?? await loadPrompt('noise', NOISE_PROMPT),
    schema: () => ({
      type: 'object',
      additionalProperties: false,
      required: ['labels'],
      properties: {
        labels: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false, required: ['ord', 'noise'],
            properties: { ord: { type: 'integer', minimum: 0 }, noise: { type: 'string', enum: NOISE } },
          },
        },
      },
    }),
    message: (input) => input.spans.map((s) => turnLine(s)).join('\n'),
    parse: (output) => {
      const o = output as { labels?: unknown } | null;
      if (!Array.isArray(o?.labels)) throw new Error('no labels array');
      return { labels: o.labels as NoiseDraft['labels'] };
    },
    store: async (tx, callId, input, draft) => {
      const { labels, dropped } = checkNoise(draft, input);
      for (const [id, noise] of labels) await tx.query('update spans set noise = $2, noise_call_id = $3 where id = $1', [id, noise, callId]);
      await tx.query('update llm_calls set dropped = $1 where id = $2', [dropped, callId]);
      return { labelled: labels.size, dropped };
    },
  };
}

// A batch is the next unlabelled spans of one stream episode. Its call is keyed by its first span, so a span that
// starts 3 calls without getting a label gives up and the next batch starts after it.
export async function pendingNoise(db: Db, limit: number | null = null): Promise<NoiseInput[]> {
  const { rows } = await db.query(
    `select episode_id::text, id::text, ord, voice_label, text from (
       select s.*, row_number() over (partition by s.episode_id order by s.ord) as n
       from spans s join episodes e on e.id = s.episode_id
       where e.kind = 'stream' and s.noise is null
         -- A fetched video is read whole (labelVideoTurns): none of its turns waits for a label.
         and not exists (select 1 from videos v where v.session_id::text = e.stream_session_id)
         and (select count(*) from llm_calls c where c.step = 'noise' and c.subject_kind = 'span' and c.subject_id = s.id::text) < $1
     ) x where n <= $2 order by episode_id, ord`, [MAX_ATTEMPTS, BATCH]);
  const out = new Map<string, NoiseInput>();
  for (const r of rows) {
    if (!out.has(r.episode_id)) out.set(r.episode_id, { episodeId: r.episode_id, spans: [] });
    out.get(r.episode_id)!.spans.push({ id: r.id, ord: r.ord, voice_label: r.voice_label, text: r.text });
  }
  return [...out.values()].slice(0, limit ?? undefined);
}

// A recorded video has no adverts, teasers or replays to take out, and a talk that promotes its own product is still
// what its speaker asserts: every turn of a fetched video is conversation, without a model call. This also frees a turn
// the noise agent labelled before videos skipped it. A label set by a person or the clean agent (its call is not a
// noise call, or there is none) is kept.
export async function labelVideoTurns(db: Db): Promise<number> {
  return (await db.query(
    `update spans sp set noise = 'conversation', noise_call_id = null
     from episodes e
     where e.id = sp.episode_id and e.kind = 'stream'
       and exists (select 1 from videos v where v.session_id::text = e.stream_session_id)
       and (sp.noise is null and sp.noise_call_id is null
         or sp.noise is distinct from 'conversation' and exists (select 1 from llm_calls c where c.id = sp.noise_call_id and c.step = 'noise'))`)).rowCount ?? 0;
}

export type NoiseSummary = { calls: number; errors: number; labelled: number; dropped: number; cost_usd: number };

export async function noiseOnce(db: Db, { run, limit = null, prompt }: { run?: RunClaude; limit?: number | null; prompt?: Prompt } = {}): Promise<NoiseSummary> {
  const sum: NoiseSummary = { calls: 0, errors: 0, labelled: 0, dropped: 0, cost_usd: 0 };
  const agent = await noiseAgent(prompt);
  // Rounds repeat while they label something, so a backlog drains in one pass; a round with no progress ends it.
  for (let progress = true; progress && (limit === null || sum.calls < limit);) {
    progress = false;
    for (const input of await pendingNoise(db, limit === null ? null : limit - sum.calls)) {
      const r = await runAgent(db, agent, { kind: 'span', id: input.spans[0].id }, input, run);
      sum.calls++;
      sum.cost_usd += r.meta.cost_usd ?? 0;
      if (r.error) sum.errors++;
      sum.labelled += r.result?.labelled ?? 0;
      sum.dropped += r.result?.dropped.length ?? 0;
      if (r.result?.labelled) progress = true;
      console.log(`noise episode ${input.episodeId} spans ${input.spans[0].ord}-${input.spans.at(-1)!.ord} -> ${r.error ? `ERROR ${r.error}` : `${r.result!.labelled} labelled`}`);
    }
  }
  return sum;
}
