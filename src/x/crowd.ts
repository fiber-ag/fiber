import type pg from 'pg';
import type { Db } from '../db/pool.ts';
import { normHandle, VALID_HANDLE, type XPost } from './posts.ts';

export type QueryClient = Db | pg.PoolClient;

export async function upsertAuthor(client: QueryClient, post: XPost): Promise<void> {
  const handle = normHandle(post.handle);
  if (!handle) return;
  await client.query(
    `insert into x_authors (handle, name, followers, automated, created_at, seen_at)
     values ($1, $2, $3, $4, $5, now())
     on conflict (handle) do update set
       name = coalesce(excluded.name, x_authors.name),
       followers = coalesce(excluded.followers, x_authors.followers),
       automated = excluded.automated,
       created_at = coalesce(excluded.created_at, x_authors.created_at),
       seen_at = now()`,
    [handle, post.author.name || null, post.author.followers, post.author.automated, post.author.created_at],
  );
}

export async function syncSeeds(db: QueryClient): Promise<number> {
  const { rows } = await db.query<{ id: string; name: string; handle: string }>(
    `select id, name, meta->>'x_handle' as handle
     from entities
     where type = 'person'
       and meta->>'follow' = 'true'
       and nullif(btrim(meta->>'x_handle'), '') is not null
     order by id asc`,
  );

  const handles: string[] = [];
  const names: string[] = [];
  const entityIds: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const handle = normHandle(row.handle);
    if (!VALID_HANDLE.test(handle)) {
      console.log(`x: skipping invalid handle for ${row.id}: ${JSON.stringify(row.handle)}`);
      continue;
    }
    if (seen.has(handle)) continue;
    seen.add(handle);
    handles.push(handle);
    names.push(row.name);
    entityIds.push(row.id);
  }
  if (handles.length === 0) return 0;

  const res = await db.query(
    `insert into x_accounts (handle, name, entity_id, origin)
     select h, n, e, 'seed'
     from unnest($1::text[], $2::text[], $3::text[]) as t(h, n, e)
     on conflict (handle) do nothing`,
    [handles, names, entityIds],
  );
  return res.rowCount ?? 0;
}
