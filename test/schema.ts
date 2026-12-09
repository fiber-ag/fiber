import { makePool, type Db } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';

// A migrated schema of its own per test file, dropped afterwards (the test/pipeline.test.ts pattern).
export async function withSchema(name: string, fn: (db: Db) => Promise<void>): Promise<void> {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = `${name}_${process.pid}`;
  await admin.query(`create schema ${schema}`);
  // public holds pg_trgm's similarity(), which resolution and cleaning call; the schema's own tables come first.
  url.searchParams.set('options', `-csearch_path=${schema},public`);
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

// One article whose two paragraphs mention Powell, rates and Solana, as test/pipeline.test.ts seeds it.
export const ARTICLE_SQL = `
  insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
  insert into items (id, source_id, url, title, body, published_at, triage) values
    ('a1', 's-rss', 'https://example.com/a1', 'Markets update', E'Powell said rate cut ahead. ' || repeat('Macro analysts noted shifting expectations across treasury desks. ', 3) || E'\n\nSOL rallied. ' || repeat('Spot desks saw steady institutional flows throughout the morning. ', 3), '2026-12-01T10:00:00Z', 'in');
  insert into entities (id, type, name) values
    ('p:powell', 'person', 'Powell'), ('t:rates', 'topic', 'Rates'), ('cg:solana', 'asset', 'Solana');
  insert into entity_aliases (entity_id, alias, mode) values
    ('p:powell', 'Powell', 'word_ci'), ('t:rates', 'rate cut', 'word_ci'), ('cg:solana', 'SOL', 'word_ci');
`;

const speaker = (entity_id: string | null) => ({ entity_id, name: null, role: null });
export const draftClaim = (key: string, about: string, span: number, quote: string, who: string | null) => ({
  key, statement: key, stance: null, certainty: 'likely', condition: null, target: null, prediction: null, about: [about],
  evidence: [{ span, quote, attribution: 'reported', speaker: speaker(who) }],
});
// Files c1 and c2, drops c3 (its quote is not in span 2).
export const GOOD_DRAFT = {
  claims: [draftClaim('c1', 't:rates', 1, 'Powell said rate cut ahead', 'p:powell'), draftClaim('c2', 'cg:solana', 2, 'SOL rallied', null), draftClaim('c3', 'cg:solana', 2, 'SOL crashed', null)],
  links: [{ from: 'c2', rel: 'supports', to: 'c1' }],
};
export const meta = (cost_usd = 0.01) => ({ model: 'test', duration_ms: 1, usage: null, cost_usd, error: null });
