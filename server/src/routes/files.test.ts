import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { linkFiles, unlinkFiles } from '../services/files.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function form(data: Buffer | string, name: string, type: string, workspaceId: number) {
  const f = new FormData();
  f.append('workspaceId', String(workspaceId));
  f.append('file', new Blob([typeof data === 'string' ? data : new Uint8Array(data)], { type }), name);
  return f;
}

test('upload stores the file with hash and image size; only the uploader reads it while unattached', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const up = await admin.req('POST', '/files', form(png(640, 480), 'shot.png', 'image/png', ws.id));
  assert.equal(up.status, 201);
  assert.equal(up.json.mime, 'image/png');
  assert.equal(up.json.width, 640);
  assert.equal(up.json.height, 480);
  assert.equal(up.json.size, 33);
  assert.match(up.json.url, /^\/api\/v1\/files\/[\w-]+\/shot\.png$/);
  const stored = t.db.prepare('SELECT path FROM files WHERE id = ?').get(up.json.fileId)!.path as string;
  assert.equal(stored, `files/${ws.id}/${up.json.fileId.slice(0, 2)}/${up.json.fileId}`);

  const got = await admin.req('GET', up.json.url);
  assert.equal(got.status, 200);
  assert.equal(got.res.headers.get('content-disposition'), "inline; filename*=UTF-8''shot.png");
  assert.deepEqual(Buffer.from(await got.res.arrayBuffer()), png(640, 480));

  assert.equal(got.res.headers.get('cache-control'), 'private, no-cache');
  const etag = got.res.headers.get('etag')!;
  assert.equal((await admin.req('GET', up.json.url, undefined, { 'if-none-match': etag })).status, 304);

  const { client: member } = await inviteUser(t, admin, ws.id, 'm@example.com');
  assert.equal((await member.req('GET', up.json.url)).status, 404);
  assert.equal((await member.req('GET', up.json.url, undefined, { 'if-none-match': etag })).status, 404);

  const other = (await admin.post('/workspaces', { name: 'Other' })).json.workspace;
  const { client: outsider } = await inviteUser(t, admin, other.id, 'o@example.com');
  assert.equal((await outsider.req('GET', up.json.url)).status, 404);
  assert.equal((await outsider.req('POST', '/files', form('x', 'a.txt', 'text/plain', ws.id))).status, 404);
  assert.equal((await t.client().req('GET', up.json.url)).status, 401);
});

test('html uploads are served as attachments, never inline', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const up = await admin.req('POST', '/files', form('<script>alert(1)</script>', 'x.html', 'text/html', ws.id));
  assert.equal(up.status, 201);
  const got = await admin.req('GET', up.json.url);
  assert.match(got.res.headers.get('content-disposition')!, /^attachment/);
  assert.equal(got.res.headers.get('content-type'), 'application/octet-stream');
});

test('uploads over the size limit are rejected', async () => {
  t.cleanup();
  t = makeTestApp({ maxUploadBytes: 10 });
  const { admin, workspace: ws } = await setupAdmin(t);
  const res = await admin.req('POST', '/files', form(Buffer.alloc(100), 'big.bin', 'application/octet-stream', ws.id));
  assert.equal(res.status, 413);
});

async function multipartStream(f: FormData) {
  const req = new Request('http://x/', { method: 'POST', body: f });
  const bytes = new Uint8Array(await req.arrayBuffer());
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i, i + 7));
      controller.close();
    },
  });
  return { body, contentType: req.headers.get('content-type')! };
}

async function sendStream(t: ReturnType<typeof makeTestApp>, cookie: string, method: string, url: string, f: FormData, extra: Record<string, string> = {}) {
  const { body, contentType } = await multipartStream(f);
  return t.app.request(url, {
    method,
    body,
    headers: { cookie, 'x-requested-with': 'hidoki', 'content-type': contentType, ...extra },
    duplex: 'half',
  } as RequestInit);
}

test('the size cap counts streamed bytes, not the declared Content-Length', async () => {
  t.cleanup();
  t = makeTestApp({ maxUploadBytes: 1000 });
  const { admin, workspace: ws } = await setupAdmin(t);
  const small = await sendStream(t, admin.cookie!, 'POST', '/api/v1/files', form(Buffer.alloc(500), 'ok.bin', 'application/octet-stream', ws.id));
  assert.equal(small.status, 201);
  const big = form(Buffer.alloc(10), 'small.bin', 'application/octet-stream', ws.id);
  big.append('padding', 'x'.repeat(200_000));
  assert.equal((await sendStream(t, admin.cookie!, 'POST', '/api/v1/files', big)).status, 413);
  const lying = await sendStream(t, admin.cookie!, 'POST', '/api/v1/files', big, { 'content-length': '100' });
  assert.equal(lying.status, 413);
  const avatar = new FormData();
  avatar.append('file', new Blob([new Uint8Array(6 * 1024 * 1024)], { type: 'image/png' }), 'a.png');
  assert.equal((await sendStream(t, admin.cookie!, 'PUT', '/api/v1/me/avatar', avatar)).status, 413);
  const empty = await t.app.request('/api/v1/files', { method: 'POST', headers: { cookie: admin.cookie!, 'x-requested-with': 'hidoki' } });
  assert.equal(empty.status, 400);
});

