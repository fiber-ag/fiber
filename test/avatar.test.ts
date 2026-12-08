import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acceptImage, findAvatar, pendingAvatars } from '../src/avatar.ts';
import { fetchImage, setProfile } from '../src/profile.ts';
import { enrich } from '../src/enrich.ts';
import type { RunClaude } from '../src/llm.ts';
import { withSchema, meta } from './schema.ts';

function png(w = 128, h = 128) {
  const b = Buffer.alloc(45);
  b.set([137, 80, 78, 71, 13, 10, 26, 10]); b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); b.write('IEND', 37);
  return b;
}
const step = (tool: string, args: Record<string, string>) => ({ note: 'Match identity', tool, args });
function scripted(actions: ReturnType<typeof step>[], check?: (user: string, n: number) => void): RunClaude {
  let n = 0;
  return async (req) => {
    check?.(req.user, n);
    assert.equal(req.model, 'haiku'); assert.equal(req.thinking, false);
    assert.ok(actions[n], `unexpected call ${n + 1}`);
    return { output: actions[n++], meta: meta(0.001) };
  };
}
const choose = step('choose', { ref: 'img1', reason: 'Known profile image matches the dossier' });

test('seed images are cached in one turn, manual pins and enrichment preserve precedence', () => withSchema('avatar_seed', async (db) => {
  const dir = pathToFileURL((await mkdtemp(join(tmpdir(), 'avatar-'))) + '/');
  await db.query(`insert into entities (id, type, name, meta) values ('p:test', 'person', 'Test Person', '{"image":"https://images.example/portrait.png"}')`);
  const r = await findAvatar(db, 'p:test', { photoDir: dir, fetch: async () => new Response(png()), run: scripted([choose], (user) => assert.match(user, /ref img1/)) });
  assert.equal(r.kind, 'done');
  const row = (await db.query(`select * from entity_avatars where entity_id = 'p:test'`)).rows[0];
  assert.equal(row.status, 'found'); assert.equal(row.attempts, 1); assert.match(row.image_url, /^\/api\/profile-images\/p-test-[a-f0-9]{8}\.png$/);
  assert.equal((await readdir(dir)).length, 1);
  assert.deepEqual((await db.query(`select image_url, image_source from entity_images where entity_id = 'p:test'`)).rows[0], { image_url: row.image_url, image_source: 'agent' });
  const calls = (await db.query('select subject_kind, context from llm_calls')).rows;
  assert.equal(calls.length, 1); assert.equal(calls[0].subject_kind, 'entity'); assert.equal(calls[0].context.turn, 1); assert.ok(calls[0].context.attempt);
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({ search: [] });
    const enriched = await enrich(db, { ids: ['p:test'], force: true, run: async () => { throw new Error('unexpected role call'); } });
    assert.deepEqual(enriched.failed, []);
  } finally { globalThis.fetch = originalFetch; }
  assert.equal((await db.query(`select image_url from entity_images where entity_id = 'p:test'`)).rows[0].image_url, row.image_url);
  const pin = join(dir.pathname, 'pin.png'); await writeFile(pin, png(256, 256));
  const pinned = await setProfile(db, 'p:test', { image: pin }, { actor: 'human:test', reason: 'pin' }, dir);
  assert.deepEqual((await db.query(`select image_url, image_source from entity_images where entity_id = 'p:test'`)).rows[0], { image_url: pinned.profile.image_url, image_source: 'manual' });
  assert.equal((await findAvatar(db, 'p:test', { run: async () => { throw new Error('manual must skip'); } }, { force: true })).kind, 'skipped');
  await db.query(`update entity_profiles set image_url = null where entity_id = 'p:test'`);
  assert.deepEqual((await db.query(`select image_url, image_source from entity_images where entity_id = 'p:test'`)).rows[0], { image_url: 'https://images.example/portrait.png', image_source: 'manual' });
  assert.equal((await db.query('select * from llm_calls')).rowCount, 1);
}));

