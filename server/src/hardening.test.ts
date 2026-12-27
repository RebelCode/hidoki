import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { Hono } from 'hono';
import * as crypto from './auth/crypto.ts';
import { BRAND } from './brand.ts';
import { all, one, run } from './db/db.ts';
import { loadTwistDump } from './importers/twist/load.ts';
import { PNG, sampleDump, writeDump } from './importers/twist/testdump.ts';
import * as ratelimit from './ratelimit.ts';
import { openDataDir } from './server.ts';
import { vapidKeys } from './services/push.ts';
import * as storedSecrets from './services/stored-secrets.ts';
import { open, seal } from './sync/twist/secrets.ts';
import { inviteUser, makeTestApp, setupAdmin, testConfig } from './testing.ts';
import * as upload from './upload.ts';

const KEY = 'q7Vd2xL9pR4mT8wZ1cB6nH3jK5fG0sYaEuIoXvNbMl=';
const OTHER_KEY = 'Zr4Kp9WmX2vB7nQ1tY6cH3jL8sD5fG0aEuIoNbVxMl=';
const PEER = { incoming: { socket: { remoteAddress: '127.0.0.1', remoteFamily: 'IPv4', remotePort: 40000 } } };
const DEVICE = `${BRAND.slug}_device`;
const any = (x: unknown) => x as any;

let t: ReturnType<typeof makeTestApp>;
afterEach(() => {
  t?.cleanup();
  t = undefined!;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const login = (email: string, password: string, ip: string, cookie?: string) => t.app.request('/api/v1/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-requested-with': BRAND.slug, 'x-forwarded-for': ip, ...(cookie ? { cookie } : {}) },
  body: JSON.stringify({ email, password }),
}, PEER);

async function holdHashSlots(): Promise<() => Promise<unknown>> {
  const n = crypto.SCRYPT.N;
  crypto.SCRYPT.N = 2 ** 17;
  const holders = [crypto.hashPassword('hold-1'), crypto.hashPassword('hold-2')];
  crypto.SCRYPT.N = n;
  return () => Promise.all(holders);
}

function form(data: Buffer | string, name: string, workspaceId: number) {
  const f = new FormData();
  f.append('workspaceId', String(workspaceId));
  f.append('file', new Blob([typeof data === 'string' ? data : new Uint8Array(data)], { type: 'application/octet-stream' }), name);
  return f;
}

const filesUnder = (dir: string): string[] => !existsSync(dir) ? [] : readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));

test('a sign-in that verified the old password before a reset landed gets no session', async () => {
  t = makeTestApp();
  const { user } = await setupAdmin(t);
  const resetHash = await crypto.hashPassword('the new password');
  const release = await holdHashSlots();
  const pending = t.client().post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
  await sleep(30);
  run(t.db, 'UPDATE users SET password_hash = ? WHERE id = ?', resetHash, user.id);
  run(t.db, 'DELETE FROM sessions WHERE user_id = ?', user.id);
  await release();
  const res = await pending;
  assert.equal(res.status, 401);
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM sessions WHERE user_id = ?', user.id)!.n, 0);
  assert.equal((await t.client().post('/auth/login', { email: 'admin@example.com', password: 'the new password' })).status, 200);
});

