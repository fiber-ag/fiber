import { transaction, type Db } from '../db/pool.ts';
import { revise, type Actor } from '../identity.ts';

export type TopicSummary = {
  id: string;
  name: string;
  at: string;
  authors: number;
  phrases: string[];
  targets: string[];
  status: string;
};

type EntityRow = {
  id: string;
  type: string;
  meta: Record<string, unknown> | null;
};

type ListRow = {
  id: string;
  name: string;
  meta: Record<string, unknown> | null;
  aliases: string[];
};

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** Retracts a discovered topic: deletes its aliases, retracts its live `about` edges, blocks its id and phrases, and writes one revision. */
export async function retractTopic(db: Db, id: string, a: Actor): Promise<{ revisionId: string }> {
  return transaction(db, async (tx) => {
    const row = (
      await tx.query<EntityRow>('select id, type, meta from entities where id = $1 for update', [id])
    ).rows[0];
    const meta = row?.meta && typeof row.meta === 'object' ? row.meta : null;
    if (!row || row.type !== 'topic' || !meta || meta.discovered == null) {
      throw new Error(`retract: ${id} is not a discovered topic`);
    }
    if (meta.status === 'retracted') {
      throw new Error(`retract: ${id} is already retracted`);
    }

    const prevStatus = typeof meta.status === 'string' ? meta.status : 'live';
    const phrases = (
      await tx.query<{ alias: string }>(
        'delete from entity_aliases where entity_id = $1 returning alias',
        [id],
      )
    ).rows
      .map((r) => r.alias)
      .sort();

    await tx.query(
      `update entities
       set meta = meta || jsonb_build_object('status', 'retracted', 'retracted_phrases', $2::jsonb)
       where id = $1`,
      [id, JSON.stringify(phrases)],
    );

    const edges = (
      await tx.query<{ id: string }>(
        `update edges
         set retracted_at = now()
         where rel = 'about' and dst_kind = 'entity' and dst_id = $1 and retracted_at is null
         returning id::text as id`,
        [id],
      )
    ).rows.map((r) => r.id);

    const revisionId = await revise(
      tx,
      a,
      'retract_topic',
      'entities',
      id,
      { status: prevStatus, phrases, edges },
      { status: 'retracted', retracted_phrases: phrases },
    );
    return { revisionId };
  });
}

/** Lists discovered topics with their discovery metadata, phrases, targets and status. */
export async function listTopics(db: Db): Promise<TopicSummary[]> {
  const { rows } = await db.query<ListRow>(
    `select e.id, e.name, e.meta,
            coalesce(array_agg(a.alias order by a.alias) filter (where a.alias is not null), '{}') as aliases
     from entities e
     left join entity_aliases a on a.entity_id = e.id
     where e.type = 'topic' and e.meta ? 'discovered'
     group by e.id
     order by e.meta->'discovered'->>'at' desc nulls last, e.id asc`,
  );
  return rows.map((row) => {
    const meta = row.meta ?? {};
    const discovered =
      meta.discovered && typeof meta.discovered === 'object'
        ? (meta.discovered as Record<string, unknown>)
        : {};
    const status = typeof meta.status === 'string' ? meta.status : 'live';
    const phrases =
      row.aliases.length > 0
        ? row.aliases
        : status === 'retracted'
          ? stringArray(meta.retracted_phrases)
          : [];
    return {
      id: row.id,
      name: row.name,
      at: typeof discovered.at === 'string' ? discovered.at : '',
      authors: Array.isArray(discovered.authors) ? discovered.authors.length : 0,
      phrases,
      targets: stringArray(meta.targets),
      status,
    };
  });
}
