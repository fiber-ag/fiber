import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { undoRevision } from '../src/edits.ts';
import { enrich } from '../src/enrich.ts';
import { setProfile, sniffImage } from '../src/profile.ts';
import { withSchema } from './schema.ts';

const human = { actor: 'human:test', reason: 'test' };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test('only image bytes pass the sniff, so a saved login page is refused', () => {
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImage(new TextEncoder().encode('<!doctype html><html>')), null);
});

test('a pinned profile stores the photo, survives enrichment, and undoes to what was there', () =>
  withSchema('profile', async (db) => {
    const dir = await mkdtemp(join(tmpdir(), 'fiber-profile-'));
    const photo = join(dir, 'in.png');
    await writeFile(photo, PNG);
    await db.query(`insert into entities (id, type, name) values ('p:matt', 'person', 'Matt')`);
    await db.query(`insert into entity_profiles (entity_id, source, headline, roles) values ('p:matt', 'stream', 'Bloomberg Intelligence', '[{"title":"Analyst","org":null}]')`);

    const r = await setProfile(db, 'p:matt', { image: photo, headline: 'Research Lead, Bloomberg Intelligence' }, human);
    assert.match(r.profile.image_url!, /^\/api\/profile-images\/p-matt-[0-9a-f]{8}\.png$/);
    const stored = (await db.query('select bytes from photos where name = $1', [r.profile.image_url!.slice('/api/profile-images/'.length)])).rows[0];
    assert.equal(Buffer.compare(stored.bytes, PNG), 0);
    const row = (await db.query(`select source, headline, roles from entity_profiles where entity_id = 'p:matt'`)).rows[0];
    assert.deepEqual(row, { source: 'manual', headline: 'Research Lead, Bloomberg Intelligence', roles: [] }, 'a typed headline clears model roles');

    const e = await enrich(db, { ids: ['p:matt'], force: true, run: async () => { throw new Error('no model call expected'); } });
    assert.equal(e.targets, 0, 'enrichment skips a pinned profile, even forced');

    await undoRevision(db, r.revisionId, human);
    const back = (await db.query(`select source, headline from entity_profiles where entity_id = 'p:matt'`)).rows[0];
    assert.deepEqual(back, { source: 'stream', headline: 'Bloomberg Intelligence' });
    await assert.rejects(setProfile(db, 'p:nobody', { headline: 'x' }, human), /no entity/);
  }));

import { imageInfo, importPhotos, isPrivateIp, fetchImage, fetchPage, savePhoto } from '../src/profile.ts';
import { pathToFileURL } from 'node:url';

export function raster(width = 128, height = 128) {
  const b = Buffer.alloc(45);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20); b.write('IEND', 37);
  return b;
}

test('raster headers and completeness', () => {
  assert.deepEqual(imageInfo(raster(), 'image/png'), { width: 128, height: 128 });
  const gif = Buffer.from('474946383961800080000000003b', 'hex');
  assert.deepEqual(imageInfo(gif, 'image/gif'), { width: 128, height: 128 });
  const jpeg = Buffer.from('ffd8ffc00008000080008000ffd9', 'hex');
  assert.deepEqual(imageInfo(jpeg, 'image/jpeg'), { width: 128, height: 128 });
  const webp = Buffer.alloc(30); webp.write('RIFF'); webp.writeUInt32LE(22, 4); webp.write('WEBPVP8X', 8); webp.writeUInt32LE(10, 16); webp.writeUIntLE(127, 24, 3); webp.writeUIntLE(63, 27, 3);
  assert.deepEqual(imageInfo(webp, 'image/webp'), { width: 128, height: 64 });
  const lossless = Buffer.alloc(26); lossless.write('RIFF'); lossless.writeUInt32LE(18, 4); lossless.write('WEBPVP8L', 8); lossless.writeUInt32LE(5, 16); lossless[20] = 47; lossless.writeUInt32LE(127 | (63 << 14), 21);
  assert.deepEqual(imageInfo(lossless, 'image/webp'), { width: 128, height: 64 });
  const lossy = Buffer.alloc(30); lossy.write('RIFF'); lossy.writeUInt32LE(22, 4); lossy.write('WEBPVP8 ', 8); lossy.writeUInt32LE(10, 16); lossy.set([157, 1, 42], 23); lossy.writeUInt16LE(128, 26); lossy.writeUInt16LE(64, 28);
  assert.deepEqual(imageInfo(lossy, 'image/webp'), { width: 128, height: 64 });
  for (const [b, mime] of [[raster(), 'image/png'], [gif, 'image/gif'], [jpeg, 'image/jpeg'], [webp, 'image/webp']] as const) assert.equal(imageInfo(b.subarray(0, b.length - 1), mime), null);
});