test('a device that signed in before skips the account backoff; unknown devices and per-IP limits still apply', async () => {
  t = makeTestApp({ trustProxy: 1 });
  const { user } = await setupAdmin(t);
  const first = await login('admin@example.com', 'correct horse', '10.0.5.1');
  assert.equal(first.status, 200);
  const set = first.headers.getSetCookie().find((c) => c.startsWith(`${DEVICE}=`))!;
  assert.match(set, /HttpOnly/i);
  assert.match(set, /Max-Age=7776000/);
  const device = set.split(';')[0]!;
  assert.ok(!device.slice(DEVICE.length + 1).startsWith(`${user.id}.`), 'the credential is random, not derived from the user id');
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM known_devices WHERE user_id = ?', user.id)!.n, 1);
  for (let i = 0; i < 6; i++) await login('admin@example.com', 'wrong-password', `10.0.6.${i}`);
  assert.equal((await login('admin@example.com', 'correct horse', '10.0.7.1')).status, 429, 'an unknown device waits out the backoff');
  assert.equal((await login('admin@example.com', 'correct horse', '10.0.7.2', `${device.slice(0, -4)}AAAA`)).status, 429, 'a forged cookie does not count');
  const known = await login('admin@example.com', 'correct horse', '10.0.7.3', device);
  assert.equal(known.status, 200, 'the known device gets in');
  const rotated = known.headers.getSetCookie().find((c) => c.startsWith(`${DEVICE}=`))!.split(';')[0]!;
  assert.notEqual(rotated, device, 'the device credential is replaced on each sign-in');
  assert.equal((await login('admin@example.com', 'correct horse', '10.0.7.4', device)).status, 429, 'the replaced credential no longer counts');
  for (let i = 0; i < 10; i++) await login('admin@example.com', 'wrong-password', '10.0.8.1', rotated);
  assert.equal((await login('admin@example.com', 'correct horse', '10.0.8.1', rotated)).status, 429, 'email+IP limit still applies');
});

test('password hashing keeps a bounded queue and drops requests that went away', async () => {
  const q = crypto.hashQueue;
  q.maxWaiting = 3;
  try {
    const release = await holdHashSlots();
    const runs = () => [...crypto.scryptWork.values()].reduce((a, b) => a + b, 0);
    const before = runs();
    const gone = new AbortController();
    const waiting = [crypto.hashPassword('w1'), crypto.hashPassword('gone', gone.signal), crypto.hashPassword('w2')];
    const s = performance.now();
    await assert.rejects(crypto.hashPassword('w3'), (e: any) => e.status === 503 && e.code === 'busy');
    assert.ok(performance.now() - s < 50, 'refused at once');
    gone.abort();
    await assert.rejects(waiting[1]!);
    assert.equal(q.waiting.length, 2);
    const late = crypto.hashPassword('w4');
    await Promise.all([release(), waiting[0], waiting[2], late]);
    assert.equal(runs() - before, 3, 'w1, w2 and w4 ran; the abandoned one never did');
  } finally {
    q.maxWaiting = 32;
  }
  t = makeTestApp();
  await setupAdmin(t);
  q.maxWaiting = 0;
  try {
    const release = await holdHashSlots();
    const res = await t.client().post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
    assert.equal(res.status, 503);
    await release();
  } finally {
    q.maxWaiting = 32;
  }
});

test('a failed sign-in costs the same for an unknown email, a current hash and an old-cost hash', async () => {
  t = makeTestApp({ trustProxy: 1 });
  const { admin, workspace: ws } = await setupAdmin(t);
  const { user: old } = await inviteUser(t, admin, ws.id, 'old@example.com').then(async (r) => ({ ...r, user: one<{ id: number }>(t.db, "SELECT id FROM users WHERE email = 'old@example.com'")! }));
  const n = crypto.SCRYPT.N;
  crypto.SCRYPT.N = 1024;
  run(t.db, 'UPDATE users SET password_hash = ? WHERE id = ?', await crypto.hashPassword('old password'), old.id);
  crypto.SCRYPT.N = n;
  const work = async (email: string, ip: string) => {
    const before = new Map(crypto.scryptWork);
    assert.equal((await login(email, 'wrong-password', ip)).status, 401);
    return [...crypto.scryptWork].flatMap(([k, v]) => Array(v - (before.get(k) ?? 0)).fill(k)).sort();
  };
  const unknown = await work('nobody@example.com', '10.2.0.1');
  assert.deepEqual(unknown, [`1024:8:1`, `${n}:8:1`].sort());
  assert.deepEqual(await work('admin@example.com', '10.2.0.2'), unknown);
  assert.deepEqual(await work('old@example.com', '10.2.0.3'), unknown);
});

