import { loadPrompt, runAgent, type Agent, type Prompt, type Subject } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import type { RunClaude } from '../llm.ts';
import { parseArguments, turnVoice, type ArgumentsDraft, type EpisodeInput } from './arguments.ts';
import { resolveNewEntities, rewriteNew } from './new-entities.ts';
import { TRADABLE_SQL } from '../registry.ts';
import { mergeArguments, type ReadyClaim } from './merge.ts';
import { mineLessons, scoreLessons } from './memory.ts';
import { loadEpisodeInput, loadWindowInput, MAX_ATTEMPTS } from './run.ts';

export const REVIEW_PROMPT = 'v6';

// v7 is the video judge: it reads diarized turns with their speaker labels (v5+) and scores stance (v6+).
export const VIDEO_REVIEW_PROMPT = 'v7';

export const CRITERIA = ['grounded', 'faithful', 'entities', 'target', 'no_outlet', 'prediction', 'speaker', 'kind', 'certainty', 'stance'] as const;
export type Criterion = (typeof CRITERIA)[number];
// Review v1 judged the prediction inside target, so its verdicts have no prediction field; speaker and kind arrive with v3 (videos), certainty with v4, stance with v6.
export type Verdict = { key: string } & Record<Exclude<Criterion, 'prediction' | 'speaker' | 'kind' | 'certainty' | 'stance'>, boolean> & { prediction?: boolean; speaker?: boolean; kind?: boolean; certainty?: boolean; stance?: boolean; note: string };
const SINCE: Partial<Record<Criterion, string>> = { prediction: 'v2', speaker: 'v3', kind: 'v3', certainty: 'v4', stance: 'v6' };
const versionNo = (v: string) => Number(/^v(\d+)$/.exec(v)?.[1] ?? Infinity);
export const criteriaFor = (version: string): readonly Criterion[] => CRITERIA.filter((c) => versionNo(version) >= versionNo(SINCE[c] ?? 'v1'));
// A criterion the judge did not score does not fail the claim.
export const passes = (v: Partial<Record<Criterion, boolean>>) => CRITERIA.every((c) => v[c] !== false);

// What the review agent sees: the article as the arguments agent saw it, and the claims the merge checks kept.
export type ReviewInput = { input: EpisodeInput; claims: ReadyClaim[] };

