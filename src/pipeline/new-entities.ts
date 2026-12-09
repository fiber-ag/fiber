import type pg from 'pg';
import type { EntityId } from '../claim.ts';
import { canonical } from '../registry.ts';
import type { ArgumentsDraft, NewEntityDraft } from './arguments.ts';

export function entityId(type: 'person' | 'org', name: string): EntityId {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${type === 'person' ? 'p' : 'o'}:${slug}` as EntityId;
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
    if (!name || id.length <= 2) continue;
    const found = (await tx.query(
      `select e.id from entities e where e.type = $2 and (e.id = $3 or lower(e.name) = lower($1)
         or exists (select 1 from entity_aliases a where a.entity_id = e.id and lower(a.alias) = lower($1)))
       order by (e.id = $3) desc, e.id limit 1`, [name, d.type, id])).rows[0];
    let target: string;
    if (found) target = await canonical(tx, found.id);
    else {
      await tx.query(`insert into entities (id, type, name, meta) values ($1, $2, $3, $4) on conflict (id) do nothing`,
        [id, d.type, name, { origin: 'agent', call_id: callId }]);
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
