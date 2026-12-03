import pg from 'pg';

export type Db = pg.Pool;

export function makePool(url = process.env.DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber'): Db {
  return new pg.Pool({ connectionString: url });
}

export async function transaction<T>(db: Db, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}
