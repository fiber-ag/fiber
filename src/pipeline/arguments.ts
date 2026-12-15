import { ATTRIBUTIONS, CERTAINTIES, DIRECTIONS, STANCES, TARGETS, UNITS } from '../claim.ts';
import type { Certainty, ClaimStance, EntityId, EntityType, Prediction, Target } from '../claim.ts';
import type { SpanText } from './episodes.ts';
import { contextBlock, type Context } from './memory.ts';

export const ARGUMENTS_PROMPT = 'v6';
// Stream windows use their own instructions: a transcript of speaker turns, not an article.
export const STREAM_PROMPT = 'stream-v4';
// Recorded videos (diarized turns from the stream box): every distinct claim is filed, opinions included, and the
// model may propose the people, organisations and topics the registry lacks. v3: a plan or a dated forecast is a
// prediction, each name on a list is filed, and a window sees the claims and the last turn of the windows before it.
// v4: a forecast has a date (given, or estimated from a rough horizon and marked so) or is an open price call; a plan with
// no time is a stated plan, not a forecast; a quote covers every number its statement carries; tighter links.
export const VIDEO_PROMPT = 'video-v4';
// X post episodes (one author's posts): like video-v1 (opinions are filed), with the author as speaker.
export const X_PROMPT = 'x-v1';
export const CLAIM_KINDS = ['prediction', 'fact', 'opinion'] as const;

// tradable: a coin or a US-listed stock, the only kind of candidate a stance may name.
export type Candidate = { id: EntityId; name: string; type: EntityType; tradable?: boolean };

export type EpisodeInput = {
  episode: { id: string; source_id: string; kind: 'article' | 'stream'; title: string; url: string; published_at: Date;
    // The person the video's title names as its speaker (set for videos only).
    title_speaker?: { id: string; name: string } | null;
    // A fetched video (a stream episode that is a recorded upload): it may propose new entities, and shows its description.
    video?: boolean;
    description?: string | null;
    // The followed person who wrote these X posts (set for X post episodes only).
    author?: { id: string; name: string } | null };
  // Stream turns carry their voice: the diarizer label, the person identified for it, and how the session named it.
  spans: (SpanText & { id: string; said_at: Date; voice_label?: string | null; person_id?: string | null; speaker?: string | null })[];
  candidates: Candidate[];
  // A video window after the first: the claims the windows before it filed (to link to, never to file again), and the turn
  // that closed the window before, which shows how a sentence cut by the window began (never cited).
  earlier?: {
    claims: { id: string; statement: string }[];
    turn: { ord: number; voice_label: string | null; speaker: string | null; person_id: string | null; text: string } | null;
  };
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
  // Absent only in outputs of prompts older than the kind field.
  kind?: 'prediction' | 'fact' | 'opinion';
  about: EntityId[];
  evidence: EvidenceDraft[];
};

export type LinkDraft = { from: string; rel: 'supports' | 'attacks'; to: string };
// A person or org the source names that the registry lacks; claims name it as `new:<key>`, and code creates or reuses the entity.
// A video may also propose a topic: the field or market a talk is about, which no alias match finds.
export type NewEntityDraft = { key: string; name: string; type: 'person' | 'org' | 'topic' };
export const DESCRIPTION_CHARS = 800;
// How a claim names one an earlier window of the same video filed: "e" and the claim's id.
export const earlierKey = (claimId: string) => `e${claimId}`;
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

// The CLI sends the schema ahead of the system prompt, so it must not change between episodes: a per-episode enum of
// tradable ids made each new candidate set rewrite the whole cached prefix. It varies only by episode kind and agent
// version. mergeArguments drops a stance on a candidate that is not tradable, and store verifies unverified orgs first.
export function argumentsSchema(input?: EpisodeInput): object {
  const video = input?.episode.video === true;
  // Live windows never propose: a name only heard on air is too easily misspelt to become an entity.
  const articles = input?.episode.kind !== 'stream' || video;
  // Only the video prompt works a date out of a rough horizon, so only its predictions say whether they did.
  const estimated = video ? { time_estimated: { type: 'boolean' } } : {};
  const estimatedKey = video ? ['time_estimated'] : [];
  const stance = nullable({
    type: 'object',
    additionalProperties: false,
    required: ['value', 'entity_id'],
    properties: { value: { type: 'string', enum: STANCES }, entity_id: { type: 'string' } },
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
          properties: { key: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1 }, type: { type: 'string', enum: video ? ['person', 'org', 'topic'] : ['person', 'org'] } },
        },
      } } : {}),
      claims: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'statement', 'stance', 'certainty', 'condition', 'target', 'prediction', 'kind', 'about', 'evidence'],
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
                  required: ['type', 'asset', 'threshold', 'target_time', ...estimatedKey],
                  properties: { type: { const: 'price' }, asset: { type: 'string' }, threshold, target_time: nullable(date), ...estimated },
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['type', 'resolves_if', 'threshold', 'target_time', ...estimatedKey],
                  properties: { type: { const: 'event' }, resolves_if: { type: 'string', minLength: 1 }, threshold: nullable(threshold), target_time: nullable(date), ...estimated },
                },
              ],
            }),
            kind: { type: 'string', enum: CLAIM_KINDS },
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

// How a stream turn names its voice: "(S1 = Name, role; p:id) ", or nothing when the diarizer gave no label.
export const turnVoice = (s: Pick<EpisodeInput['spans'][number], 'voice_label' | 'speaker' | 'person_id'>): string => {
  if (!s.voice_label) return '';
  const who = [s.speaker ? `${s.voice_label} = ${s.speaker}` : s.voice_label, s.person_id].filter(Boolean).join('; ');
  return `(${who}) `;
};

export function argumentsMessage(input: EpisodeInput): string {
  const { episode, spans, candidates } = input;
  const block = input.context ? contextBlock(input.context) : '';
  const description = episode.video ? (episode.description ?? '').replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_CHARS) : '';
  const before = input.earlier?.turn;
  const filed = input.earlier?.claims ?? [];
  return [
    `Source: ${episode.source_id}`,
    `Published: ${episode.published_at.toISOString()}`,
    `Title: ${episode.title}`,
    ...(description ? [`Description: ${description}`] : []),
    ...(episode.title_speaker ? [`Likely speaker (from title): ${episode.title_speaker.name} [${episode.title_speaker.id}]`] : []),
    ...(episode.author ? [`Author (X post): ${episode.author.name} [${episode.author.id}]`] : []),
    ...(before ? ['Turn before this window (context only: it shows how a sentence cut by the window began; never cite it or file a claim from it alone):',
      `[${before.ord}] ${turnVoice(before)}${before.text}`, ''] : []),
    episode.kind === 'stream' ? 'Turns:' : 'Spans:',
    ...spans.map((s) => `[${s.ord}] ${turnVoice(s)}${s.text}`),
    '',
    ...(filed.length ? ['Claims already filed from earlier in this video (context only: link to one by its id, never file it again):',
      ...filed.map((c) => `- ${earlierKey(c.id)} | ${c.statement}`), ''] : []),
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
