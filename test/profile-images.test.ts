import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withSchema } from './schema.ts';

test('profile images serve immutable bytes from photos and refuse bad or unknown names', () => withSchema('profile_route', async (db) => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  url.searchParams.set('options', `-csearch_path=profile_route_${process.pid},public`);
  process.env.DATABASE_URL = url.href;
  const { GET } = await import('../web/app/api/profile-images/[file]/route.ts');
  const { pool } = await import('../web/lib/db.ts');
  const bytes = new Uint8Array([1, 2, 3]);
  await db.query(`insert into photos (name, mime, bytes) values ('p-test-abcdef12.png', 'image/png', $1)`, [bytes]);
  const get = (file: string) => GET(new Request('https://fiber.test'), { params: Promise.resolve({ file }) });
  try {
    const found = await get('p-test-abcdef12.png');
    assert.equal(found.status, 200); assert.equal(found.headers.get('content-type'), 'image/png');
    assert.equal(found.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(found.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.deepEqual(new Uint8Array(await found.arrayBuffer()), bytes);
    assert.equal((await get('../p-test-abcdef12.png')).status, 400);
    assert.equal((await get('p-missing-abcdef12.png')).status, 404);
  } finally { await pool.end(); }
}));
