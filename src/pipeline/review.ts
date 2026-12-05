import { loadPrompt, type Agent, type Prompt } from '../agent.ts';
import type { EpisodeInput } from './arguments.ts';
import type { ReadyClaim } from './merge.ts';

export const REVIEW_PROMPT = 'v1';

export const CRITERIA = ['grounded', 'faithful', 'entities', 'target', 'no_outlet'] as const;
export type Criterion = (typeof CRITERIA)[number];
export type Verdict = { key: string } & Record<Criterion, boolean> & { note: string };

// What the review agent sees: the article as the arguments agent saw it, and the claims the merge checks kept.
export type ReviewInput = { input: EpisodeInput; claims: ReadyClaim[] };

export function reviewSchema(r: ReviewInput): object {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['reviews'],
    properties: {
      reviews: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', ...CRITERIA, 'note'],
          properties: {
            key: { type: 'string', enum: r.claims.map((c) => c.key) },
            ...Object.fromEntries(CRITERIA.map((c) => [c, { type: 'boolean' }])),
            note: { type: 'string' },
          },
        },
      },
    },
  };
}

export function reviewMessage({ input, claims }: ReviewInput): string {
  const names = new Map(input.candidates.map((c) => [c.id as string, c.name]));
  const { episode, spans, candidates } = input;
  return [
    `Source: ${episode.source_id}`,
    `Published: ${episode.published_at.toISOString()}`,
    `Title: ${episode.title}`,
    'Spans:',
    ...spans.map((s) => `[${s.ord}] ${s.text}`),
    '',
    'Candidate entities:',
    ...candidates.map((c) => `- ${c.id} | ${c.name} | ${c.type}`),
    '',
    'Claims:',
    ...claims.flatMap((c) => [
      '',
      `key: ${c.key}`,
      `statement: ${c.statement}`,
      `stance: ${c.stance}`,
      `target: ${c.target ?? 'none'}`,
      `prediction: ${c.prediction ? JSON.stringify(c.prediction) : 'none'}`,
      `about: ${c.about.map((id) => `${id} (${names.get(id) ?? '?'})`).join(', ')}`,
      'evidence:',
      ...c.evidence.map((e) => `[${e.span}] "${e.quote}" — ${e.speaker.name ?? e.speaker.entity_id ?? 'the outlet'}, ${e.attribution}`),
    ]),
  ].join('\n');
}

export function parseReview(output: unknown): Verdict[] {
  const o = output as { reviews?: unknown } | null;
  if (!Array.isArray(o?.reviews)) throw new Error('no reviews array');
  return o.reviews as Verdict[];
}

export async function reviewAgent(version: string = REVIEW_PROMPT, prompt?: Prompt): Promise<Agent<ReviewInput, Verdict[], Verdict[]>> {
  return {
    id: 'review',
    prompt: prompt ?? await loadPrompt('review', version),
    schema: reviewSchema,
    message: reviewMessage,
    parse: parseReview,
    // Writes nothing: the verdicts live in the call's output. A partial answer is an error, so it is retried, not scored.
    store: async (_tx, _callId, r, verdicts) => {
      const want = r.claims.map((c) => c.key).sort();
      const got = verdicts.map((v) => v.key).sort();
      if (want.join('\n') !== got.join('\n')) throw new Error(`reviews do not match claims: want ${want.join(',') || 'none'}, got ${got.join(',') || 'none'}`);
      return verdicts;
    },
  };
}

export type Scores = { episodes: number; drafted: number; filed: number; dropped: number; reviewed: number; errors: number; pass: number } & Record<Criterion, number>;
export type ScoreRow = { drafted: number; filed: number; dropped: number; verdicts: Verdict[] | null; error: boolean };

const rate = (k: number, n: number) => (n ? Math.round((k / n) * 1000) / 1000 : 0);

// One row per episode. Rates are over reviewed claims; an episode that errored counts in errors and nowhere else.
export function scoreReviews(rows: ScoreRow[]): Scores {
  const verdicts = rows.flatMap((r) => r.verdicts ?? []);
  const sum = (k: 'drafted' | 'filed' | 'dropped') => rows.reduce((a, r) => a + r[k], 0);
  return {
    episodes: rows.length,
    drafted: sum('drafted'),
    filed: sum('filed'),
    dropped: sum('dropped'),
    reviewed: verdicts.length,
    errors: rows.filter((r) => r.error).length,
    pass: rate(verdicts.filter((v) => CRITERIA.every((c) => v[c])).length, verdicts.length),
    ...(Object.fromEntries(CRITERIA.map((c) => [c, rate(verdicts.filter((v) => v[c]).length, verdicts.length)])) as Record<Criterion, number>),
  };
}