test('attached files are readable by whoever can see a live parent', async () => {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const { client: member, user: memberUser } = await inviteUser(t, admin, ws.id, 'm@example.com');
  const { client: guest, user: guestUser } = await inviteUser(t, admin, ws.id, 'g@example.com', 'GUEST');
  const priv = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Secret', public: false })).json.channel;
  const guestRoom = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Guests', public: false, userIds: [guestUser.id] })).json.channel;
  const open = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Open' })).json.channel;
  const insertThread = (id: number, channelId: number) => t.db.prepare(
    'INSERT INTO threads (id, workspace_id, channel_id, creator, title, posted_at, last_updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)',
  ).run(id, ws.id, channelId, adminUser.id, 't');
  insertThread(1, priv.id);
  insertThread(2, open.id);
  insertThread(3, guestRoom.id);

  const up = (await admin.req('POST', '/files', form('secret', 'plan.txt', 'text/plain', ws.id))).json;
  linkFiles(t.db, 'thread', 1, [up.fileId], adminUser.id);
  assert.equal((await admin.req('GET', up.url)).status, 200);
  assert.equal((await member.req('GET', up.url)).status, 404);
  assert.equal((await guest.req('GET', up.url)).status, 404);

  assert.throws(() => linkFiles(t.db, 'thread', 3, [up.fileId], guestUser.id), /Unknown file/);
  assert.throws(() => linkFiles(t.db, 'thread', 2, [up.fileId], memberUser.id), /Unknown file/);
  assert.equal((await guest.req('GET', up.url)).status, 404);

  linkFiles(t.db, 'thread', 2, [up.fileId], adminUser.id);
  assert.equal((await member.req('GET', up.url)).status, 200);
  assert.equal((await guest.req('GET', up.url)).status, 404);

  t.db.prepare('UPDATE threads SET deleted = 1 WHERE id = 2').run();
  assert.equal((await member.req('GET', up.url)).status, 404);
  unlinkFiles(t.db, 'thread', 1);
  assert.equal((await admin.req('GET', up.url)).status, 404);

  const mine = (await member.req('POST', '/files', form('hello', 'a.txt', 'text/plain', ws.id))).json;
  linkFiles(t.db, 'thread', 2, [mine.fileId], memberUser.id);
  t.db.prepare('UPDATE threads SET deleted = 0 WHERE id = 2').run();
  assert.equal((await admin.req('GET', mine.url)).status, 200);
});

test('an upload is bound to the workspaceId sent before the file, and nothing else', async () => {
  t.cleanup();
  t = makeTestApp({ workspaceQuotaBytes: 1000 });
  const { admin, workspace: full } = await setupAdmin(t);
  const roomy = (await admin.post('/workspaces', { name: 'Roomy' })).json.workspace;
  const first = new FormData();
  first.append('workspaceId', String(full.id));
  first.append('file', new Blob([new Uint8Array(900)]), 'a.bin');
  assert.equal((await admin.req('POST', '/files', first)).status, 201);

  const fileFirst = new FormData();
  fileFirst.append('file', new Blob(['x']), 'b.bin');
  fileFirst.append('workspaceId', String(roomy.id));
  const refused = await admin.req('POST', '/files', fileFirst);
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error.code, 'invalid_body');

  const switched = new FormData();
  switched.append('workspaceId', String(roomy.id));
  switched.append('file', new Blob(['y']), 'c.bin');
  switched.append('workspaceId', String(full.id));
  const up = await admin.req('POST', '/files', switched);
  assert.equal(up.status, 201);
  assert.equal(t.db.prepare('SELECT workspace_id AS w FROM files WHERE id = ?').get(up.json.fileId)!.w, roomy.id);

  const over = new FormData();
  over.append('workspaceId', String(full.id));
  over.append('file', new Blob([new Uint8Array(200)]), 'd.bin');
  assert.equal((await admin.req('POST', '/files', over)).status, 413);
});
