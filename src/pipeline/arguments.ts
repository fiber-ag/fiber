import { ATTRIBUTIONS, CERTAINTIES, DIRECTIONS, STANCES, TARGETS, UNITS } from '../claim.ts';
import type { Certainty, ClaimStance, EntityId, EntityType, Prediction, Target } from '../claim.ts';
import type { SpanText } from './episodes.ts';
import { contextBlock, type Context } from './memory.ts';

export const ARGUMENTS_PROMPT = 'v6';
// Stream windows use their own instructions: a transcript of speaker turns, not an article.
export const STREAM_PROMPT = 'stream-v4';
// Recorded talks (YouTube captions): like stream-v4, but opinions are filed and every claim has a kind.
export const VIDEO_PROMPT = 'video-v1';
export const CLAIM_KINDS = ['prediction', 'fact', 'opinion'] as const;

// tradable: a coin or a US-listed stock, the only kind of candidate a stance may name.
export type Candidate = { id: EntityId; name: string; type: EntityType; tradable?: boolean };

export type EpisodeInput = {
  episode: { id: string; source_id: string; kind: 'article' | 'stream'; title: string; url: string; published_at: Date;
    // The person the video's title names as its speaker (set for videos only).
    title_speaker?: { id: string; name: string } | null };
  // Stream turns carry their voice: the diarizer label, the person identified for it, and how the session named it.
  spans: (SpanText & { id: string; said_at: Date; voice_label?: string | null; person_id?: string | null; speaker?: string | null })[];
  candidates: Candidate[];
  // Working memory assembled before the call (see memory.ts); rendered at the end of the message when present.
  context?: Context;
};

export type EvidenceDraft = {
  span: number;
  quote: string;
  attribution: 'primary' | 'reported';
  speaker: { entity_id: EntityId | null; name: string | null; role: string | null };
};

export type ClaimDraft = {
  key: string;
  statement: string;
  stance: ClaimStance | null;
  certainty: Certainty;
  condition: string | null;
  target: Target | null;
  prediction: Prediction | null;
  // Set by the video prompt only.
  kind?: 'prediction' | 'fact' | 'opinion';
  about: EntityId[];
  evidence: EvidenceDraft[];
};

export type LinkDraft = { from: string; rel: 'supports' | 'attacks'; to: string };
// A person or org the article names that the registry lacks; claims name it as `new:<key>`, and code creates or reuses the entity.
export type NewEntityDraft = { key: string; name: string; type: 'person' | 'org' };
export type ArgumentsDraft = { claims: ClaimDraft[]; links: LinkDraft[]; new_entities: NewEntityDraft[] };

const nullable = (s: object) => ({ anyOf: [s, { type: 'null' }] });
const threshold = {
  type: 'object',
  additionalProperties: false,
  required: ['direction', 'value', 'unit'],
  properties: {
    direction: { type: 'string', enum: DIRECTIONS },
    value: nullable({ type: 'number' }),
    unit: nullable({ type: 'string', enum: UNITS }),
  },
};
const date = { type: 'string', format: 'date' };