test('Wikidata and site tools surface URLs, reject unsurfaced images and unknown refs, then choose', () => withSchema('avatar_tools', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('o:test', 'org', 'Test Org')`);
  let imageFetches = 0;
  const fake: typeof fetch = async (raw) => {
    const url = new URL(String(raw));
    if (url.searchParams.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q123', label: 'Test Org', description: 'test company' }] });
    if (url.searchParams.get('action') === 'wbgetentities') return Response.json({ entities: { Q123: { labels: { en: { value: 'Test Org' } }, descriptions: { en: { value: 'test company' } }, claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q4830453' } } } }], P856: [{ mainsnak: { datavalue: { value: 'https://official.example/' } } }] } } } });
    if (url.hostname === 'official.example' && url.pathname === '/') return new Response(`<meta property="og:image" content="/logo.png"><meta name="twitter:site" content="@testorg"><link rel="apple-touch-icon" href="/icon.png"><script type="application/ld+json">{"logo":{"url":"/json.png"}}</script>`, { headers: { 'content-type': 'text/html' } });
    assert.equal(url.href, 'https://official.example/logo.png'); imageFetches++; return new Response(png());
  };
  const actions = [step('inspect_image', { url: 'https://evil.example/guess.png' }), step('search_wikidata', { query: 'Test Org' }), step('wikidata_entity', { qid: 'Q123' }), step('site_images', { url: 'https://official.example/' }), step('inspect_image', { url: 'https://official.example/logo.png' }), step('choose', { ref: 'img999', reason: 'test invalid ref' }), choose];
  const dir = pathToFileURL((await mkdtemp(join(tmpdir(), 'avatar-tools-'))) + '/');
  const r = await findAvatar(db, 'o:test', { photoDir: dir, fetch: fake, run: scripted(actions, (user, n) => {
    if (n === 1) assert.match(user, /refused: URL was not surfaced/);
    if (n === 6) assert.match(user, /rejected: unknown image ref/);
  }) });
  assert.equal(r.kind, 'done'); assert.equal(imageFetches, 1);
  const calls = (await db.query(`select count(*)::int as n, count(distinct context->>'attempt')::int as attempts from llm_calls`)).rows[0];
  assert.deepEqual(calls, { n: 7, attempts: 1 });
}));

test('give up retry policy, dry run, image acceptance and manual race guard', () => withSchema('avatar_none', async (db) => {
  const dir = pathToFileURL((await mkdtemp(join(tmpdir(), 'avatar-none-'))) + '/');
  await db.query(`insert into entities (id, type, name, meta) values ('p:none', 'person', 'None', '{}'), ('p:dry', 'person', 'Dry', '{"image":"https://example.com/a.png"}'), ('p:race', 'person', 'Race', '{"image":"https://example.com/a.png"}')`);
  const giveUp = step('give_up', { reason: 'Identity cannot be established' });
  await findAvatar(db, 'p:none', { run: scripted([giveUp]) });
  assert.deepEqual((await db.query(`select status, attempts from entity_avatars where entity_id = 'p:none'`)).rows[0], { status: 'none', attempts: 1 });
  assert.equal((await findAvatar(db, 'p:none')).kind, 'skipped');
  assert.equal((await pendingAvatars(db, { ids: ['p:none'], force: true })).length, 0);
  await db.query(`update entity_avatars set updated_at = now() - interval '31 days' where entity_id = 'p:none'`);
  assert.deepEqual(await pendingAvatars(db, { ids: ['p:none'] }), ['p:none']);
  await findAvatar(db, 'p:dry', { photoDir: dir, fetch: async () => new Response(png()), run: scripted([choose]) }, { dryRun: true });
  assert.deepEqual(await readdir(dir), []); assert.equal((await db.query(`select * from entity_avatars where entity_id = 'p:dry'`)).rowCount, 0);
  let n = 0;
  const race = await findAvatar(db, 'p:race', { photoDir: dir, fetch: async () => new Response(png()), run: async () => {
    if (!n++) { await setProfile(db, 'p:race', { headline: 'Manual' }, { actor: 'human:test', reason: 'pin' }, dir); return { output: choose, meta: meta(0.001) }; }
    return { output: giveUp, meta: meta(0.001) };
  } });
  assert.equal(race.kind, 'done'); assert.equal((await db.query(`select * from entity_avatars where entity_id = 'p:race'`)).rowCount, 0);
  const img = await fetchImage('https://example.com/a.png', { fetch: async () => new Response(png()) });
  assert.ok(img.ok);
  assert.equal(acceptImage(img.image, 'person'), null);
  assert.match(acceptImage({ ...img.image, width: 80, height: 80 }, 'person')!, /smaller/);
  assert.equal(acceptImage({ ...img.image, width: 80, height: 80 }, 'org'), null);
  assert.match(acceptImage({ ...img.image, width: 1024, height: 128 }, 'org')!, /aspect/);
}));

test('person favicons cannot be chosen and errors obey retry delays', () => withSchema('avatar_icon', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('p:icon', 'person', 'Person'), ('p:error', 'person', 'Error')`);
  await db.query(`insert into entity_profiles (entity_id, source, website) values ('p:icon', 'wikipedia', 'https://official.example/')`);
  const fake: typeof fetch = async (url) => String(url).endsWith('icon.png') ? new Response(png()) : new Response('<link rel="icon" href="/icon.png">', { headers: { 'content-type': 'text/html' } });
  const result = await findAvatar(db, 'p:icon', { fetch: fake, run: scripted([
    step('site_images', { url: 'https://official.example/' }), step('inspect_image', { url: 'https://official.example/icon.png' }), choose, step('give_up', { reason: 'Only a generic site icon is available' }),
  ], (user, n) => { if (n === 3) assert.match(user, /rejected: image lacks authoritative identity grounding/); }) });
  assert.equal(result.kind, 'done');
  assert.equal((await db.query(`select status from entity_avatars where entity_id = 'p:icon'`)).rows[0].status, 'none');
  const error = await findAvatar(db, 'p:error', { run: async () => ({ output: null, meta: { ...meta(0.001), error: 'model unavailable' } }) });
  assert.equal(error.kind, 'error');
  assert.equal((await findAvatar(db, 'p:error')).kind, 'skipped');
  await db.query(`update entity_avatars set updated_at = now() - interval '2 hours' where entity_id = 'p:error'`);
  assert.deepEqual(await pendingAvatars(db, { ids: ['p:error'] }), ['p:error']);
  await db.query(`update entity_avatars set attempts = 5 where entity_id = 'p:error'`);
  assert.deepEqual(await pendingAvatars(db, { ids: ['p:error'] }), []);
}));
