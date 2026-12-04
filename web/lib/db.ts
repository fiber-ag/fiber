import pg from "pg";

const g = globalThis as unknown as { fiberPool?: pg.Pool };

export const pool =
  g.fiberPool ??
  new pg.Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://theo@localhost:5432/fiber", max: 5 });

if (process.env.NODE_ENV !== "production") g.fiberPool = pool;