test('rate-limit maps have a hard cap with least-recently-used eviction and prune on a timer; emails are capped at 254', async () => {
  let clock = 0;
  const now = () => clock;
  const r = new ratelimit.RateLimiter(10, 60_000, { now, maxEntries: 3 });
  for (const k of ['a', 'b', 'c', 'a']) r.hit('ns', k);
  assert.equal(r.hit('ns', 'd'), false, 'a full map of live windows refuses the new key instead of evicting one');
  assert.equal(r.hit('ns', 'a'), true, 'keys already tracked keep working');
  assert.equal(r.hit('other', 'd'), true, 'each namespace has its own cap');
  assert.deepEqual([...any(r).namespaces.get('ns').map.keys()].sort(), ['a', 'b', 'c']);
  clock = 61_000;
  assert.equal(r.hit('ns', 'e'), true);
  assert.deepEqual([...any(r).namespaces.get('ns').map.keys()], ['e'], 'expired windows go on the periodic sweep');
  const l = new ratelimit.LoginLimiter(10, 60_000, { now, maxEntries: 2 });
  l.begin('x')!.fail();
  const held = l.begin('y')!;
  assert.equal(l.begin('z'), null, 'entries still enforcing or in flight are never evicted');
  l.begin('x')!.release();
  const sprayer = new ratelimit.LoginLimiter(10, 60_000, { now, maxEntries: 3 });
  sprayer.begin('a|s', 's')!.fail();
  sprayer.begin('b|s', 's')!.fail();
  sprayer.begin('c|o', 'o')!.fail();
  assert.equal(sprayer.begin('d|s', 's'), null, 'a full map refuses the client that filled it');
  assert.ok(sprayer.begin('e|n', 'n'), 'and makes room for anyone else from that client\'s entries');
  assert.deepEqual([...sprayer.slots.keys()].sort(), ['b|s', 'c|o', 'e|n']);
  held.release();
  assert.ok(l.begin('z'), 'an idle entry makes room');
  assert.deepEqual([...l.slots.keys()].sort(), ['x', 'z']);
  const tb = new ratelimit.TokenBucket(5, 1, { now, maxEntries: 2 });
  for (const k of ['p', 'q', 'r']) tb.take(k);
  assert.equal(any(tb).buckets.map.size, 2);
  t = makeTestApp();
  await setupAdmin(t);
  const long = `${'a'.repeat(250)}@example.com`;
  assert.equal((await t.client().post('/auth/login', { email: long, password: 'x' })).status, 400);
  assert.equal((await t.client().post('/auth/password-reset', { email: long })).status, 400);
});

test('compat uploads stream through the same byte cap instead of being parsed whole', async () => {
  t = makeTestApp({ twistCompat: true, maxUploadBytes: 256 * 1024 });
  const { admin, workspace: ws } = await setupAdmin(t);
  const token = (await admin.post('/me/tokens', { name: 'bot' })).json.token as string;
  const boundary = 'b0undary';
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const chunk = new Uint8Array(64 * 1024).fill(7);
  const total = 8 * 1024 * 1024;
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled === 0) controller.enqueue(new Uint8Array(head));
      if (pulled >= total) return controller.close();
      controller.enqueue(chunk);
      pulled += chunk.length;
    },
  });
  const res = await t.app.request('/api/v3/attachments/upload', {
    method: 'POST', body, duplex: 'half',
    headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
  } as RequestInit);
  assert.equal(res.status, 413);
  assert.ok(pulled < 1024 * 1024, `read ${pulled} bytes of an 8 MB body`);
  const f = new FormData();
  f.append('file', new Blob(['hello']), 'a.txt');
  f.append('file_name', 'renamed.txt');
  const ok = await t.app.request('/api/v3/attachments/upload', { method: 'POST', body: f, headers: { authorization: `Bearer ${token}` } });
  assert.equal(ok.status, 200);
  const json = await ok.json() as { file_name: string; upload_state: string };
  assert.equal(json.file_name, 'renamed.txt');
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM files WHERE workspace_id = ?', ws.id)!.n, 1);
});

