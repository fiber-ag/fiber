import type pg from 'pg';
import type { EntityId } from '../claim.ts';
import { canonical, type AliasRow } from '../registry.ts';
import { buildMatcher } from '../triage.ts';
import type { ArgumentsDraft, EpisodeInput, NewEntityDraft } from './arguments.ts';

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

// A speaker the agent names but leaves without an id ("Kyle Samani says ...") is linked to the one person or org of that
// name or alias, so the claim gets its voice. The name must match the alias under its mode (an exact_cs "Smith" is not
// "smith") and occur in the cited quote or the item text: a registry name the article never mentions is no evidence.
// A name shared by two entities, or held by no person or org, stays unlinked. Primary evidence on a turn with a verified
// voice is that voice's: a name matching someone else credits the voice instead, as merge would otherwise drop the evidence.
export async function linkNamedSpeakers(tx: pg.PoolClient, draft: ArgumentsDraft, text: string, spans: EpisodeInput['spans'] = []): Promise<{ draft: ArgumentsDraft; ids: Set<EntityId> }> {
  const names = [...new Set(draft.claims.flatMap((c) => c.evidence.filter((e) => !e.speaker.entity_id && e.speaker.name).map((e) => e.speaker.name!.trim().toLowerCase())))];
  if (!names.length) return { draft, ids: new Set() };
  // An entity's name counts as a word_ci alias unless an alias row already gives that name its mode.
  const { rows } = await tx.query<AliasRow>(
    `select coalesce(c.canonical, f.entity_id) as entity_id, f.alias, f.mode from (
       select a.entity_id, a.alias, a.mode from entity_aliases a
       union all
       select e.id, e.name, 'word_ci' from entities e
       where not exists (select 1 from entity_aliases a where a.entity_id = e.id and lower(a.alias) = lower(e.name))) f
     join entities e on e.id = f.entity_id and e.type in ('person', 'org')
     left join entity_canonical c on c.id = f.entity_id
     where lower(f.alias) = any($1)`, [names]);
  const ids = new Set<EntityId>();
  const link = (name: string, quote: string): EntityId | null => {
    const n = name.trim();
    const hits = new Set(rows.filter((r) => (r.mode === 'exact_cs' ? r.alias === n : r.alias.toLowerCase() === n.toLowerCase())
      && buildMatcher([r])(`${quote}\n${text}`).length).map((r) => r.entity_id as EntityId));
    return hits.size === 1 ? [...hits][0] : null;
  };
  return {
    draft: {
      ...draft,
      claims: draft.claims.map((c) => ({
        ...c,
        evidence: c.evidence.map((e) => {
          const id = e.speaker.entity_id || !e.speaker.name ? null : link(e.speaker.name, e.quote);
          const voice = e.attribution === 'primary' ? spans.find((s) => s.ord === e.span) : undefined;
          if (id && voice?.person_id && voice.person_id !== id) {
            ids.add(voice.person_id as EntityId);
            return { ...e, speaker: { entity_id: voice.person_id as EntityId, name: voice.speaker ?? null, role: null } };
          }
          if (!id) return e;
          ids.add(id);
          return { ...e, speaker: { ...e.speaker, entity_id: id } };
        }),
      })),
    },
    ids,
  };
}
