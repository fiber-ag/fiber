import { transaction, type Db } from '../db/pool.ts';
import { normHandle } from './posts.ts';

export async function promoteAuthors(db: Db): Promise<{ promoted: number; linked: number }> {
  return transaction(db, async (tx) => {
    const { rows } = await tx.query<{ id: string; x_handle: string }>(
      `select id, x_handle
       from items
       where source_id = 'x'
         and triage = 'in'
         and author_id is null
         and nullif(btrim(x_handle), '') is not null
       order by id asc`,
    );
    if (rows.length === 0) return { promoted: 0, linked: 0 };

    const itemsByHandle = new Map<string, string[]>();
    for (const row of rows) {
      const handle = normHandle(row.x_handle);
      if (!handle) continue;
      let list = itemsByHandle.get(handle);
      if (!list) {
        list = [];
        itemsByHandle.set(handle, list);
      }
      list.push(row.id);
    }

    const handles = [...itemsByHandle.keys()].sort();
    let promoted = 0;
    let linked = 0;

    for (const handle of handles) {
      const itemIds = itemsByHandle.get(handle)!;

      // (a) Existing x_accounts row: reuse entity_id when present, keep name for fallback.
      const acc =
        (
          await tx.query<{ entity_id: string | null; name: string | null }>(
            `select entity_id, name from x_accounts where handle = $1`,
            [handle],
          )
        ).rows[0] ?? null;

      let entityId: string | null = acc?.entity_id ?? null;

      // (b) Existing person entity whose normalized meta->>'x_handle' matches handle.
      if (!entityId) {
        const existing = (
          await tx.query<{ id: string }>(
            `select id
             from entities
             where type = 'person'
               and coalesce(meta->>'status', 'live') <> 'retracted'
               and lower(regexp_replace(btrim(coalesce(meta->>'x_handle', '')), '^@', '')) = $1
             order by coalesce(meta->>'follow' = 'true', false) desc,
                      coalesce(meta->>'auto' = 'true', false) asc,
                      id asc
             limit 1`,
            [handle],
          )
        ).rows[0];
        if (existing) entityId = existing.id;
      }

      // (c) Create auto person p:x-<handle> with no entity_aliases rows.
      if (!entityId) {
        const author =
          (
            await tx.query<{ name: string | null }>(
              `select name from x_authors where handle = $1`,
              [handle],
            )
          ).rows[0] ?? null;
        const name = author?.name?.trim() || acc?.name?.trim() || handle;
        const autoId = `p:x-${handle}`;
        const meta = JSON.stringify({ x_handle: handle, auto: true });

        const ins = await tx.query<{ id: string }>(
          `insert into entities (id, type, name, meta)
           values ($1, 'person', $2, $3::jsonb)
           on conflict (id) do nothing
           returning id`,
          [autoId, name, meta],
        );
        if (ins.rowCount === 1) {
          entityId = ins.rows[0].id;
          promoted++;
        } else {
          const reused = (
            await tx.query<{ id: string; type: string; status: string | null }>(
              `select id, type, meta->>'status' as status from entities where id = $1`,
              [autoId],
            )
          ).rows[0];
          if (!reused || reused.status === 'retracted' || reused.type !== 'person') {
            continue;
          }
          entityId = reused.id;
        }
      }

      const updItems = await tx.query(
        `update items set author_id = $1 where id = any($2::text[]) and author_id is null`,
        [entityId, itemIds],
      );
      linked += updItems.rowCount ?? 0;

      if (acc && acc.entity_id === null) {
        await tx.query(
          `update x_accounts set entity_id = $1 where handle = $2 and entity_id is null`,
          [entityId, handle],
        );
      }

      // Clear any prior non-found avatar record so the newly linked X handle is picked up immediately.
      await tx.query(
        `delete from entity_avatars where entity_id = $1 and status <> 'found'`,
        [entityId],
      );
    }

    return { promoted, linked };
  });
}
