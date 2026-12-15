import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptImage, AVATAR_TOOLS, findAvatar, pendingAvatars, type AvatarSession } from '../src/avatar.ts';
import { parseAuthorAvatar } from '../src/x/posts.ts';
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
  await db.query(`insert into entities (id, type, name, meta) values ('p:test', 'person', 'Test Person', '{"image":"https://images.example/portrait.png"}')`);
  const r = await findAvatar(db, 'p:test', { fetch: async () => new Response(png()), run: scripted([choose], (user) => assert.match(user, /ref img1/)) });
  assert.equal(r.kind, 'done');
  const row = (await db.query(`select * from entity_avatars where entity_id = 'p:test'`)).rows[0];
  assert.equal(row.status, 'found'); assert.equal(row.attempts, 1); assert.match(row.image_url, /^\/api\/profile-images\/p-test-[a-f0-9]{8}\.png$/);
  assert.equal((await db.query('select count(*)::int as n from photos')).rows[0].n, 1);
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
  const pin = join(await mkdtemp(join(tmpdir(), 'avatar-pin-')), 'pin.png'); await writeFile(pin, png(256, 256));
  const pinned = await setProfile(db, 'p:test', { image: pin }, { actor: 'human:test', reason: 'pin' });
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
  const r = await findAvatar(db, 'o:test', { fetch: fake, budget: { turns: 8, fetches: 16, costUsd: 0.05 }, run: scripted(actions, (user, n) => {
    if (n === 1) assert.match(user, /refused: URL was not surfaced/);
    if (n === 3) assert.match(user, /https:\/\/www.google.com\/s2\/favicons\?domain=official.example&sz=256/);
    if (n === 6) assert.match(user, /rejected: unknown image ref/);
  }) });
  assert.equal(r.kind, 'done'); assert.equal(imageFetches, 1);
  const calls = (await db.query(`select count(*)::int as n, count(distinct context->>'attempt')::int as attempts from llm_calls`)).rows[0];
  assert.deepEqual(calls, { n: 7, attempts: 1 });
}));

