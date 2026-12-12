import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transaction } from '../src/db/pool.ts';
import { syncSeeds, upsertAuthor } from '../src/x/crowd.ts';
import type { XPost } from '../src/x/posts.ts';
import { withSchema } from './schema.ts';

function makePost(overrides: Partial<XPost> = {}): XPost {
  return {
    id: '1',
    url: 'https://x.com/foo/status/1',
    handle: 'Foo',
    text: 'hello',
    created_at: new Date('2026-12-11T10:00:00Z'),
    kind: 'post',
    quoted_url: null,
    likes: 10,
    author: {
      name: 'Foo Bar',
      followers: 5000,
      automated: false,
      created_at: new Date('2016-03-01T10:00:00Z'),
    },
    ...overrides,
  };
}

test('upsertAuthor keeps the latest follower count', async () => {
  await withSchema('x_crowd_author', async (db) => {
    await upsertAuthor(db, makePost({ handle: '@Foo' }));

    const first = (await db.query(
      `select handle, name, followers, automated, created_at, seen_at from x_authors where handle = 'foo'`,
    )).rows[0];
    assert.equal(first.handle, 'foo');
    assert.equal(first.name, 'Foo Bar');
    assert.equal(first.followers, 5000);
    assert.equal(first.automated, false);
    assert.deepEqual(first.created_at, new Date('2016-03-01T10:00:00Z'));
    assert.ok(first.seen_at instanceof Date);

    await transaction(db, async (client) => {
      await upsertAuthor(
        client,
        makePost({
          handle: 'FOO',
          author: {
            name: 'Foo Baz',
            followers: 7500,
            automated: true,
            created_at: new Date('2016-03-01T10:00:00Z'),
          },
        }),
      );
    });

    const rows = (await db.query(
      `select handle, name, followers, automated, created_at, seen_at from x_authors`,
    )).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].handle, 'foo');
    assert.equal(rows[0].name, 'Foo Baz');
    assert.equal(rows[0].followers, 7500);
    assert.equal(rows[0].automated, true);
    assert.deepEqual(rows[0].created_at, new Date('2016-03-01T10:00:00Z'));
    assert.ok(rows[0].seen_at.getTime() >= first.seen_at.getTime());
  });
});

test('syncSeeds adds followed people and never revives removed', async () => {
  await withSchema('x_crowd_seeds', async (db) => {
    await db.query(
      `insert into entities (id, type, name, meta) values
         ('p:ann', 'person', 'Ann Lee', $1),
         ('p:bob', 'person', 'Bob Ross', $2),
         ('p:bad', 'person', 'Bad Handle', $3),
         ('p:carol', 'person', 'Carol', $4)`,
      [
        { follow: true, x_handle: '@Ann' },
        { follow: true, x_handle: 'Bob_1' },
        { follow: true, x_handle: 'bad handle!' },
        { follow: false, x_handle: 'carol' },
      ],
    );
    await db.query(
      `insert into x_accounts (handle, name, entity_id, origin, status)
       values ('bob_1', 'Bob Ross', 'p:bob', 'seed', 'removed')`,
    );

    const inserted = await syncSeeds(db);
    assert.equal(inserted, 1);

    const rows = (await db.query(
      `select handle, name, entity_id, origin, status from x_accounts order by handle`,
    )).rows;
    assert.deepEqual(rows, [
      { handle: 'ann', name: 'Ann Lee', entity_id: 'p:ann', origin: 'seed', status: 'active' },
      { handle: 'bob_1', name: 'Bob Ross', entity_id: 'p:bob', origin: 'seed', status: 'removed' },
    ]);

    assert.equal(await syncSeeds(db), 0);
  });
});
