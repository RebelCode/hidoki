import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import sharp from 'sharp';
import { hashPassword } from '../auth/crypto.ts';
import { run } from '../db/db.ts';
import { avatarVariant } from '../services/avatar-variant.ts';
import { getFile, storeFile } from '../services/files.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

async function upload(client: Awaited<ReturnType<typeof world>>['bob'], size: number) {
  const img = await sharp({ create: { width: size, height: size, channels: 3, background: '#c33' } }).png().toBuffer();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(img)], { type: 'image/png' }), 'me.png');
  const res = await client.req('PUT', '/me/avatar', form);
  assert.equal(res.status, 200);
  return { url: res.json.user.avatarUrl as string, original: img };
}

test('avatarUrl asks for a 192px copy that is small and cacheable; the bare URL keeps the original', async () => {
  const w = await world(t);
  const { url, original } = await upload(w.bob, 640);
  assert.match(url, /^\/api\/v1\/files\/[\w-]+\/avatar\?w=192$/);

  const small = await w.bob.req('GET', url);
  assert.equal(small.status, 200);
  assert.equal(small.res.headers.get('content-type'), 'image/webp');
  assert.equal(small.res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  const bytes = Buffer.from(await small.res.arrayBuffer());
  const meta = await sharp(bytes).metadata();
  assert.deepEqual([meta.width, meta.height], [192, 192]);
  assert.ok(bytes.length < original.length / 2, `${bytes.length} vs ${original.length}`);

  const etag = small.res.headers.get('etag')!;
  assert.equal((await w.bob.req('GET', url, undefined, { 'if-none-match': etag })).status, 304);

  const full = await w.bob.req('GET', url.split('?')[0]!);
  assert.equal(full.res.headers.get('cache-control'), 'private, no-cache');
  assert.deepEqual(Buffer.from(await full.res.arrayBuffer()), original);

  assert.equal((await t.client().req('GET', url)).status, 401);
});

test('an avatar already at or under 192px is served as uploaded, and replacing or removing one drops its copy', async () => {
  const w = await world(t);
  const tiny = await upload(w.bob, 100);
  const got = await w.bob.req('GET', tiny.url);
  assert.equal(got.res.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await got.res.arrayBuffer()), tiny.original);

  const big = await upload(w.bob, 400);
  const id = big.url.split('/')[4]!;
  const copy = path.join(t.config.dataDir, 'cache', 'avatars', `${id}-192.webp`);
  assert.equal((await w.bob.req('GET', big.url)).status, 200);
  assert.ok(existsSync(copy), 'control: the copy is cached on disk');
  assert.equal((await w.bob.del('/me/avatar')).status, 200);
  assert.equal(existsSync(copy), false);
});

test('only files shown as an avatar get a small copy, and deleting the account removes it', async () => {
  const w = await world(t);
  const img = await sharp({ create: { width: 500, height: 500, channels: 3, background: '#36c' } }).png().toBuffer();
  const form = new FormData();
  form.append('workspaceId', String(w.ws));
  form.append('file', new Blob([new Uint8Array(img)], { type: 'image/png' }), 'pic.png');
  const up = await w.bob.req('POST', '/files', form);
  assert.equal(up.status, 201);
  const plain = await w.bob.req('GET', `${up.json.url}?w=192`);
  assert.equal(plain.res.headers.get('cache-control'), 'private, no-cache');
  assert.deepEqual(Buffer.from(await plain.res.arrayBuffer()), img, 'an attachment is served whole');
  assert.equal(existsSync(path.join(t.config.dataDir, 'cache', 'avatars')), false, 'and no copy is built');

  const { url } = await upload(w.bob, 500);
  const id = url.split('/')[4]!;
  const copy = path.join(t.config.dataDir, 'cache', 'avatars', `${id}-192.webp`);
  assert.equal((await w.bob.req('GET', url)).status, 200);
  assert.ok(existsSync(copy), 'control: the copy exists');
  run(t.db, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword('correct horse'), w.ids.bob);
  const del = await w.bob.post('/me/delete', { password: 'correct horse' });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal(existsSync(copy), false);
});