test('multipart transport padding after a boundary is bounded', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'pad-'));
  const app = new Hono();
  app.post('/', async (c) => {
    try {
      const f = await upload.readUpload(c, { maxBytes: 8 * 1024 * 1024, dataDir });
      await f.discard();
      return c.json(f.fields);
    } catch (err: any) {
      return c.json({ code: err.code }, err.status);
    }
  });
  const send = (pad: string) => app.request('/', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=B' },
    body: `--B${pad}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--B--\r\n`,
  });
  assert.deepEqual(await (await send('  \t ')).json(), { a: '1' });
  const res = await send(' '.repeat(64 * 1024));
  assert.equal(res.status, 400);
  assert.equal((await res.json() as { code: string }).code, 'invalid_body');
  rmSync(dataDir, { recursive: true, force: true });
});

test('opening the data directory, as the CLI does, leaves other processes\' uploads alone and reaps abandoned ones', () => {
  const config = testConfig();
  const tmp = path.join(config.dataDir, 'tmp');
  const mine = upload.uploadTempDir(config.dataDir);
  mkdirSync(mine, { recursive: true });
  writeFileSync(path.join(mine, 'in-progress'), 'x');
  const live = path.join(tmp, 'aaaaaaaaaaaaaaaaaaaaaaaa');
  mkdirSync(live, { recursive: true });
  writeFileSync(path.join(live, 'in-progress'), 'x');
  writeFileSync(path.join(live, '.owner'), '');
  const abandoned = path.join(tmp, 'bbbbbbbbbbbbbbbbbbbbbbbb');
  mkdirSync(abandoned, { recursive: true });
  writeFileSync(path.join(abandoned, 'left-over'), 'x');
  writeFileSync(path.join(abandoned, '.owner'), '');
  const old = new Date(Date.now() - 2 * 3600_000);
  utimesSync(path.join(abandoned, '.owner'), old, old);
  openDataDir(config).close();
  assert.ok(existsSync(path.join(mine, 'in-progress')), 'this process\'s upload survives');
  assert.ok(existsSync(path.join(live, 'in-progress')), 'a live process\'s upload survives');
  assert.ok(!existsSync(abandoned), 'a dead process\'s staging is removed');
  rmSync(config.dataDir, { recursive: true, force: true });
});

test('a stored file whose row fails to insert is removed from disk', async () => {
  t = makeTestApp();
  const { admin, workspace: ws } = await setupAdmin(t);
  t.db.exec("CREATE TRIGGER no_files BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'no'); END");
  assert.equal((await admin.req('POST', '/files', form('hello', 'a.txt', ws.id))).status, 500);
  assert.deepEqual(filesUnder(path.join(t.config.dataDir, 'files')), []);
});

test('imports count against the workspace storage quota', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'quota-'));
  t = makeTestApp();
  writeDump(path.join(root, 'dump'), sampleDump());
  const dataDir = path.join(root, 'data');
  await assert.rejects(
    loadTwistDump(t.db, { dumpDir: path.join(root, 'dump'), dataDir, publicUrl: 'http://localhost:8080', quotaBytes: PNG.length }),
    (e: any) => e.code === 'quota_exceeded',
  );
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM files')!.n, 1);
  assert.equal(filesUnder(path.join(dataDir, 'files')).length, 1);
  rmSync(root, { recursive: true, force: true });
});

test('replacing an avatar removes the old one, so avatars cannot pile up outside any quota', async () => {
  t = makeTestApp();
  const { admin } = await setupAdmin(t);
  const put = () => {
    const f = new FormData();
    f.append('file', new Blob([new Uint8Array(PNG)], { type: 'image/png' }), 'me.png');
    return admin.req('PUT', '/me/avatar', f);
  };
  for (let i = 0; i < 3; i++) assert.equal((await put()).status, 200);
  const rows = all<{ id: string; path: string }>(t.db, 'SELECT id, path FROM files WHERE workspace_id IS NULL');
  assert.equal(rows.length, 1);
  assert.equal(one<{ a: string }>(t.db, 'SELECT avatar_file_id AS a FROM users')!.a, rows[0]!.id);
  assert.deepEqual(filesUnder(path.join(t.config.dataDir, 'files')), [path.join(t.config.dataDir, rows[0]!.path)]);
});

