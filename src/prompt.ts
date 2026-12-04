import { readdir, readFile } from 'node:fs/promises';

export const KINDS = ['announcement', 'metric', 'roadmap', 'opinion', 'fact'] as const;
export const POLARITIES = ['bullish', 'bearish', 'neutral', 'none'] as const;
export const ROLES = ['subject', 'mentioned'] as const;
export const ATTRIBUTIONS = ['primary', 'reported'] as const;

export type Candidate = { id: string; name: string; type: 'asset' | 'person' | 'org' };
export type ExtractInput = { source_id: string; source_kind: 'rss' | 'stream' | 'coingecko'; title: string; body: string; candidates: Candidate[] };
export type Extracted = {
  quote: string;
  statement: string;
  entities: { id: string; role: (typeof ROLES)[number] }[];
  speaker: string | null;
  kind: (typeof KINDS)[number];
  polarity: (typeof POLARITIES)[number];
  specific: boolean;
  novel: boolean;
  major: boolean;
  // From v6: whether the speaker (or the announcing subject) says it in their own voice or someone relays it.
  attribution?: (typeof ATTRIBUTIONS)[number];
};

const DIR = new URL('../prompts/extract/', import.meta.url);
// The single-item prompt. v3 is the batch prompt (src/batch.ts) and is never the default.
export const EXTRACT_VERSION = 'v5';
// A version listed here produces output its successor accepts as-is: items it already extracted are not redone.
export const SUCCEEDS: Record<string, string[]> = { v5: ['v4'], v6: ['v5', 'v4'] };

export async function loadPrompt(version?: string): Promise<{ version: string; body: string }> {
  const versions = (await readdir(DIR))
    .map((f) => /^v(\d+)\.md$/.exec(f)?.[1])
    .filter((n) => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b)
    .map((n) => `v${n}`);
  const chosen = version ?? EXTRACT_VERSION;
  if (!chosen || !versions.includes(chosen)) throw new Error(`no prompt ${chosen ?? ''} in prompts/extract (have ${versions.join(', ')})`);
  return { version: chosen, body: await readFile(new URL(`${chosen}.md`, DIR), 'utf8') };
}

// Up to v4, entity ids are enums of this item's candidates, so the model cannot name an entity triage did not
// find. From v5 the schema is the same for every item, so the CLI's prompt cache is reused across calls instead of
// rewritten each call (about 60% of a v4 call's cost); `keepCandidates` enforces the candidate list in code.
export const FIXED_SCHEMA_FROM = 5;

export const ATTRIBUTION_FROM = 6;

export function schemaFor(version: string, candidateIds: string[]) {
  const n = Number(version.replace(/\D/g, ''));
  return buildSchema(n >= FIXED_SCHEMA_FROM ? undefined : candidateIds, n >= ATTRIBUTION_FROM);
}

export function keepCandidates(signals: Extracted[], candidateIds: string[]): Extracted[] {
  const ok = new Set(candidateIds);
  return signals
    .map((s) => ({ ...s, entities: s.entities.filter((e) => ok.has(e.id)), speaker: s.speaker !== null && ok.has(s.speaker) ? s.speaker : null }))
    .filter((s) => s.entities.length > 0);
}

export function buildSchema(candidateIds?: string[], attribution = false) {
  const id = candidateIds ? { type: 'string', enum: candidateIds } : { type: 'string' };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['signals'],
    properties: {
      signals: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['quote', 'statement', 'entities', 'speaker', 'kind', 'polarity', 'specific', 'novel', 'major', ...(attribution ? ['attribution'] : [])],
          properties: {
            quote: { type: 'string', minLength: 1 },
            statement: { type: 'string', maxLength: 199 },
            entities: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'role'],
                properties: { id, role: { type: 'string', enum: ROLES } },
              },
            },
            speaker: { anyOf: [id, { type: 'null' }] },
            kind: { type: 'string', enum: KINDS },
            polarity: { type: 'string', enum: POLARITIES },
            specific: { type: 'boolean' },
            novel: { type: 'boolean' },
            major: { type: 'boolean' },
            ...(attribution ? { attribution: { type: 'string', enum: ATTRIBUTIONS } } : {}),
          },
        },
      },
    },
  };
}

export function userMessage(item: ExtractInput, known: string[]): string {
  return [
    `Source: ${item.source_id}`,
    ...(item.source_kind === 'stream'
      ? ['Source: live TV speech-to-text transcript. Capitalisation and names may be misspelt; quote the transcript exactly as written.',
         'Each body line is one speaker turn, "[mm:ss Sn] text": Sn is an anonymous voice, not a name. "[mm:ss Sn = Name, role] text" is a voice the transcript itself has named. Quote from within one turn, without the bracket.']
      : []),
    `Title: ${item.title}`,
    `Body: ${item.body}`,
    '',
    'Candidate entities:',
    ...item.candidates.map((c) => `- ${c.id} | ${c.name} | ${c.type}`),
    '',
    'Already known (last 7 days):',
    ...(known.length ? known.map((s) => `- ${s}`) : ['- none']),
  ].join('\n');
}
