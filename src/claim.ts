import { isGrounded } from './extract.ts';

export const ATTRIBUTIONS = ['primary', 'reported'] as const;
export const STANCES = ['bullish', 'bearish', 'neutral'] as const;
export const CERTAINTIES = ['certain', 'likely', 'possible'] as const;
export const DIRECTIONS = ['up', 'down'] as const;
export const UNITS = ['pct', 'x', 'usd'] as const;

export type EntityId = string & { readonly __brand: 'EntityId' };

export type Threshold = { direction: (typeof DIRECTIONS)[number]; value: number | null; unit: (typeof UNITS)[number] | null };

// A claim either asserts something now (no prediction) or forecasts something a resolver can check later.
// Price predictions resolve from market data in code; event predictions resolve against `resolves_if`.
export type Prediction =
  | { type: 'price'; asset: EntityId; threshold: Threshold; target_time: string | null }
  | { type: 'event'; resolves_if: string; threshold: Threshold | null; target_time: string | null };

// What a desk agent returns for one claim. Every field is the model's reading of the source.
export type ClaimDraft = {
  speaker: { entity_id: EntityId | null; name: string | null; role: string | null };
  attribution: (typeof ATTRIBUTIONS)[number];
  entity: EntityId;
  target: string | null;
  claim: string;
  quote: string;
  stance: (typeof STANCES)[number];
  certainty: (typeof CERTAINTIES)[number];
  condition: string | null;
  prediction: Prediction | null;
  metadata: Record<string, unknown>;
};

// What gets stored: the draft plus what code knows and the model does not.
export type Claim = ClaimDraft & {
  item_id: string;
  desk: string;
  call_id: string;
  said_at: string;
  quote_at_s: number | null;
};

export type SourceText = { title: string; body: string };
export const ENTITY_TYPES = ['asset', 'person', 'org', 'topic'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];
export type DeskContext = { entities: Map<EntityId, EntityType>; targets: readonly string[] };

// The boundary check between a desk agent's output and the claims table. A draft that fails is dropped with a
// reason, never repaired: a fixed-up claim is a claim the source did not make.
export function checkDraft(d: ClaimDraft, src: SourceText, said_at: string, ctx: DeskContext): string | null {
  if (!isGrounded(d.quote, src.title, src.body)) return 'quote not in source';
  if (!ctx.entities.has(d.entity)) return `unknown entity ${d.entity}`;
  if (d.speaker.entity_id !== null && ctx.entities.get(d.speaker.entity_id) !== 'person' && ctx.entities.get(d.speaker.entity_id) !== 'org')
    return `speaker ${d.speaker.entity_id} is not a person or org`;
  if (d.target !== null && !ctx.targets.includes(d.target)) return `target ${d.target} not on this desk`;
  const p = d.prediction;
  if (p === null) return null;
  if (p.type === 'price' && ctx.entities.get(p.asset) !== 'asset') return `price prediction on non-asset ${p.asset}`;
  if (p.target_time !== null && !(Date.parse(p.target_time) > Date.parse(said_at))) return 'target_time not after said_at';
  return null;
}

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

// Structured output schema shared by every desk. Desks differ in prompt, sources and target vocabulary, not shape.
export function draftSchema(targets: readonly string[]) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['claims'],
    properties: {
      claims: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['speaker', 'attribution', 'entity', 'target', 'claim', 'quote', 'stance', 'certainty', 'condition', 'prediction', 'metadata'],
          properties: {
            speaker: {
              type: 'object',
              additionalProperties: false,
              required: ['entity_id', 'name', 'role'],
              properties: { entity_id: nullable({ type: 'string' }), name: nullable({ type: 'string', minLength: 1 }), role: nullable({ type: 'string' }) },
            },
            attribution: { type: 'string', enum: ATTRIBUTIONS },
            entity: { type: 'string' },
            target: nullable({ type: 'string', enum: targets }),
            claim: { type: 'string', maxLength: 199 },
            quote: { type: 'string', minLength: 1 },
            stance: { type: 'string', enum: STANCES },
            certainty: { type: 'string', enum: CERTAINTIES },
            condition: nullable({ type: 'string' }),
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
            metadata: { type: 'object' },
          },
        },
      },
    },
  };
}
