import type pg from 'pg';
import type { Db } from './db/pool.ts';
import { loadPrompt, runAgent, type Agent } from './agent.ts';
import { checkDraft, draftSchema, type ClaimDraft, type EntityId, type EntityType } from './claim.ts';
import { runClaude, type RunClaude } from './llm.ts';
import { relabel, sessionSpeakers, speakerFromQuote, type Speaker } from './speakers.ts';

// A desk is a beat, not code. Adding one is a row here: what it covers, which entities route an item to it, and the
// targets its claims may name. Every desk shares the claim shape, the prompt and the checks.
export type Desk = {
  id: string;
  beat: string;
  owns: { types: EntityType[]; ids: string[] };
  targets: readonly string[];
};

export const DESKS: readonly Desk[] = [
  {
    id: 'crypto',
    beat: 'crypto assets and protocols: coins, tokens, chains, exchanges, the Solana ecosystem, and companies holding crypto in their treasury',
    owns: { types: ['asset'], ids: [] },
    targets: ['price', 'market-cap', 'volume', 'tvl', 'supply', 'flows', 'listing', 'launch', 'upgrade', 'hack', 'regulation', 'adoption', 'treasury'],
  },
];

export const DESK_PROMPT = 'v1';

type Candidate = { id: EntityId; name: string; type: EntityType };
export type DeskItem = {
  id: string;
  source_id: string;
  source_kind: string;
  url: string;
  title: string;
  body: string;
  published_at: Date;
  stream_session_id: string | null;
  candidates: Candidate[];
};
export type DeskInput = { item: DeskItem; speakers: Speaker[] };
export type Filed = { filed: number; dropped: string[] };

// Stream quotes come from a `[mm:ss Sn]` turn timed from the window start; the item URL carries the window's `t=`.
// Code, not the model, decides when the quote was said and by which voice.
function placeQuote(item: DeskItem, quote: string): { said_at: Date; at_s: number | null; label: string | null } {
  const hit = item.source_kind === 'stream' ? speakerFromQuote(item.body, quote) : null;
  if (!hit) return { said_at: item.published_at, at_s: null, label: null };
  const t = Number(new URL(item.url).searchParams.get('t') ?? 0);
  return { said_at: new Date(item.published_at.getTime() + hit.offset * 1000), at_s: t + hit.offset, label: hit.speaker };
}

function withStreamSpeaker(d: ClaimDraft, item: DeskItem, label: string | null, speakers: Speaker[]): ClaimDraft {
  if (item.source_kind !== 'stream') return d;
  const s = label === null ? undefined : speakers.find((v) => v.label === label);
  return { ...d, speaker: s ? { entity_id: s.entity_id as EntityId | null, name: s.name, role: s.role } : { entity_id: null, name: null, role: null } };
}

export function deskMessage({ item, speakers }: DeskInput): string {
  const body = relabel(item.body, new Map(speakers.map((s) => [s.label, s])));
  return [
    `Source: ${item.source_id}`,
    `Published: ${item.published_at.toISOString()}`,
    ...(item.source_kind === 'stream'
      ? ['This is a live TV speech-to-text transcript. Names may be misspelt; quote it exactly as written.',
         'Each body line is one speaker turn, "[mm:ss Sn] text" or "[mm:ss Sn = Name, role] text". Quote from within one turn, without the bracket.']
      : []),
    `Title: ${item.title}`,
    `Body: ${body}`,
    '',
    'Candidate entities:',
    ...item.candidates.map((c) => `- ${c.id} | ${c.name} | ${c.type}`),
  ].join('\n');
}