test('private addresses include IPv4 mapped IPv6', () => {
  for (const ip of ['0.0.0.0', '127.0.0.1', '10.1.2.3', '172.16.2.1', '192.168.0.1', '169.254.0.1', '100.64.0.1', '::', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:ac10:1']) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPrivateIp(ip), false, ip);
});

test('image fetch checks every redirect, DNS answer, byte cap, and raster header', async () => {
  let calls = 0;
  const fake: typeof fetch = async () => { calls++; return new Response(raster()); };
  for (const url of ['http://example.com/a', 'https://user:pass@example.com/a', 'https://127.0.0.1/a', 'https://[::1]/a']) assert.equal((await fetchImage(url, { fetch: fake })).ok, false);
  assert.equal(calls, 0);
  assert.equal((await fetchImage('https://example.com/a', { fetch: fake, lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }] })).ok, false);
  assert.equal((await fetchImage('https://example.com/a', { fetch: async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/a' } }) })).ok, false);
  assert.equal((await fetchImage('https://example.com/a', { fetch: fake, maxBytes: 10 })).ok, false);
  assert.equal((await fetchImage('https://example.com/a', { fetch: async () => new Response('<html>') })).ok, false);
  const result = await fetchImage('https://example.com/a', { fetch: fake });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.error);
  assert.equal((await fetchPage('https://example.com', { fetch: fake })).ok, false);
  assert.deepEqual(await fetchPage('https://example.com', { fetch: async () => new Response('hello', { headers: { 'content-type': 'text/html' } }) }), { ok: true, finalUrl: 'https://example.com/', html: 'hello' });
});

test('savePhoto stores the bytes once in photos and returns its route URL', () => withSchema('photo', async (db) => {
  const result = await fetchImage('https://example.com/a', { fetch: async () => new Response(raster()) });
  if (!result.ok) throw new Error(result.error);
  const url = await savePhoto(db, 'Person:TEST', result.image);
  assert.match(url, /^\/api\/profile-images\/person-test-[a-f0-9]{8}\.png$/);
  assert.equal(await savePhoto(db, 'Person:TEST', result.image), url);
  assert.deepEqual((await db.query('select count(*)::int as n, min(mime) as mime from photos')).rows[0], { n: 1, mime: 'image/png' });
}));

test('importPhotos moves files into photos and repoints /profiles URLs', () => withSchema('photo_import', async (db) => {
  const dir = await mkdtemp(join(tmpdir(), 'photo-import-'));
  const gif = Buffer.from('474946383961800080000000003b', 'hex');
  await writeFile(join(dir, 'p-a-0123abcd.png'), raster());
  await writeFile(join(dir, 'o-b-89abcdef.gif'), gif);
  await writeFile(join(dir, 'notes.txt'), 'not a photo');
  await writeFile(join(dir, 'p-c-00000000.png'), '<html>');
  await db.query(`insert into entities (id, type, name, meta) values ('p:a', 'person', 'A', '{}'), ('o:b', 'org', 'B', '{"image":"/profiles/o-b-89abcdef.gif"}')`);
  await db.query(`insert into entity_profiles (entity_id, source, image_url) values ('p:a', 'manual', '/profiles/p-a-0123abcd.png')`);
  const url = pathToFileURL(dir + '/');
  assert.deepEqual(await importPhotos(db, url), { imported: 2, rewritten: 2 });
  assert.deepEqual(await importPhotos(db, url), { imported: 0, rewritten: 0 });
  assert.deepEqual((await db.query('select name, mime from photos order by name')).rows, [{ name: 'o-b-89abcdef.gif', mime: 'image/gif' }, { name: 'p-a-0123abcd.png', mime: 'image/png' }]);
  assert.equal((await db.query(`select image_url from entity_profiles where entity_id = 'p:a'`)).rows[0].image_url, '/api/profile-images/p-a-0123abcd.png');
  assert.equal((await db.query(`select meta->>'image' as image from entities where id = 'o:b'`)).rows[0].image, '/api/profile-images/o-b-89abcdef.gif');
  assert.deepEqual(await importPhotos(db, pathToFileURL(join(dir, 'missing') + '/')), { imported: 0, rewritten: 0 });
}));

test('undoing a pin recorded before photos moved to Postgres restores the served URL', () => withSchema('profile_undo_legacy', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('p:old', 'person', 'Old')`);
  await db.query(`insert into entity_profiles (entity_id, source, image_url) values ('p:old', 'manual', '/api/profile-images/p-old-0123abcd.png')`);
  const r = await setProfile(db, 'p:old', { headline: 'New' }, human);
  await db.query(`update revisions set before = jsonb_set(before, '{image_url}', '"/profiles/p-old-0123abcd.png"') where id = $1`, [r.revisionId]);
  await undoRevision(db, r.revisionId, human);
  assert.equal((await db.query(`select image_url from entity_profiles where entity_id = 'p:old'`)).rows[0].image_url, '/api/profile-images/p-old-0123abcd.png');
}));
