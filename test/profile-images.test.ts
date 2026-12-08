import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GET } from '../web/app/api/profile-images/[file]/route.ts';

test('runtime profile images serve immutable bytes and refuse traversal and symlinks', async () => {
  const cwd = process.cwd();
  const dir = await mkdtemp(join(tmpdir(), 'profile-route-'));
  await mkdir(join(dir, 'public', 'profiles'), { recursive: true });
  const bytes = new Uint8Array([1, 2, 3]);
  await writeFile(join(dir, 'public', 'profiles', 'p-test-abcdef12.png'), bytes);
  await symlink(join(dir, 'public', 'profiles', 'p-test-abcdef12.png'), join(dir, 'public', 'profiles', 'p-link-abcdef12.png'));
  const get = (file: string) => GET(new Request('https://fiber.test'), { params: Promise.resolve({ file }) });
  try {
    process.chdir(dir);
    const found = await get('p-test-abcdef12.png');
    assert.equal(found.status, 200); assert.equal(found.headers.get('content-type'), 'image/png');
    assert.equal(found.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(found.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.deepEqual(new Uint8Array(await found.arrayBuffer()), bytes);
    assert.equal((await get('../p-test-abcdef12.png')).status, 400);
    assert.equal((await get('p-link-abcdef12.png')).status, 404);
    assert.equal((await get('p-missing-abcdef12.png')).status, 404);
  } finally { process.chdir(cwd); await rm(dir, { recursive: true, force: true }); }
});