// An upload is decoded before it's stored, but an imported photo is kept as it came.
test('a stored avatar that fails to decode is served as it is', async () => {
  const w = await world(t);
  const bad = Buffer.alloc(40);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bad, 0);
  bad.writeUInt32BE(13, 8);
  bad.write('IHDR', 12, 'ascii');
  bad.writeUInt32BE(640, 16);
  bad.writeUInt32BE(640, 20);
  const row = await storeFile(t.db, t.config, { workspaceId: null, uploader: w.ids.bob, fileName: 'x.png', mime: 'image/png', data: bad });
  run(t.db, 'UPDATE users SET avatar_file_id = ? WHERE id = ?', row.id, w.ids.bob);
  const url = `/api/v1/files/${row.id}/avatar?w=192`;
  for (let i = 0; i < 2; i++) {
    const got = await w.bob.req('GET', url);
    assert.equal(got.status, 200);
    assert.deepEqual(Buffer.from(await got.res.arrayBuffer()), bad);
    assert.equal(got.res.headers.get('cache-control'), 'private, no-cache', 'the original never gets the year-long header');
  }
});

test('an avatar deleted while its copy is being built leaves no copy', async () => {
  const w = await world(t);
  const { url } = await upload(w.bob, 500);
  const id = url.split('/')[4]!;
  const row = () => getFile(t.db, id)!;
  const copy = path.join(t.config.dataDir, 'cache', 'avatars', `${id}-192.webp`);

  const raced = avatarVariant(t.config, t.db, row());
  run(t.db, 'UPDATE users SET avatar_file_id = NULL WHERE id = ?', w.ids.bob);
  assert.equal(await raced, null);
  assert.equal(existsSync(copy), false, 'no copy after the avatar went');
  assert.deepEqual(readdirSync(path.dirname(copy)), [], 'and no temp file either');

  run(t.db, 'UPDATE users SET avatar_file_id = ? WHERE id = ?', id, w.ids.bob);
  assert.equal(await avatarVariant(t.config, t.db, row()), copy, 'control: the same build keeps its copy while the avatar stands');
});

test('an animated avatar keeps its frames and timing, not flattened to one frame', async () => {
  const w = await world(t);
  const frames = Buffer.concat([Buffer.alloc(300 * 300 * 3, 40), Buffer.alloc(300 * 300 * 3, 200)]);
  const anim = await sharp(frames, { raw: { width: 300, height: 600, channels: 3, pageHeight: 300 } }).webp({ loop: 0, delay: [100, 100] }).toBuffer();
  assert.equal((await sharp(anim, { animated: true }).metadata()).pages, 2, 'control: the fixture is animated');
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(anim)], { type: 'image/webp' }), 'a.webp');
  const url = (await w.bob.req('PUT', '/me/avatar', form)).json.user.avatarUrl as string;
  const got = await w.bob.req('GET', url);
  assert.equal(got.res.headers.get('content-type'), 'image/webp');
  const meta = await sharp(Buffer.from(await got.res.arrayBuffer()), { animated: true }).metadata();
  assert.deepEqual([meta.pages, meta.pageHeight, meta.delay], [2, 300, [100, 100]]);
  assert.equal(got.res.headers.get('cache-control'), 'private, no-cache');
});

test('a failure that is not a decode error is not remembered', async () => {
  const w = await world(t);
  const { url } = await upload(w.bob, 500);
  const id = url.split('/')[4]!;
  const cache = path.join(t.config.dataDir, 'cache');
  writeFileSync(cache, 'in the way');
  assert.equal(await avatarVariant(t.config, t.db, getFile(t.db, id)!), null, 'mkdir fails');
  rmSync(cache);
  assert.ok(await avatarVariant(t.config, t.db, getFile(t.db, id)!), 'the next request builds it');
});

test('the avatar lookup is served by indexes', async () => {
  const plan = (sql: string) => (t.db.prepare('EXPLAIN QUERY PLAN ' + sql).all('x') as { detail: string }[]).map((r) => r.detail).join(' ');
  assert.match(plan('SELECT 1 FROM users WHERE avatar_file_id = ?'), /idx_users_avatar_file/);
  assert.match(plan('SELECT 1 FROM workspaces WHERE avatar_file_id = ?'), /idx_workspaces_avatar_file/);
});