// With an input, a stance can only name one of its tradable candidates, and is null when it has none.
// allowUnverifiedOrgs also admits orgs not yet known to be tradable; store verifies them before anything is filed.
export function argumentsSchema(input?: EpisodeInput, opts?: { allowUnverifiedOrgs?: boolean; withKind?: boolean }): object {
  const tradableIds = input?.candidates.filter((c) => c.tradable || (opts?.allowUnverifiedOrgs && c.type === 'org')).map((c) => c.id);
  // New entities are for articles only. A new org is verified like any unverified org, so a stance may name one wherever unverified orgs are allowed.
  const articles = input?.episode.kind !== 'stream';
  const newOrg = { type: 'string', pattern: '^new:' };
  const named = !tradableIds ? { type: 'string' } : { type: 'string', enum: tradableIds };
  const stanceEntity = tradableIds && articles && opts?.allowUnverifiedOrgs ? (tradableIds.length === 0 ? newOrg : { anyOf: [named, newOrg] }) : named;
  const stance = tradableIds?.length === 0 && !(articles && opts?.allowUnverifiedOrgs) ? { type: 'null' } : nullable({
    type: 'object',
    additionalProperties: false,
    required: ['value', 'entity_id'],
    properties: { value: { type: 'string', enum: STANCES }, entity_id: stanceEntity },
  });
  return {
    type: 'object',
    additionalProperties: false,
    required: articles ? ['claims', 'links', 'new_entities'] : ['claims', 'links'],
    properties: {
      ...(articles ? { new_entities: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'name', 'type'],
          properties: { key: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1 }, type: { type: 'string', enum: ['person', 'org'] } },
        },
      } } : {}),
      claims: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'statement', 'stance', 'certainty', 'condition', 'target', 'prediction', ...(opts?.withKind ? ['kind'] : []), 'about', 'evidence'],
          properties: {
            key: { type: 'string', minLength: 1 },
            statement: { type: 'string', minLength: 1, maxLength: 199 },
            stance,
            certainty: { type: 'string', enum: CERTAINTIES },
            condition: nullable({ type: 'string' }),
            target: nullable({ type: 'string', enum: TARGETS }),
            prediction: nullable({
              anyOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['type', 'asset', 'threshold', 'target_time'],
                  properties: { type: { const: 'price' }, asset: { type: 'string' }, threshold, target_time: nullable(date) },
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['type', 'resolves_if', 'threshold', 'target_time'],
                  properties: { type: { const: 'event' }, resolves_if: { type: 'string', minLength: 1 }, threshold: nullable(threshold), target_time: nullable(date) },
                },
              ],
            }),
            ...(opts?.withKind ? { kind: { type: 'string', enum: CLAIM_KINDS } } : {}),
            about: { type: 'array', minItems: 1, items: { type: 'string' } },
            evidence: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['span', 'quote', 'attribution', 'speaker'],
                properties: {
                  span: { type: 'integer', minimum: 0 },
                  quote: { type: 'string', minLength: 1 },
                  attribution: { type: 'string', enum: ATTRIBUTIONS },
                  speaker: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['entity_id', 'name', 'role'],
                    properties: { entity_id: nullable({ type: 'string' }), name: nullable({ type: 'string', minLength: 1 }), role: nullable({ type: 'string' }) },
                  },
                },
              },
            },
          },
        },
      },
      links: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['from', 'rel', 'to'],
          properties: { from: { type: 'string' }, rel: { type: 'string', enum: ['supports', 'attacks'] }, to: { type: 'string' } },
        },
      },
    },
  };
}

export function argumentsMessage(input: EpisodeInput): string {
  const { episode, spans, candidates } = input;
  const block = input.context ? contextBlock(input.context) : '';
  const voice = (s: EpisodeInput['spans'][number]) => {
    if (!s.voice_label) return '';
    const who = [s.speaker ? `${s.voice_label} = ${s.speaker}` : s.voice_label, s.person_id].filter(Boolean).join('; ');
    return `(${who}) `;
  };
  return [
    `Source: ${episode.source_id}`,
    `Published: ${episode.published_at.toISOString()}`,
    `Title: ${episode.title}`,
    ...(episode.title_speaker ? [`Likely speaker (from title): ${episode.title_speaker.name} [${episode.title_speaker.id}]`] : []),
    episode.kind === 'stream' ? 'Turns:' : 'Spans:',
    ...spans.map((s) => `[${s.ord}] ${voice(s)}${s.text}`),
    '',
    'Candidate entities:',
    ...candidates.map((c) => `- ${c.id} | ${c.name} | ${c.type}${c.tradable ? ' | tradable' : ''}`),
    ...(block ? ['', block] : []),
  ].join('\n');
}

export function parseArguments(output: unknown): ArgumentsDraft {
  const o = output as { claims?: unknown; links?: unknown; new_entities?: unknown } | null;
  if (!Array.isArray(o?.claims)) throw new Error('no claims array');
  if (!Array.isArray(o?.links)) throw new Error('no links array');
  // Calls before v5 (replayed by evals and review) gave stance as a bare string with no instrument; it carries no lean now.
  const claims = (o.claims as ClaimDraft[]).map((c) => (c.stance !== null && typeof c.stance === 'object' ? c : { ...c, stance: null }));
  return { claims, links: o.links as LinkDraft[], new_entities: Array.isArray(o.new_entities) ? o.new_entities as NewEntityDraft[] : [] };
}