// Keep the schema independent of the episode's claim keys so the cached prefix is shared across episodes; `store` verifies exact key equality.
export function reviewSchema(_r: ReviewInput, criteria: readonly Criterion[] = CRITERIA): object {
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
          required: ['key', ...criteria, 'note'],
          properties: {
            key: { type: 'string', pattern: '^c\\d+$' },
            ...Object.fromEntries(criteria.map((c) => [c, { type: 'boolean' }])),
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
    ...(episode.title_speaker ? [`Likely speaker (from title): ${episode.title_speaker.name} [${episode.title_speaker.id}]`] : []),
    ...(episode.author ? [`Author (X post): ${episode.author.name} [${episode.author.id}]`] : []),
    episode.kind === 'stream' ? 'Turns:' : 'Spans:',
    // A stream turn shows its voice, as the arguments agent saw it; without it the judge cannot check a speaker.
    ...spans.map((s) => `[${s.ord}] ${turnVoice(s)}${s.text}`),
    '',
    'Candidate entities:',
    ...candidates.map((c) => `- ${c.id} | ${c.name} | ${c.type}${c.tradable ? ' | tradable' : ''}`),
    '',
    'Claims:',
    ...claims.flatMap((c) => [
      '',
      `key: ${c.key}`,
      `statement: ${c.statement}`,
      `stance: ${c.stance ? `${c.stance.value} on ${c.stance.entity_id}` : 'none'}`,
      `target: ${c.target ?? 'none'}`,
      `prediction: ${c.prediction ? JSON.stringify(c.prediction) : 'none'}`,
      `certainty: ${c.certainty}; condition: ${c.condition ?? 'none'}`,
      ...(c.kind ? [`kind: ${c.kind}`] : []),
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
    schema: (r) => reviewSchema(r, criteriaFor(prompt?.version ?? version)),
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

export type Scores = { episodes: number; drafted: number; filed: number; dropped: number; reviewed: number; errors: number; pass: number } & Partial<Record<Criterion, number>>;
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
    pass: rate(verdicts.filter(passes).length, verdicts.length),
    // Each criterion over the verdicts that scored it; one no verdict scored is left out.
    ...Object.fromEntries(CRITERIA.flatMap((c) => {
      const scored = verdicts.filter((v) => typeof v[c] === 'boolean');
      return scored.length ? [[c, rate(scored.filter((v) => v[c]).length, scored.length)]] : [];
    })),
  };
}

export type ReviewOpts = { version?: string; run?: RunClaude; prompt?: Prompt };
export type Reviewed = { row: ScoreRow; error: string | null; cost_usd: number; called: boolean };

// Reviews what the merge checks keep of one draft. A subject already reviewed at this prompt version is read back from
// its call, and one that failed MAX_ATTEMPTS times is not retried, so re-running a review or an eval costs nothing.
export async function reviewClaims(db: Db, subject: Subject, input: EpisodeInput, draft: ArgumentsDraft, opts: ReviewOpts = {}): Promise<Reviewed> {
  const { claims, dropped } = mergeArguments(draft, input);
  const row: ScoreRow = { drafted: draft.claims.length, filed: claims.length, dropped: dropped.length, verdicts: null, error: false };
  if (claims.length === 0) return { row, error: null, cost_usd: 0, called: false };
  const version = opts.prompt?.version ?? opts.version ?? REVIEW_PROMPT;
  const prior = (await db.query(
    `select output, error from llm_calls where step = 'review' and subject_kind = $1 and subject_id = $2 and prompt_version = $3 order by id`,
    [subject.kind, subject.id, version])).rows;
  const ok = prior.find((p) => p.error === null);
  if (ok) return { row: { ...row, verdicts: parseReview(ok.output) }, error: null, cost_usd: 0, called: false };
  if (prior.length >= MAX_ATTEMPTS) return { row: { ...row, error: true }, error: prior.at(-1).error, cost_usd: 0, called: false };
  const r = await runAgent(db, await reviewAgent(version, opts.prompt), subject, { input, claims }, opts.run);
  return { row: { ...row, verdicts: r.result, error: r.error !== null }, error: r.error, cost_usd: r.meta.cost_usd ?? 0, called: true };
}

// lessons: how many lessons the failing verdicts created (see mineLessons).
export type ReviewSummary = { reviewed: number; calls: number; errors: number; scores: Scores; cost_usd: number; lessons: number };

// Samples the newest production arguments calls that filed claims and have no review at this version yet.
// subjects 'window' reviews the windows of fetched videos instead, at the video review version.
export async function reviewOnce(db: Db, { limit = 10, dir, subjects = 'episode', predictionsOnly = false, nonPredictionsOnly = false, ...opts }: ReviewOpts & { limit?: number | null; dir?: URL; subjects?: 'episode' | 'window'; predictionsOnly?: boolean; nonPredictionsOnly?: boolean } = {}): Promise<ReviewSummary> {
  if (predictionsOnly && nonPredictionsOnly) throw new Error('reviewOnce: predictionsOnly and nonPredictionsOnly are mutually exclusive');
  const version = opts.prompt?.version ?? opts.version ?? (subjects === 'window' ? VIDEO_REVIEW_PROMPT : REVIEW_PROMPT);
  opts = { ...opts, version };
  const video = subjects === 'window';
  const claimJoin = video ? 'join video_claims vc on vc.claim_id = k.id ' : '';
  const { rows } = await db.query(
    `select c.id::text, c.subject_id, c.output from llm_calls c
     where c.step = 'arguments' and c.subject_kind = $4 and c.error is null
       and exists (select 1 from claims k ${claimJoin}where k.call_id = c.id and k.status <> 'retracted'${predictionsOnly ? " and k.kind = 'prediction'" : ''})
       ${nonPredictionsOnly ? `and not exists (select 1 from claims k ${claimJoin}where k.call_id = c.id and k.status <> 'retracted' and k.kind = 'prediction')` : ''}
       and not exists (select 1 from llm_calls r where r.step = 'review' and r.subject_kind = 'call' and r.subject_id = c.id::text and r.prompt_version = $1 and r.error is null)
       and (select count(*) from llm_calls r where r.step = 'review' and r.subject_kind = 'call' and r.subject_id = c.id::text and r.prompt_version = $1) < $2
     order by c.id desc limit $3`, [version, MAX_ATTEMPTS, limit, subjects]);
  const done: Reviewed[] = [];
  for (const call of rows) {
    // ponytail: re-merges the stored draft against today's candidates; differs from what was filed only if aliases changed since. A call that
    // then keeps no claims is skipped without a row and reselected each run; record a skip if that ever crowds the limit.
    const [ep, bucket] = String(call.subject_id).split(':');
    let input: EpisodeInput;
    let r: Reviewed;
    try {
      input = video ? await loadWindowInput(db, ep, Number(bucket)) : await loadEpisodeInput(db, call.subject_id);
      // The stored draft names proposed entities as new:<key>; read it with the entities those proposals became.
      let draft = parseArguments(call.output);
      const made = await resolveNewEntities(db, draft.new_entities);
      if (made.size) {
        draft = rewriteNew(draft, made);
        const have = new Set<string>(input.candidates.map((c) => c.id));
        const added = [...new Set(made.values())].filter((id) => !have.has(id));
        if (added.length) {
          input = { ...input, candidates: [...input.candidates, ...(await db.query(
            `select e.id, e.name, e.type, ${TRADABLE_SQL} as tradable from entities e where e.id = any($1) order by e.id`, [added])).rows] };
        }
      }
      r = await reviewClaims(db, { kind: 'call', id: call.id }, input, draft, opts);
    } catch (err) {
      // One subject that cannot be read does not stop the others. The failure is recorded as a failed review attempt,
      // so it counts toward MAX_ATTEMPTS and a run does not pick it again forever.
      const message = (err as Error).message;
      await db.query(
        `insert into llm_calls (step, prompt_version, model, input, error, subject_kind, subject_id) values ('review', $1, 'none', '', $2, 'call', $3)`, [version, message, call.id]);
      console.log(`review ${call.subject_id} -> ERROR ${message}`);
      done.push({ row: { drafted: 0, filed: 0, dropped: 0, verdicts: null, error: true }, error: message, cost_usd: 0, called: false });
      continue;
    }
    done.push(r);
    const v = r.row.verdicts ?? [];
    const notes = v.filter((x) => x.note).map((x) => `${x.key}: ${x.note}`);
    console.log(`review ${input.episode.source_id} ${input.episode.title.slice(0, 70)} -> ${r.error ? `ERROR ${r.error}` : `${v.length} claims, ${v.filter(passes).length}/${v.length} pass${notes.length ? ` (${notes.join('; ')})` : ''}`}`);
  }
  const summary = {
    reviewed: done.reduce((a, r) => a + (r.row.verdicts?.length ?? 0), 0),
    calls: done.filter((r) => r.called).length,
    errors: done.filter((r) => r.error).length,
    scores: scoreReviews(done.map((r) => r.row)),
    cost_usd: done.reduce((a, r) => a + r.cost_usd, 0),
    lessons: (await mineLessons(db, { dir })).created,
  };
  await scoreLessons(db);
  return summary;
}
