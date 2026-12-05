import { makePool, type Db } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';

// A migrated schema of its own per test file, dropped afterwards (the test/pipeline.test.ts pattern).
export async function withSchema(name: string, fn: (db: Db) => Promise<void>): Promise<void> {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = `${name}_${process.pid}`;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  const log = console.log;
  try {
    await migrate(db);
    console.log = () => {};
    await fn(db);
  } finally {
    console.log = log;
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
}
