import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { hashPassword } from '../auth/crypto.ts';
import { one, run } from '../db/db.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { PNG, sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { getFile } from '../services/files.ts';
import { claimPlaceholder } from '../services/users.ts';
import { addWorkspaceMember } from '../services/workspaces.ts';
import { inviteUser, makeTestApp, setupAdmin, type Client } from '../testing.ts';

const FACE = 'https://cdn.example.com/bob.png';
const SECRET = 'https://files.example.com/secret.png';
const LOGO = 'https://cdn.example.com/ws.png';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const status = async (client: Client, url: string) => (await client.get(url)).status;
const avatarOf = (id: number) => one<{ a: string | null }>(t.db, 'SELECT avatar_file_id AS a FROM users WHERE id = ?', id)!.a;

function png(fields: Record<string, string> = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([new Uint8Array(PNG)], { type: 'image/png' }), 'me.png');
  return form;
}

// Bob was imported into `from` with his Twist photo, which also hangs on a thread in a private
// channel there, then joined `ws`. Vera is only in `ws`, Stan only in a third workspace.
async function setup() {
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const dump = sampleDump();
  dump.users.find((u) => u.id === 502)!.avatar_urls = { s640: FACE };
  const image = (url: string) => ({ attachment_id: url, url, url_type: 'image', upload_state: 'uploaded', underlying_type: 'image/png', file_name: 'x.png', title: 'x.png' });
  dump.threads[701]![0]!.attachments = [image(FACE), image(SECRET)];
  for (const url of [FACE, SECRET, LOGO]) dump.files[url] = { path: 'files/' + path.basename(url), size: PNG.length, mime: 'image/png', fileName: path.basename(url) };
  const dumpDir = mkdtempSync(path.join(t.config.dataDir, 'dump-'));
  writeDump(dumpDir, dump);
  const from = (await loadTwistDump(t.db, { dumpDir, dataDir: t.config.dataDir, publicUrl: t.config.publicUrl })).workspaceId;
  assert.notEqual(from, ws);

  const bob = one<{ id: number }>(t.db, "SELECT local_id AS id FROM import_id_map WHERE kind = 'user' AND workspace_id = ? AND source_id = 502", from)!.id;
  run(t.db, 'UPDATE users SET claim_legacy = 1 WHERE id = ?', bob);
  claimPlaceholder(t.db, bob, null);
  run(t.db, 'UPDATE users SET password_hash = ?, pending = 0 WHERE id = ?', await hashPassword('bobs own password'), bob);
  addWorkspaceMember(t.db, ws, bob, 'USER');
  const bobClient = t.client();
  assert.equal((await bobClient.post('/auth/login', { email: 'bob@example.com', password: 'bobs own password' })).status, 200);

  const vera = await inviteUser(t, admin, ws, 'vera@example.com');
  const third = (await admin.post('/workspaces', { name: 'Third' })).json.workspace.id as number;
  const stan = await inviteUser(t, admin, third, 'stan@example.com');
  const file = (name: string) => one<{ id: string }>(t.db, 'SELECT id FROM files WHERE workspace_id = ? AND file_name = ?', from, name)!.id;
  return { ws, from, third, admin, bob: { id: bob, client: bobClient }, vera, stan, file };
}

async function shownAvatar(client: Client, ws: number, userId: number): Promise<string> {
  const res = await client.get(`/workspaces/${ws}/users`);
  const list = (res.json.users ?? res.json.data) as { id: number; avatarUrl: string | null }[];
  const url = list.find((u) => u.id === userId)?.avatarUrl;
  assert.ok(url, 'the people list gives an avatar URL');
  return url;
}

test('someone in only one of a person\'s workspaces can load the photo another workspace imported', async () => {
  const s = await setup();
  const id = avatarOf(s.bob.id)!;
  assert.equal(getFile(t.db, id)!.workspace_id, s.from, 'control: the import stored it under its own workspace');
  const url = await shownAvatar(s.vera.client, s.ws, s.bob.id);
  const got = await s.vera.client.get(url);
  assert.equal(got.status, 200);
  assert.deepEqual(Buffer.from(await got.res.arrayBuffer()), PNG);
  assert.equal(await status(s.bob.client, url), 200);
  assert.equal(await status(s.stan.client, url), 404, 'no workspace in common');
  assert.equal(await status(s.stan.client, `/files/${id}`), 404);
  assert.equal(await status(t.client(), url), 401);
});