const insertClaim = (tx: pg.PoolClient, desk: string, callId: string, item: DeskItem, d: ClaimDraft, said_at: Date, at_s: number | null) =>
  tx.query(
    `insert into claims (item_id, call_id, desk, speaker_entity_id, speaker_name, speaker_role, attribution, entity_id, target, claim,
                         quote, quote_at_s, said_at, stance, certainty, condition, prediction, target_time, metadata)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [item.id, callId, desk, d.speaker.entity_id, d.speaker.name, d.speaker.role, d.attribution, d.entity, d.target, d.claim,
     d.quote, at_s, said_at, d.stance, d.certainty, d.condition, d.prediction, d.prediction?.target_time ?? null, d.metadata],
  );

export async function deskAgent(desk: Desk, version = DESK_PROMPT): Promise<Agent<DeskInput, ClaimDraft[], Filed>> {
  return {
    id: `desk:${desk.id}`,
    prompt: await loadPrompt('desk', version, { beat: desk.beat }),
    schema: () => draftSchema(desk.targets),
    message: deskMessage,
    parse: (output) => {
      const claims = (output as { claims?: unknown } | null)?.claims;
      if (!Array.isArray(claims)) throw new Error('no claims array');
      return claims as ClaimDraft[];
    },
    async store(tx, callId, { item, speakers }, drafts) {
      const ctx = { entities: new Map(item.candidates.map((c) => [c.id, c.type])), targets: desk.targets };
      const out: Filed = { filed: 0, dropped: [] };
      for (const raw of drafts) {
        const { said_at, at_s, label } = placeQuote(item, raw.quote);
        const d = withStreamSpeaker(raw, item, label, speakers);
        const why = checkDraft(d, item, said_at.toISOString(), ctx);
        if (why) out.dropped.push(why);
        else {
          await insertClaim(tx, desk.id, callId, item, d, said_at, at_s);
          out.filed++;
        }
      }
      return out;
    },
  };
}

// The router: an item is pending for a desk when the desk owns one of its entities and has no answered call on it
// at this prompt version. A failing item is retried, up to 3 calls.
export async function pendingFor(db: Db, desk: Desk, version: string, limit: number | null): Promise<DeskItem[]> {
  return (await db.query(
    `select i.id, i.source_id, src.kind as source_kind, i.url, i.title, i.body, coalesce(i.published_at, i.ingested_at) as published_at,
            i.stream_session_id, json_agg(json_build_object('id', e.id, 'name', e.name, 'type', e.type) order by e.id) as candidates
     from items i
     join sources src on src.id = i.source_id
     join item_mentions m on m.item_id = i.id
     join entities e on e.id = m.entity_id
     where i.triage = 'in' and i.story_of is null and src.kind <> 'treasury'
       and exists (select 1 from item_mentions m2 join entities e2 on e2.id = m2.entity_id
                   where m2.item_id = i.id and (e2.type = any($1) or e2.id = any($2)))
       and not exists (select 1 from llm_calls c where c.item_id = i.id and c.step = $3 and c.prompt_version = $4 and c.error is null)
       and (select count(*) from llm_calls c where c.item_id = i.id and c.step = $3 and c.prompt_version = $4) < 3
     group by i.id, src.kind
     order by i.ingested_at, i.id
     limit $5`,
    [desk.owns.types, desk.owns.ids, `desk:${desk.id}`, version, limit],
  )).rows;
}

// Named voices of the item's stream session become candidates, so the model may name them as speaker.
async function speakersOf(db: Db, item: DeskItem): Promise<Speaker[]> {
  if (!item.stream_session_id) return [];
  const speakers = await sessionSpeakers(db, item.stream_session_id);
  const have = new Set(item.candidates.map((c) => c.id));
  const extra = [...new Set(speakers.map((s) => s.entity_id).filter((id): id is string => id !== null && !have.has(id as EntityId)))];
  if (extra.length) item.candidates.push(...(await db.query('select id, name, type from entities where id = any($1) order by id', [extra])).rows);
  return speakers;
}

export type DeskSummary = Record<string, { calls: number; errors: number; filed: number; dropped: number; cost_usd: number }>;

export async function desksOnce(
  db: Db, { only = null, limit = null, run = runClaude, version = DESK_PROMPT }:
    { only?: string | null; limit?: number | null; run?: RunClaude; version?: string } = {},
): Promise<DeskSummary> {
  const sum: DeskSummary = {};
  for (const desk of DESKS.filter((d) => only === null || d.id === only)) {
    const agent = await deskAgent(desk, version);
    const s = (sum[desk.id] = { calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 });
    for (const item of await pendingFor(db, desk, version, limit)) {
      const r = await runAgent(db, agent, item.id, { item, speakers: await speakersOf(db, item) }, run);
      s.calls++;
      s.cost_usd += r.meta.cost_usd ?? 0;
      if (r.error) s.errors++;
      s.filed += r.result?.filed ?? 0;
      s.dropped += r.result?.dropped.length ?? 0;
      const outcome = r.error ? `ERROR ${r.error}` : `${r.result!.filed} filed${r.result!.dropped.length ? `, dropped: ${r.result!.dropped.join('; ')}` : ''}`;
      console.log(`desk:${desk.id} ${item.source_id} ${item.title.slice(0, 70)} -> ${outcome}`);
    }
  }
  return sum;
}
