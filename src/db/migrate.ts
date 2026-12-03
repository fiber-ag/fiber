import { readdir, readFile } from 'node:fs/promises';
import type { Db } from './pool.ts';

const DIR = new URL('../../db/migrations/', import.meta.url);

export async function migrate(db: Db): Promise<string[]> {
  await db.query('create table if not exists migrations (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await db.query('select name from migrations')).rows.map((r) => r.name));
  const pending = (await readdir(DIR)).filter((f) => f.endsWith('.sql') && !done.has(f)).sort();
  for (const name of pending) {
    const client = await db.connect();
    try {
      await client.query('begin');
      await client.query(await readFile(new URL(name, DIR), 'utf8'));
      await client.query('insert into migrations (name) values ($1)', [name]);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
  }
  return pending;
}
