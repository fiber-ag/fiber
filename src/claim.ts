export const TARGETS = ['price', 'market-cap', 'volume', 'flows', 'supply', 'tvl', 'earnings', 'revenue', 'valuation', 'rates', 'inflation', 'growth', 'employment', 'policy', 'regulation', 'deal', 'launch', 'listing', 'hack', 'security', 'legal', 'adoption'] as const;
export const ATTRIBUTIONS = ['primary', 'reported'] as const;
export const STANCES = ['bullish', 'bearish', 'neutral'] as const;
export const CERTAINTIES = ['certain', 'likely', 'possible'] as const;
export const DIRECTIONS = ['up', 'down'] as const;
export const UNITS = ['pct', 'x', 'usd'] as const;
export const ENTITY_TYPES = ['asset', 'person', 'org', 'topic'] as const;

export type EntityId = string & { readonly __brand: 'EntityId' };
export type EntityType = (typeof ENTITY_TYPES)[number];
export type Target = (typeof TARGETS)[number];
export type Stance = (typeof STANCES)[number];
export type Certainty = (typeof CERTAINTIES)[number];
// A lean is only ever on a tradable instrument (see isTradable in registry.ts), never on a person, regulator or topic.
export type ClaimStance = { value: Stance; entity_id: EntityId };

export type Threshold = { direction: (typeof DIRECTIONS)[number]; value: number | null; unit: (typeof UNITS)[number] | null };

// A claim either asserts something now (no prediction) or forecasts something a resolver can check later.
// Price predictions resolve from market data in code; event predictions resolve against `resolves_if`.
// target_time is null for an open call: a price bar with no date ("Solana will reach $500"), which can only ever come true.
// time_estimated marks a date worked out from a rough horizon ("in the next few years"), not one the speaker gave.
export type Prediction =
  | { type: 'price'; asset: EntityId; threshold: Threshold; target_time: string | null; time_estimated?: boolean }
  | { type: 'event'; resolves_if: string; threshold: Threshold | null; target_time: string | null; time_estimated?: boolean };

// The boundary check between an agent's prediction and the claims table. A prediction that fails is dropped with a
// reason, never repaired: a fixed-up forecast is one the speaker did not make.
export function checkPrediction(p: Prediction | null, saidAt: string, types: Map<EntityId, EntityType>): string | null {
  if (p === null) return null;
  if (p.type === 'price' && types.get(p.asset) !== 'asset') return `price prediction on non-asset ${p.asset}`;
  if (p.target_time !== null && !(Date.parse(p.target_time) > Date.parse(saidAt))) return 'target_time not after said_at';
  return null;
}
