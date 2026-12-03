import pg from 'pg';

export type Db = pg.Pool;

export function makePool(url = process.env.DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber'): Db {
  return new pg.Pool({ connectionString: url });
}
