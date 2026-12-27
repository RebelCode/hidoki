import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import sharp from 'sharp';
import { all, one, run } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

type W = Awaited<ReturnType<typeof world>>;
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function upload(client: W['admin'], ws: number, data: Buffer | string, name: string, type: string) {
  const f = new FormData();
  f.append('workspaceId', String(ws));
  f.append('file', new Blob([typeof data === 'string' ? data : new Uint8Array(data)], { type }), name);
  const res = await client.req('POST', '/files', f);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.fileId as string;
}
const refs = (ws: number) =>
  all<{ file_id: string }>(t.db, "SELECT file_id FROM file_refs WHERE target_type = 'workspace' AND target_id = ? ORDER BY file_id", ws).map((r) => r.file_id);

test('an admin sets, replaces and removes a channel logo; the old file is unlinked and members see it', async () => {
  const w = await world(t);
  const first = await upload(w.admin, w.ws, PIXEL, 'logo.png', 'image/png');
  const set = await w.admin.patch(`/channels/${w.pub}`, { logoFileId: first });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  assert.equal(set.json.channel.logoUrl, `/api/v1/files/${first}/avatar?w=192`);
  assert.deepEqual(refs(w.ws), [first]);
  const seen = await w.bob.get(`/channels/${w.pub}`);
  assert.equal(seen.json.channel.logoUrl, set.json.channel.logoUrl, 'a member sees the logo');
  assert.equal((await w.bob.req('GET', seen.json.channel.logoUrl)).status, 200, 'and can load it');

  const second = await upload(w.admin, w.ws, PIXEL, 'logo2.png', 'image/png');
  assert.equal((await w.admin.patch(`/channels/${w.pub}`, { logoFileId: second })).status, 200);
  assert.deepEqual(refs(w.ws), [second], 'replacing unlinks the old logo');

  const removed = await w.admin.patch(`/channels/${w.pub}`, { logoFileId: null });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.channel.logoUrl, null);
  assert.deepEqual(refs(w.ws), []);
  const audit = all<{ changed_fields: string }>(t.db, "SELECT changed_fields FROM audit_log WHERE operation_id = 'updateChannel' ORDER BY id");
  assert.deepEqual(JSON.parse(audit.at(-1)!.changed_fields).map((c: { field: string }) => c.field), ['logoFileId']);
});

test('only an image under 4 MB is accepted, and a member gets 403', async () => {
  const w = await world(t);
  const text = await upload(w.admin, w.ws, 'not a picture', 'notes.txt', 'text/plain');
  const bad = await w.admin.patch(`/channels/${w.pub}`, { logoFileId: text });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'not_an_image');
  assert.deepEqual(refs(w.ws), [], 'the refused file was not linked');

  const big = await upload(w.admin, w.ws, Buffer.concat([PIXEL, Buffer.alloc(4 * 1024 * 1024)]), 'big.png', 'image/png');
  const huge = await w.admin.patch(`/channels/${w.pub}`, { logoFileId: big });
  assert.equal(huge.status, 413);
  assert.equal(huge.json.error.code, 'too_large');
  assert.equal(one<{ logo_file_id: string | null }>(t.db, 'SELECT logo_file_id FROM channels WHERE id = ?', w.pub)!.logo_file_id, null);

  const mine = await upload(w.bob, w.ws, PIXEL, 'logo.png', 'image/png');
  const denied = await w.bob.patch(`/channels/${w.pub}`, { logoFileId: mine });
  assert.equal(denied.status, 403);
  assert.equal((await w.bob.patch(`/channels/${w.pub}`, { logoFileId: null })).status, 403);
  assert.equal((await w.bob.patch(`/channels/${w.pub}`, { name: 'Dev team' })).status, 200, 'a member still edits the rest');
});

test('create does not take a logo', async () => {
  const w = await world(t);
  const file = await upload(w.admin, w.ws, PIXEL, 'logo.png', 'image/png');
  const res = await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Alerts', logoFileId: file });
  assert.equal(res.status, 201);
  assert.equal(res.json.channel.logoUrl, null);
  assert.deepEqual(refs(w.ws), []);
});

