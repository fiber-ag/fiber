import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
    const out = pathToFileURL(join(dir, 'out') + '/');
    await db.query(`insert into entities (id, type, name) values ('p:matt', 'person', 'Matt')`);
    await db.query(`insert into entity_profiles (entity_id, source, headline, roles) values ('p:matt', 'stream', 'Bloomberg Intelligence', '[{"title":"Analyst","org":null}]')`);

    const r = await setProfile(db, 'p:matt', { image: photo, headline: 'Research Lead, Bloomberg Intelligence' }, human, out);
    assert.match(r.profile.image_url!, /^\/profiles\/p-matt-[0-9a-f]{8}\.png$/);
    assert.deepEqual(await readdir(out), [r.profile.image_url!.slice('/profiles/'.length)]);
    const row = (await db.query(`select source, headline, roles from entity_profiles where entity_id = 'p:matt'`)).rows[0];
    assert.deepEqual(row, { source: 'manual', headline: 'Research Lead, Bloomberg Intelligence', roles: [] }, 'a typed headline clears model roles');

    const e = await enrich(db, { ids: ['p:matt'], force: true, run: async () => { throw new Error('no model call expected'); } });
    assert.equal(e.targets, 0, 'enrichment skips a pinned profile, even forced');

    await undoRevision(db, r.revisionId, human);
    const back = (await db.query(`select source, headline from entity_profiles where entity_id = 'p:matt'`)).rows[0];
    assert.deepEqual(back, { source: 'stream', headline: 'Bloomberg Intelligence' });
    await assert.rejects(setProfile(db, 'p:nobody', { headline: 'x' }, human, out), /no entity/);
  }));