test('removing an avatar clears it and deletes its file', async () => {
  t = makeTestApp();
  const { admin } = await setupAdmin(t);
  const f = new FormData();
  f.append('file', new Blob([new Uint8Array(PNG)], { type: 'image/png' }), 'me.png');
  assert.equal((await admin.req('PUT', '/me/avatar', f)).status, 200);
  assert.equal(filesUnder(path.join(t.config.dataDir, 'files')).length, 1);
  const res = await admin.req('DELETE', '/me/avatar');
  assert.equal(res.status, 200);
  assert.equal(one<{ a: string | null }>(t.db, 'SELECT avatar_file_id AS a FROM users')!.a, null);
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM files WHERE workspace_id IS NULL')!.n, 0);
  assert.equal(filesUnder(path.join(t.config.dataDir, 'files')).length, 0);
  assert.equal((await admin.req('DELETE', '/me/avatar')).status, 200, 'removing nothing is fine');
});

test('stored file ids are lowercase, so a case-insensitive filesystem cannot merge two of them', async () => {
  t = makeTestApp();
  const { admin } = await setupAdmin(t);
  const f = new FormData();
  f.append('file', new Blob([new Uint8Array(PNG)], { type: 'image/png' }), 'me.png');
  assert.equal((await admin.req('PUT', '/me/avatar', f)).status, 200);
  const row = one<{ id: string }>(t.db, 'SELECT id FROM files')!;
  assert.match(row.id, /^[0-9a-f]{36}$/);
});