test('a file shared by the workspace logo and a channel logo stays linked until neither uses it', async () => {
  const w = await world(t);
  const file = await upload(w.admin, w.ws, PIXEL, 'logo.png', 'image/png');
  assert.equal((await w.admin.patch(`/workspaces/${w.ws}`, { avatarFileId: file })).status, 200);
  assert.equal((await w.admin.patch(`/channels/${w.pub}`, { logoFileId: file })).status, 200);
  assert.equal((await w.admin.patch(`/channels/${w.priv}`, { logoFileId: file })).status, 200);

  assert.equal((await w.admin.patch(`/channels/${w.pub}`, { logoFileId: null })).status, 200);
  assert.deepEqual(refs(w.ws), [file], 'the workspace and the other channel still use it');
  assert.equal((await w.admin.patch(`/workspaces/${w.ws}`, { avatarFileId: null })).status, 200);
  assert.deepEqual(refs(w.ws), [file], 'the other channel still uses it');
  assert.equal((await w.bob.req('GET', `/files/${file}/avatar?w=192`)).status, 200, 'so members can still load it');
  assert.equal((await w.admin.del(`/channels/${w.priv}`)).status, 200);
  assert.deepEqual(refs(w.ws), [], 'deleting the last channel that used it unlinks it');
});

test('a channel logo gets the 192px copy, and deleting the workspace removes the file', async () => {
  const w = await world(t);
  const img = await sharp({ create: { width: 500, height: 300, channels: 3, background: '#36c' } }).png().toBuffer();
  const file = await upload(w.admin, w.ws, img, 'logo.png', 'image/png');
  const set = await w.admin.patch(`/channels/${w.pub}`, { logoFileId: file });
  const small = await w.bob.req('GET', set.json.channel.logoUrl);
  assert.equal(small.status, 200);
  assert.equal(small.res.headers.get('content-type'), 'image/webp');
  const meta = await sharp(Buffer.from(await small.res.arrayBuffer())).metadata();
  assert.deepEqual([meta.width, meta.height], [192, 192]);

  const { path: rel } = one<{ path: string }>(t.db, 'SELECT path FROM files WHERE id = ?', file)!;
  assert.ok(existsSync(path.join(t.config.dataDir, rel)), 'control: the file is on disk');
  const del = await w.admin.post(`/workspaces/${w.ws}/delete`, { password: 'correct horse' });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal(existsSync(path.join(t.config.dataDir, rel)), false);
  assert.equal(one(t.db, 'SELECT 1 FROM files WHERE id = ?', file), undefined);
});

test('a new GIF logo is refused for a channel and the workspace; one set before keeps working', async () => {
  const w = await world(t);
  const bytes = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32)]);
  const gif = await upload(w.admin, w.ws, bytes, 'logo.gif', 'image/gif');
  assert.equal(one<{ mime: string }>(t.db, 'SELECT mime FROM files WHERE id = ?', gif)!.mime, 'image/gif', 'control: stored as a GIF');
  for (const res of [await w.admin.patch('/channels/' + w.pub, { logoFileId: gif }), await w.admin.patch('/workspaces/' + w.ws, { avatarFileId: gif })]) {
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'not_an_image');
  }
  assert.deepEqual(refs(w.ws), [], 'the refused file was not linked');

  // Set before GIFs were refused: saving the settings again with the same file is fine.
  run(t.db, 'UPDATE channels SET logo_file_id = ? WHERE id = ?', gif, w.pub);
  run(t.db, 'UPDATE workspaces SET avatar_file_id = ? WHERE id = ?', gif, w.ws);
  assert.equal((await w.admin.patch('/channels/' + w.pub, { name: 'Renamed', logoFileId: gif })).status, 200);
  assert.equal((await w.admin.patch('/workspaces/' + w.ws, { name: 'Renamed', avatarFileId: gif })).status, 200);
});