test('give up retry policy, dry run, image acceptance and manual race guard', () => withSchema('avatar_none', async (db) => {
  await db.query(`insert into entities (id, type, name, meta) values ('p:none', 'person', 'None', '{}'), ('p:dry', 'person', 'Dry', '{"image":"https://example.com/a.png"}'), ('p:race', 'person', 'Race', '{"image":"https://example.com/a.png"}')`);
  const giveUp = step('give_up', { reason: 'Identity cannot be established' });
  await findAvatar(db, 'p:none', { run: scripted([giveUp]) });
  assert.deepEqual((await db.query(`select status, attempts from entity_avatars where entity_id = 'p:none'`)).rows[0], { status: 'none', attempts: 1 });
  assert.equal((await findAvatar(db, 'p:none')).kind, 'skipped');
  assert.deepEqual(await pendingAvatars(db, { ids: ['p:none'] }), []);
  assert.deepEqual(await pendingAvatars(db, { ids: ['p:none'], force: true }), ['p:none']);
  await db.query(`update entity_avatars set updated_at = now() - interval '31 days' where entity_id = 'p:none'`);
  assert.deepEqual(await pendingAvatars(db, { ids: ['p:none'] }), ['p:none']);
  await findAvatar(db, 'p:dry', { fetch: async () => new Response(png()), run: scripted([choose]) }, { dryRun: true });
  assert.equal((await db.query('select count(*)::int as n from photos')).rows[0].n, 0); assert.equal((await db.query(`select * from entity_avatars where entity_id = 'p:dry'`)).rowCount, 0);
  let n = 0;
  const race = await findAvatar(db, 'p:race', { fetch: async () => new Response(png()), run: async () => {
    if (!n++) { await setProfile(db, 'p:race', { headline: 'Manual' }, { actor: 'human:test', reason: 'pin' }); return { output: choose, meta: meta(0.001) }; }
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
  await db.query(`update entity_avatars set updated_at = now() - interval '25 hours' where entity_id = 'p:error'`);
  assert.deepEqual(await pendingAvatars(db, { ids: ['p:error'] }), ['p:error']);
  await db.query(`update entity_avatars set attempts = 3 where entity_id = 'p:error'`);
  assert.deepEqual(await pendingAvatars(db, { ids: ['p:error'] }), []);
}));

test('company lookup surfaces official pages and domain icons, then chooses a verified image', () => withSchema('avatar_company', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('o:web', 'org', 'Web Org')`);
  const iconUrl = 'https://www.google.com/s2/favicons?domain=official.example&sz=256';
  const fake: typeof fetch = async (raw, init) => {
    const url = new URL(String(raw));
    if (url.hostname === 'autocomplete.clearbit.com') {
      assert.equal(url.pathname, '/v1/companies/suggest');
      assert.equal(url.searchParams.get('query'), 'Web Org official');
      assert.equal(init?.redirect, 'error'); assert.ok(init?.signal);
      return Response.json([{ name: 'Web Org', domain: 'official.example' }]);
    }
    if (url.hostname === 'official.example') return new Response('<meta property="og:image" content="/logo.png">', { headers: { 'content-type': 'text/html' } });
    assert.equal(url.href, iconUrl);
    return new Response(png(256, 256));
  };
  const result = await findAvatar(db, 'o:web', { fetch: fake, run: scripted([
    step('lookup_company', { query: 'Web Org official' }), step('site_images', { url: 'https://official.example/' }),
    step('inspect_image', { url: iconUrl }), choose,
  ], (user, n) => {
    if (n === 1) { assert.match(user, /Web Org/); assert.ok(user.includes(iconUrl)); }
    if (n === 2) assert.match(user, /https:\/\/official.example\/logo.png/);
  }) });
  assert.equal(result.kind, 'done');
  const row = (await db.query(`select status, provenance from entity_avatars where entity_id = 'o:web'`)).rows[0];
  assert.equal(row.status, 'found');
  assert.deepEqual(JSON.parse(row.provenance), { kind: 'site-touch-icon', source: 'https://official.example/', grounded: true });
}));

test('Wikidata pageimages and Commons search supply verified fallback images', () => withSchema('avatar_wiki_images', async (db) => {
  await db.query(`insert into entities (id, type, name, meta) values ('p:wiki', 'person', 'Wiki Person', '{"qid":"Q123"}')`);
  const commonsUrl = 'https://commons.wikimedia.org/wiki/Special:FilePath/Wiki%20Person.jpg?width=512';
  const fake: typeof fetch = async (raw, init) => {
    const url = new URL(String(raw));
    if (url.pathname === '/w/api.php') {
      assert.deepEqual(init?.headers, { 'user-agent': 'Fiber/0.1 (https://github.com/fiber; profile-images)', accept: 'application/json' });
      if (url.hostname === 'www.wikidata.org') {
        assert.equal(url.searchParams.get('props'), 'labels|aliases|descriptions|claims|sitelinks');
        return Response.json({ entities: { Q123: { labels: { en: { value: 'Wiki Person' } }, sitelinks: { enwiki: { title: 'Wiki Person' } } } } });
      }
      if (url.hostname === 'en.wikipedia.org') {
        assert.equal(url.searchParams.get('titles'), 'Wiki Person');
        assert.equal(url.searchParams.get('piprop'), 'thumbnail|original');
        assert.equal(url.searchParams.get('pithumbsize'), '512');
        return Response.json({ query: { pages: { 123: { thumbnail: { source: 'https://upload.wikimedia.org/thumb.jpg' }, original: { source: 'https://upload.wikimedia.org/original.jpg' } } } } });
      }
      assert.equal(url.hostname, 'commons.wikimedia.org');
      assert.equal(url.searchParams.get('srnamespace'), '6'); assert.equal(url.searchParams.get('srlimit'), '5');
      return Response.json({ query: { search: [{ title: 'File:Wiki Person.jpg', snippet: 'Official portrait' }, { title: 'Category:People' }] } });
    }
    assert.ok(['https://upload.wikimedia.org/thumb.jpg', 'https://upload.wikimedia.org/original.jpg', commonsUrl].includes(url.href));
    return new Response(png());
  };
  const result = await findAvatar(db, 'p:wiki', { fetch: fake, budget: { turns: 8, fetches: 16, costUsd: 0.05 }, run: scripted([
    step('wikidata_entity', { qid: 'Q123' }), step('inspect_image', { url: 'https://upload.wikimedia.org/thumb.jpg' }),
    step('inspect_image', { url: 'https://upload.wikimedia.org/original.jpg' }), step('search_commons', { query: 'Wiki Person portrait' }),
    step('inspect_image', { url: commonsUrl }), step('choose', { ref: 'img3', reason: 'Official portrait matches Wiki Person' }),
  ], (user, n) => {
    if (n === 1) { assert.match(user, /thumb.jpg/); assert.match(user, /original.jpg/); }
    if (n === 4) { assert.match(user, /Special:FilePath\/Wiki%20Person.jpg/); assert.match(user, /Official portrait/); }
    if (n === 5) assert.match(user, /ref img3/);
  }) });
  assert.equal(result.kind, 'done');
  const row = (await db.query(`select status, provenance from entity_avatars where entity_id = 'p:wiki'`)).rows[0];
  assert.equal(row.status, 'found');
  assert.deepEqual(JSON.parse(row.provenance), { kind: 'wikidata', source: 'File:Wiki Person.jpg', grounded: true });
}));

for (const scenario of [
  { type: 'org', rel: 'apple-touch-icon', size: 120, accepted: true },
  { type: 'org', rel: 'apple-touch-icon-precomposed', size: 180, accepted: true },
  { type: 'org', rel: 'icon', size: 180, accepted: true },
  { type: 'org', rel: 'icon', size: 64, accepted: true },
  { type: 'org', rel: 'apple-touch-icon', size: 64, accepted: true },
  { type: 'org', rel: 'icon', size: 32, accepted: false },
  { type: 'org', rel: 'apple-touch-icon', size: 32, accepted: false },
  { type: 'person', rel: 'apple-touch-icon', size: 180, accepted: false },
]) test(`${scenario.type} ${scenario.size}px ${scenario.rel} choice is ${scenario.accepted ? 'accepted' : 'rejected'}`, () => withSchema('avatar_icon_sizes', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('e:icon', $1, 'Icon Entity')`, [scenario.type]);
  await db.query(`insert into entity_profiles (entity_id, source, website) values ('e:icon', 'wikipedia', 'https://official.example/')`);
  const actions = [step('site_images', { url: 'https://official.example/' }), step('inspect_image', { url: 'https://official.example/icon.png' }), choose];
  if (scenario.size < 64) actions.pop();
  if (!scenario.accepted) actions.push(step('give_up', { reason: 'No acceptable portrait or logo' }));
  const result = await findAvatar(db, 'e:icon', {
    fetch: async (url) => String(url).endsWith('icon.png') ? new Response(png(scenario.size, scenario.size)) : new Response(`<link rel="${scenario.rel}" href="/icon.png">`, { headers: { 'content-type': 'text/html' } }),
    run: scripted(actions, (user, n) => {
      if (n === 1) assert.match(user, scenario.rel.startsWith('apple') ? /site-touch-icon/ : /site-icon/);
      if (scenario.size < 64 && n === 2) assert.match(user, /refused: smaller than 64px/);
      if (n === 3) assert.match(user, /rejected: image lacks authoritative identity grounding/);
    }),
  });
  assert.equal(result.kind, 'done');
  const row = (await db.query(`select status, provenance from entity_avatars where entity_id = 'e:icon'`)).rows[0];
  assert.equal(row.status, scenario.accepted ? 'found' : 'none');
  if (scenario.accepted) assert.equal(JSON.parse(row.provenance).kind, scenario.rel.startsWith('apple') ? 'site-touch-icon' : 'site-icon');
}));

function toolSession(fetcher: typeof fetch): AvatarSession {
  return {
    dossier: { id: 'o:test', name: 'Test', type: 'org', aliases: [], headline: null, summary: null, website: null, profileUrl: null, qid: 'Q123', context: [], seeds: [] },
    surfaced: new Map(), surfacedPages: new Map(), qids: new Set(['Q123']), verified: new Map(), deps: { fetch: fetcher }, dryRun: true,
  };
}
async function avatarTool(name: string, session: AvatarSession, args: Record<string, string>) {
  const tool = AVATAR_TOOLS.find((tool) => tool.name === name);
  assert.ok(tool);
  return tool.execute(session, args);
}

test('company lookup validates names and hostnames and returns at most five hits', async () => {
  const invalid = [null, {}, { name: '', domain: 'empty.example' }, { name: 'Bad', domain: 'https://bad.example/' },
    { name: 'Bad', domain: 'bad.example/path' }, { name: 'Bad', domain: 'bad.example:443' },
    { name: 'Bad', domain: '-bad.example' }, { name: 'Bad', domain: 'bad..example' }, { name: 42, domain: 'bad.example' }];
  const companies = Array.from({ length: 6 }, (_, n) => ({ name: `Company ${n}`, domain: `company${n}.example` }));
  const session = toolSession(async () => Response.json([...invalid, ...companies]));
  const hits = JSON.parse(await avatarTool('lookup_company', session, { query: 'Test' }));
  assert.deepEqual(hits, companies.slice(0, 5).map(({ name, domain }) => ({ name, domain, website: `https://${domain}/`, iconUrl: `https://www.google.com/s2/favicons?domain=${domain}&sz=256` })));
  assert.equal(session.surfaced.size, 5); assert.equal(session.surfacedPages.size, 5);
  assert.deepEqual(session.surfacedPages.get('https://company0.example/'), { kind: 'web', source: 'https://company0.example/', grounded: true });
  assert.deepEqual(session.surfaced.get(hits[0].iconUrl), { kind: 'site-touch-icon', source: 'https://company0.example/', grounded: true });
  const nonArray = toolSession(async () => Response.json({ name: 'Test', domain: 'test.example' }));
  assert.deepEqual(JSON.parse(await avatarTool('lookup_company', nonArray, { query: 'Test' })), []);
});

test('search responses enforce byte limits and injected MediaWiki fetches do not retry 429', async () => {
  for (const name of ['lookup_company', 'search_commons']) {
    const session = toolSession(async () => new Response('x'.repeat(512 * 1024 + 1)));
    await assert.rejects(() => avatarTool(name, session, { query: 'Test' }), /response too large/);
  }
  let calls = 0;
  const session = toolSession(async () => { calls++; return new Response('', { status: 429, headers: { 'retry-after': '5' } }); });
  await assert.rejects(() => avatarTool('search_commons', session, { query: 'Test' }), /HTTP 429/);
  assert.equal(calls, 1);
});

test('Wikipedia pageimages failures preserve Wikidata image evidence', async () => {
  const session = toolSession(async (raw) => new URL(String(raw)).hostname === 'en.wikipedia.org'
    ? new Response('', { status: 503 })
    : Response.json({ entities: { Q123: { sitelinks: { enwiki: { title: 'Test' } }, claims: { P154: [{ mainsnak: { datavalue: { value: 'Test.svg' } } }] } } } }));
  const result = JSON.parse(await avatarTool('wikidata_entity', session, { qid: 'Q123' }));
  assert.deepEqual(result.images, ['https://commons.wikimedia.org/wiki/Special:FilePath/Test.svg?width=512']);
  assert.deepEqual(session.surfaced.get(result.images[0]), { kind: 'wikidata', source: 'Q123', grounded: true });
});

test('Wikidata official domains surface inspectable organisation icons with inherited grounding', async () => {
  const icon = 'https://www.google.com/s2/favicons?domain=official.example&sz=256';
  for (const type of ['org', 'person']) {
    const session = toolSession(async (raw) => String(raw) === icon ? new Response(png(64, 64)) : Response.json({ entities: { Q123: {
      claims: { P856: [{ mainsnak: { datavalue: { value: 'https://official.example/' } } }] },
    } } }));
    session.dossier.type = type === 'org' ? 'org' : 'person';
    const result = JSON.parse(await avatarTool('wikidata_entity', session, { qid: 'Q123' }));
    assert.deepEqual(result.images, type === 'org' ? [icon] : []);
    assert.deepEqual(session.surfaced.get(icon), type === 'org' ? { kind: 'site-touch-icon', source: 'Q123', grounded: true } : undefined);
    if (type === 'org') assert.match(await avatarTool('inspect_image', session, { url: icon }), /ref img1/);
  }
});

test('known organisation domain icon remains available after seed failure without a Turn 0 fetch', () => withSchema('avatar_domain_seed', async (db) => {
  await db.query(`insert into entities (id, type, name, meta) values ('o:domain', 'org', 'Domain Org', '{"image":"https://official.example/broken.png","website":"https://official.example/"}')`);
  const icon = 'https://www.google.com/s2/favicons?domain=official.example&sz=256';
  const fetched: string[] = [];
  const result = await findAvatar(db, 'o:domain', {
    fetch: async (raw) => {
      fetched.push(String(raw));
      return String(raw) === icon ? new Response(png(64, 64)) : new Response('', { status: 404 });
    },
    run: scripted([step('inspect_image', { url: icon }), choose], (_user, n) => {
      if (n === 0) assert.deepEqual(fetched, ['https://official.example/broken.png']);
    }),
  }, { dryRun: true });
  assert.equal(result.kind, 'done');
  if (result.kind === 'done') assert.equal(result.value.kind, 'found');
  assert.deepEqual(fetched, ['https://official.example/broken.png', icon]);
}));

test('pendingAvatars returns every pending entity when no limit is given', () => withSchema('avatar_unlimited', async (db) => {
  await db.query(`insert into entities (id, type, name) select 'p:n' || i, 'person', 'Person ' || i from generate_series(1, 25) i`);
  assert.equal((await pendingAvatars(db)).length, 25);
  assert.equal((await pendingAvatars(db, { limit: 3 })).length, 3);
  await assert.rejects(pendingAvatars(db, { limit: 0 }), /positive integer/);
}));

test('grounded X avatar fast-paths without LLM using x_authors.avatar_url before unavatar', () => withSchema('avatar_x_fast', async (db) => {
  await db.query(`insert into entities (id, type, name, meta) values ('p:x-alice', 'person', 'Alice', '{"x_handle":"alice","auto":true}')`);
  await db.query(`insert into x_authors (handle, name, avatar_url) values ('alice', 'Alice', 'https://pbs.twimg.com/profile_images/1/pic_400x400.jpg')`);
  const fetched: string[] = [];
  const r = await findAvatar(db, 'p:x-alice', {
    fetch: async (raw) => { fetched.push(String(raw)); return new Response(png(400, 400)); },
    run: async () => { throw new Error('fast path must not call LLM'); },
  });
  assert.equal(r.kind, 'done');
  assert.deepEqual(fetched, ['https://pbs.twimg.com/profile_images/1/pic_400x400.jpg']);
  const row = (await db.query(`select status, call_id, image_url from entity_avatars where entity_id = 'p:x-alice'`)).rows[0];
  assert.equal(row.status, 'found');
  assert.equal(row.call_id, null);
  assert.match(row.image_url, /^\/api\/profile-images\/p-x-alice-[a-f0-9]{8}\.png$/);
}));

test('person with Wikidata QID or official profile portrait does not fast-path to X avatar', () => withSchema('avatar_official_first', async (db) => {
  await db.query(`insert into entities (id, type, name, meta) values ('p:vitalik', 'person', 'Vitalik Buterin', '{"wikidata":"Q16197959","x_handle":"VitalikButerin"}')`);
  await db.query(`insert into entity_profiles (entity_id, source, image_url, url) values ('p:vitalik', 'wikipedia', 'https://commons.wikimedia.org/wiki/Special:FilePath/Vitalik.jpg?width=256', 'https://en.wikipedia.org/wiki/Vitalik_Buterin')`);
  await db.query(`insert into x_authors (handle, name, avatar_url) values ('vitalikbuterin', 'Vitalik', 'https://pbs.twimg.com/profile_images/1/moonkin_400x400.jpg')`);
  const fetched: string[] = [];
  let llmCalled = 0;
  const r = await findAvatar(db, 'p:vitalik', {
    fetch: async (raw) => { fetched.push(String(raw)); return new Response(png(300, 300)); },
    run: scripted([step('choose', { ref: 'img1', reason: 'Official Wikipedia portrait beats X avatar' })], (user) => {
      llmCalled++;
      assert.match(user, /ref img1:.*profile/);
    }),
  });
  assert.equal(r.kind, 'done');
  assert.equal(llmCalled, 1);
  assert.equal(fetched[0], 'https://commons.wikimedia.org/wiki/Special:FilePath/Vitalik.jpg?width=256');
  const row = (await db.query(`select status, provenance from entity_avatars where entity_id = 'p:vitalik'`)).rows[0];
  assert.equal(row.status, 'found');
  assert.equal(JSON.parse(row.provenance).kind, 'profile');
}));

test('Wikidata aliases ground acronyms, search_wikipedia surfaces QIDs, wide org logos pass, and transient failures mark error', () => withSchema('avatar_improvements', async (db) => {
  const session = toolSession(async (raw) => {
    const url = new URL(String(raw));
    if (url.hostname === 'en.wikipedia.org' && url.searchParams.get('list') === 'search') {
      return Response.json({ query: { search: [{ title: 'New York Stock Exchange', snippet: 'NYSE exchange' }] } });
    }
    if (url.hostname === 'en.wikipedia.org' && url.searchParams.get('prop') === 'pageprops') {
      return Response.json({ query: { pages: { 1: { title: 'New York Stock Exchange', pageprops: { wikibase_item: 'Q13677' } } } } });
    }
    if (url.hostname === 'www.wikidata.org') {
      return Response.json({
        entities: {
          Q13677: {
            labels: { en: { value: 'New York Stock Exchange' } },
            aliases: { en: [{ value: 'NYSE' }] },
            claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q11691' } } } }] },
          },
        },
      });
    }
    return new Response('', { status: 404 });
  });
  session.dossier.name = 'NYSE';
  session.dossier.qid = null;
  session.qids.clear();
  const wikiHits = JSON.parse(await avatarTool('search_wikipedia', session, { query: 'NYSE stock exchange' }));
  assert.equal(wikiHits[0].qid, 'Q13677');
  assert.ok(session.qids.has('Q13677'));
  const wd = JSON.parse(await avatarTool('wikidata_entity', session, { qid: 'Q13677' }));
  assert.equal(wd.grounded, true);
  assert.deepEqual(wd.aliases, ['NYSE']);

  const wide = await fetchImage('https://example.com/logo.png', { fetch: async () => new Response(png(256, 48)) });
  assert.ok(wide.ok);
  assert.equal(acceptImage(wide.image, 'org'), null);

  await db.query(`insert into entities (id, type, name, meta) values ('p:x-429', 'person', 'Rate Limited', '{"x_handle":"ratelimited"}')`);
  const rateLimited = await findAvatar(db, 'p:x-429', {
    fetch: async () => new Response('', { status: 429 }),
    run: async () => { throw new Error('rate-limited X-only entity must not call LLM'); },
  });
  assert.equal(rateLimited.kind, 'error');
  assert.equal((await db.query(`select status from entity_avatars where entity_id = 'p:x-429'`)).rows[0].status, 'error');

  assert.equal(
    parseAuthorAvatar('https://pbs.twimg.com/profile_images/123/abc_normal.jpg'),
    'https://pbs.twimg.com/profile_images/123/abc_400x400.jpg',
  );
  assert.equal(parseAuthorAvatar('https://abs.twimg.com/sticky/default_profile_images/default_profile_normal.png'), null);
}));
