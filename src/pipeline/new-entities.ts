import type pg from 'pg';
import type { Db } from '../db/pool.ts';
import type { EntityId } from '../claim.ts';
import { canonical } from '../registry.ts';
import type { ArgumentsDraft, NewEntityDraft } from './arguments.ts';

type NewType = NewEntityDraft['type'];
const PREFIX: Record<NewType, string> = { person: 'p', org: 'o', topic: 't' };
// A topic is a short name of a field ("physical AI"), never a sentence.
const TOPIC_WORDS = 4;

export function entityId(type: NewType, name: string): EntityId {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${PREFIX[type]}:${slug}` as EntityId;
}

// Code owns identity: the agent proposes a name, an existing entity of the same type with that name or alias is reused,
// and only otherwise is one created. A new entity gets its name as a case-sensitive alias so triage finds it in later text
// without matching the ordinary word (Block, Circle) the way the registry's curated names avoid it.
export async function createAgentEntities(tx: pg.PoolClient, drafts: NewEntityDraft[], callId: string): Promise<Map<string, EntityId>> {
  const out = new Map<string, EntityId>();
  const created = new Set<string>();
  for (const d of drafts) {
    const name = d.name.trim();
    const id = entityId(d.type, name);
    if (!usable(d.type, name, id)) continue;
    const found = await findEntity(tx, d.type, name, id);
    let target: string;
    if (found) target = await canonical(tx, found);
    else {
      await tx.query(`insert into entities (id, type, name, meta) values ($1, $2, $3, $4) on conflict (id) do nothing`,
        [id, d.type, name, { origin: 'agent', call_id: callId, ...(d.type === 'topic' ? { status: 'live' } : {}) }]);
      created.add(id);
      target = id;
    }
    if (created.has(target)) {
      await tx.query(`insert into entity_aliases (entity_id, alias, mode) values ($1, $2, 'exact_cs') on conflict do nothing`, [target, name]);
    }
    out.set(`new:${d.key}`, target as EntityId);
  }
  return out;
}

const usable = (type: NewType, name: string, id: string) =>
  !!name && id.length > 2 && (type !== 'topic' || name.split(/\s+/).length <= TOPIC_WORDS);

const findEntity = async (db: pg.PoolClient | Db, type: NewType, name: string, id: string): Promise<string | null> =>
  (await db.query(
    `select e.id from entities e where e.type = $2 and coalesce(e.meta->>'status', 'live') <> 'retracted' and (e.id = $3 or lower(e.name) = lower($1)
       or exists (select 1 from entity_aliases a where a.entity_id = e.id and lower(a.alias) = lower($1)))
     order by (e.id = $3) desc, e.id limit 1`, [name, type, id])).rows[0]?.id ?? null;

// Read-only: the entities a stored draft's proposals stand for today, so a review can re-read the draft as it was filed.
export async function resolveNewEntities(db: Db, drafts: NewEntityDraft[]): Promise<Map<string, EntityId>> {
  const out = new Map<string, EntityId>();
  for (const d of drafts) {
    const name = d.name.trim();
    const id = entityId(d.type, name);
    if (!usable(d.type, name, id)) continue;
    const found = await findEntity(db, d.type, name, id);
    if (found) out.set(`new:${d.key}`, found as EntityId);
  }
  return out;
}

// The prompt names a proposal as new:<key>, but a model sometimes writes the bare key ("t:dats" for a proposed topic it
// keyed t:dats). A bare id that is a proposal's key and not a candidate is read as that proposal, so the claim keeps its entity.
export function qualifyNewKeys(draft: ArgumentsDraft, candidates: Set<string>): ArgumentsDraft {
  const keys = new Set((draft.new_entities ?? []).map((n) => n.key).filter((k) => !candidates.has(k)));
  if (!keys.size) return draft;
  const re = <T extends string | null | undefined>(id: T): T => (id && keys.has(id) ? (`new:${id}` as T) : id);
  return {
    ...draft,
    claims: draft.claims.map((c) => ({
      ...c,
      about: [...new Set(c.about.map(re))],
      stance: c.stance && { ...c.stance, entity_id: re(c.stance.entity_id) },
      evidence: c.evidence.map((e) => ({ ...e, speaker: { ...e.speaker, entity_id: re(e.speaker.entity_id) } })),
    })),
  };
}

export function rewriteNew(draft: ArgumentsDraft, made: Map<string, EntityId>): ArgumentsDraft {
  const re = <T extends string | null | undefined>(id: T): T => (id ? (made.get(id) as T) ?? id : id);
  return {
    ...draft,
    claims: draft.claims.map((c) => ({
      ...c,
      about: [...new Set(c.about.map(re))],
      stance: c.stance && { ...c.stance, entity_id: re(c.stance.entity_id) },
      evidence: c.evidence.map((e) => ({ ...e, speaker: { ...e.speaker, entity_id: re(e.speaker.entity_id) } })),
    })),
  };
}
