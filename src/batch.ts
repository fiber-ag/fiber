import { buildSchema, type ExtractInput, type Extracted } from './prompt.ts';

export const BATCH_VERSION = 'v3';
export const BATCH_SIZE = 5;

// One schema for the whole batch: entity and speaker enums are the union of the batch's candidates, so routing
// must still drop any id that is not a candidate of the item the signal is filed under.
export function buildBatchSchema(items: Pick<ExtractInput, 'candidates'>[]) {
  const ids = [...new Set(items.flatMap((i) => i.candidates.map((c) => c.id)))].sort();
  const signals = buildSchema(ids).properties.signals;
  return {
    type: 'object',
    additionalProperties: false,
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['index', 'signals'],
          properties: { index: { type: 'integer', enum: items.map((_, n) => n) }, signals },
        },
      },
    },
  };
}

export function batchMessage(items: ExtractInput[], known: string[]): string {
  return [
    ...items.flatMap((item, n) => [
      `Item ${n}`,
      `Source: ${item.source_id}`,
      `Title: ${item.title}`,
      `Body: ${item.body}`,
      'Candidate entities:',
      ...item.candidates.map((c) => `- ${c.id} | ${c.name} | ${c.type}`),
      '',
    ]),
    'Already known (last 7 days):',
    ...(known.length ? known.map((s) => `- ${s}`) : ['- none']),
  ].join('\n');
}

// Files each returned signal under its item, keeping only that item's candidates. A signal left with no entity is
// dropped; a speaker from another item becomes null. Grounding happens later against the item's own text.
export function routeBatch(output: unknown, items: Pick<ExtractInput, 'candidates'>[]): Extracted[][] {
  const routed: Extracted[][] = items.map(() => []);
  const entries = (output as { items?: { index: number; signals: Extracted[] }[] } | null)?.items ?? [];
  for (const entry of entries) {
    const item = items[entry.index];
    if (!item || !Array.isArray(entry.signals)) continue;
    const own = new Set(item.candidates.map((c) => c.id));
    for (const s of entry.signals) {
      const entities = s.entities.filter((e) => own.has(e.id));
      if (entities.length === 0) continue;
      routed[entry.index].push({ ...s, entities, speaker: s.speaker !== null && own.has(s.speaker) ? s.speaker : null });
    }
  }
  return routed;
}