test('a server refuses to start without the key that sealed its secrets instead of replacing them', () => {
  const config = testConfig({ secretKey: KEY });
  let db = openDataDir(config);
  const vapid = vapidKeys(db, config);
  const sealed = one<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'vapid_private_key'")!.value;
  assert.throws(() => vapidKeys(db, { ...config, secretKey: OTHER_KEY }), /can't be decrypted/);
  assert.equal(one<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'vapid_private_key'")!.value, sealed, 'the saved key is untouched');
  db.close();
  assert.throws(() => openDataDir({ ...config, secretKey: null }), /HIDOKI_SECRET_KEY is not set/);
  assert.throws(() => openDataDir({ ...config, secretKey: OTHER_KEY }), /can't be decrypted/);
  db = openDataDir({ ...config, secretKey: OTHER_KEY, secretKeyPrevious: KEY });
  assert.equal(vapidKeys(db, { ...config, secretKey: OTHER_KEY }).privateKey, vapid.privateKey, 'rotation through the previous key still works');
  db.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});

test('Twist tokens move to envelopes bound to their workspace and user', async () => {
  t = makeTestApp();
  const { workspace: ws, user } = await setupAdmin(t);
  const keys = { secretKey: KEY, secretKeyPrevious: null };
  run(t.db, 'INSERT INTO twist_sync (workspace_id, sync_token_enc, client_secret_enc, created_at, updated_at) VALUES (?, ?, ?, 0, 0)',
    ws.id, seal(keys, 'sync-token'), seal(keys, 'client-secret'));
  run(t.db, 'INSERT INTO twist_user_tokens (workspace_id, user_id, twist_user_id, access_token_enc, refresh_token_enc, created_at) VALUES (?, ?, 7, ?, ?, 0)',
    ws.id, user.id, seal(keys, 'access'), seal(keys, 'refresh'));
  assert.ok(storedSecrets.sealStoredSecrets(t.db, keys) >= 4);
  const s = one<{ sync_token_enc: string; client_secret_enc: string }>(t.db, 'SELECT sync_token_enc, client_secret_enc FROM twist_sync')!;
  const u = one<{ access_token_enc: string; refresh_token_enc: string }>(t.db, 'SELECT access_token_enc, refresh_token_enc FROM twist_user_tokens')!;
  for (const v of [s.sync_token_enc, s.client_secret_enc, u.access_token_enc, u.refresh_token_enc]) assert.match(v, /^v2:/);
  assert.equal(open(keys, s.sync_token_enc, storedSecrets.twistTokenAad(ws.id)), 'sync-token');
  assert.equal(open(keys, s.sync_token_enc, storedSecrets.twistTokenAad(ws.id + 1)), null, 'copied to another workspace it does not open');
  assert.equal(open(keys, s.sync_token_enc, storedSecrets.twistClientSecretAad(ws.id)), null, 'nor as another kind of secret');
  assert.equal(open(keys, u.access_token_enc, storedSecrets.twistUserTokenAad('access', ws.id, user.id)), 'access');
  assert.equal(open(keys, u.access_token_enc, storedSecrets.twistUserTokenAad('access', ws.id, user.id + 1)), null);
  assert.equal(open(keys, u.refresh_token_enc, storedSecrets.twistUserTokenAad('refresh', ws.id, user.id)), 'refresh');
  assert.equal(storedSecrets.sealStoredSecrets(t.db, keys), 0);
});

test('edits and reaction removals spend the posting budget; typing has its own budget across a user\'s sockets', async () => {
  t = makeTestApp();
  const { admin, workspace: ws } = await setupAdmin(t);
  const thread = (await admin.post(`/channels/${ws.defaultChannelId}/threads`, { title: 't', content: 'x' })).json.thread;
  any(t.deps.buckets).post = new ratelimit.TokenBucket(3, 0.0001);
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) statuses.push((await admin.req('PATCH', `/threads/${thread.id}`, { content: `edit ${i}` })).status);
  statuses.push((await admin.req('DELETE', '/reactions', { targetType: 'thread', targetId: thread.id, emoji: '👍' })).status);
  assert.deepEqual(statuses, [200, 200, 200, 429]);
  const hub = t.deps.hub;
  let fanouts = 0;
  hub.onTyping = () => void fanouts++;
  const sockets = [0, 1, 2].map(() => any({ userId: 1, tokenHash: null, alive: true }));
  for (let i = 0; i < 60; i++) hub.onMessage(sockets[i % 3], { type: 'typing', threadId: thread.id });
  assert.ok(fanouts <= 11, `${fanouts} typing fan-outs from 60 events`);
});

test('sessions can be listed and ended one at a time', async () => {
  t = makeTestApp();
  const { admin, workspace: ws } = await setupAdmin(t);
  const phone = t.client();
  assert.equal((await phone.req('POST', '/auth/login', { email: 'admin@example.com', password: 'correct horse' }, { 'user-agent': 'Phone' })).status, 200);
  const list = await admin.get('/me/sessions');
  assert.equal(list.status, 200);
  assert.equal(list.json.sessions.length, 2);
  assert.equal(list.json.sessions.filter((s: any) => s.current).length, 1);
  const other = list.json.sessions.find((s: any) => !s.current);
  assert.equal(other.userAgent, 'Phone');
  assert.ok(!JSON.stringify(list.json).includes(one<{ h: string }>(t.db, 'SELECT token_hash AS h FROM sessions LIMIT 1')!.h), 'no token hashes leave the server');
  const { client: bob } = await inviteUser(t, admin, ws.id, 'bob@example.com');
  assert.equal((await bob.del(`/me/sessions/${other.id}`)).status, 404, 'only your own sessions');
  assert.equal((await admin.del(`/me/sessions/${other.id}`)).status, 200);
  assert.equal((await phone.get('/auth/me')).status, 401);
  assert.equal((await admin.get('/auth/me')).status, 200);
  assert.equal((await admin.del(`/me/sessions/${other.id}`)).status, 404);
});

test('a 304 for a file carries the same sandbox headers as the file itself', async () => {
  t = makeTestApp();
  const { admin, workspace: ws } = await setupAdmin(t);
  const up = await admin.req('POST', '/files', form('<html><script>alert(1)</script>', 'x.html', ws.id));
  const url = new URL(up.json.url, 'http://localhost').pathname;
  const full = await admin.req('GET', url);
  const etag = full.res.headers.get('etag')!;
  const cached = await admin.req('GET', url, undefined, { 'if-none-match': etag });
  assert.equal(cached.status, 304);
  for (const h of ['content-security-policy', 'x-content-type-options']) assert.equal(cached.res.headers.get(h), full.res.headers.get(h), h);
  assert.match(cached.res.headers.get('content-security-policy')!, /sandbox/);
});