test('an uploaded photo loads in every workspace, and the imported one it replaced closes', async () => {
  const s = await setup();
  const old = avatarOf(s.bob.id)!;
  assert.equal(await status(s.vera.client, `/files/${old}/avatar`), 200, 'control: open while it is the avatar');
  assert.equal((await s.bob.client.req('PUT', '/me/avatar', png())).status, 200);
  const url = await shownAvatar(s.vera.client, s.ws, s.bob.id);
  assert.ok(!url.includes(old));
  assert.equal(await status(s.vera.client, url), 200);
  for (const name of ['avatar', 'avatar?w=192', 'bob.png', 'x']) assert.equal(await status(s.vera.client, `/files/${old}/${name}`), 404, name);
  assert.equal(await status(s.vera.client, `/files/${old}`), 404);
  assert.ok(getFile(t.db, old), 'control: the old file is still stored');
});

test('leaving the shared workspace closes the photo, whichever of the two leaves', async () => {
  const s = await setup();
  const url = `/files/${avatarOf(s.bob.id)!}/avatar`;
  const { client: wes, user: wesUser } = await inviteUser(t, s.admin, s.ws, 'wes@example.com');
  assert.equal(await status(wes, url), 200);
  assert.equal((await s.admin.del(`/workspaces/${s.ws}/users/${wesUser.id}`)).status, 200);
  assert.equal(await status(wes, url), 404, 'the viewer was removed');

  addWorkspaceMember(t.db, s.from, s.stan.user.id, 'USER');
  assert.equal(await status(s.vera.client, url), 200);
  assert.equal((await s.admin.del(`/workspaces/${s.ws}/users/${s.bob.id}`)).status, 200);
  assert.equal(await status(s.vera.client, url), 404, 'the person was removed');
  assert.equal(await status(s.stan.client, url), 200, 'members of the workspace it was imported into keep it');
});

test('having left the importing workspace does not hide a photo from the workspaces someone is still in', async () => {
  const s = await setup();
  run(t.db, 'UPDATE workspace_users SET removed = 1 WHERE workspace_id = ? AND user_id = ?', s.from, s.bob.id);
  assert.equal(await status(s.vera.client, await shownAvatar(s.vera.client, s.ws, s.bob.id)), 200);
});

test('no other file of the importing workspace opens, even one an avatar is pointed at', async () => {
  const s = await setup();
  const logo = one<{ a: string }>(t.db, 'SELECT avatar_file_id AS a FROM workspaces WHERE id = ?', s.from)!.a;
  const files = { secret: s.file('secret.png'), attachment: s.file('a.png'), logo, coworker: s.file('ada.png') };
  for (const [what, id] of Object.entries(files)) {
    for (const url of [`/files/${id}`, `/files/${id}/avatar`, `/files/${id}/avatar?w=192`]) assert.equal(await status(s.vera.client, url), 404, `${what} ${url}`);
  }

  // No route or import can do this: each one opens the file to its whole workspace first.
  run(t.db, 'UPDATE users SET avatar_file_id = ? WHERE id = ?', files.secret, s.bob.id);
  assert.equal(await status(s.vera.client, `/files/${files.secret}/avatar`), 404);
});

test("a photo that can be loaded still can't be attached in another workspace", async () => {
  const s = await setup();
  const id = avatarOf(s.bob.id)!;
  assert.equal(await status(s.vera.client, `/files/${id}/avatar`), 200);
  const channel = one<{ id: number }>(t.db, 'SELECT default_channel_id AS id FROM workspaces WHERE id = ?', s.ws)!.id;
  const res = await s.vera.client.post(`/channels/${channel}/threads`, { title: 'Hi', content: 'x', attachments: [{ fileId: id }] });
  assert.equal(res.json.error?.code, 'invalid_attachment', JSON.stringify(res.json));
});

test("an agent's avatar stays inside its workspace", async () => {
  const s = await setup();
  const up = await s.admin.req('POST', '/files', png({ workspaceId: String(s.ws) }));
  const made = await s.admin.post(`/workspaces/${s.ws}/agents`, { name: 'Docs Bot', avatarFileId: up.json.fileId });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const url = `/files/${up.json.fileId}/avatar`;
  assert.equal(await status(s.vera.client, url), 200);
  assert.equal(await status(s.stan.client, url), 404);
});
