import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const upload = async (admin: Awaited<ReturnType<typeof setupAdmin>>['admin'], ws: number, data: Buffer | string, name: string, type: string) => {
  const f = new FormData();
  f.append('workspaceId', String(ws));
  f.append('file', new Blob([typeof data === 'string' ? data : new Uint8Array(data)], { type }), name);
  const res = await admin.req('POST', '/files', f);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.fileId as string;
};
const refs = (t: ReturnType<typeof makeTestApp>, ws: number) =>
  all<{ file_id: string }>(t.db, "SELECT file_id FROM file_refs WHERE target_type = 'workspace' AND target_id = ?", ws).map((r) => r.file_id);

test('an admin sets, replaces and removes the team logo; only an image is accepted and the old logo is unlinked', async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const ws = workspace.id as number;
    const first = await upload(admin, ws, PIXEL, 'logo.png', 'image/png');
    const set = await admin.patch('/workspaces/' + ws, { avatarFileId: first });
    assert.equal(set.status, 200, JSON.stringify(set.json));
    assert.match(set.json.workspace.avatarUrl, new RegExp(first));
    assert.deepEqual(refs(t, ws), [first]);

    const text = await upload(admin, ws, 'not a picture', 'notes.txt', 'text/plain');
    const bad = await admin.patch('/workspaces/' + ws, { avatarFileId: text });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, 'not_an_image');
    assert.deepEqual(refs(t, ws), [first], 'the refused file was not linked and the logo is unchanged');

    const second = await upload(admin, ws, PIXEL, 'logo2.png', 'image/png');
    assert.equal((await admin.patch('/workspaces/' + ws, { avatarFileId: second })).status, 200);
    assert.deepEqual(refs(t, ws), [second], 'replacing unlinks the old logo');

    const removed = await admin.patch('/workspaces/' + ws, { avatarFileId: null });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.workspace.avatarUrl, null);
    assert.deepEqual(refs(t, ws), []);
  } finally {
    t.cleanup();
  }
});

test('a member cannot change the team logo', async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const { client } = await inviteUser(t, admin, workspace.id, 'm@example.com');
    assert.equal((await client.patch('/workspaces/' + workspace.id, { avatarFileId: null })).status, 403);
  } finally {
    t.cleanup();
  }
});
