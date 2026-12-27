import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { createApp } from './app.ts';
import * as crypto from './auth/crypto.ts';
import { BRAND } from './brand.ts';
import { loadConfig } from './config.ts';
import { rateKey } from './http.ts';
import * as ratelimit from './ratelimit.ts';
import { all, getSetting, one, run } from './db/db.ts';
import { loadTwistDump } from './importers/twist/load.ts';
import { sampleDump, writeDump } from './importers/twist/testdump.ts';
import { openDataDir } from './server.ts';
import { twistSyncAad, twistTokenAad, VAPID_AAD } from './services/stored-secrets.ts';
import { open, seal } from './sync/twist/secrets.ts';
import { makeTestApp, setupAdmin, testConfig } from './testing.ts';

const KEY = 'q7Vd2xL9pR4mT8wZ1cB6nH3jK5fG0sYaEuIoXvNbMl=';
const HEX = '3f9c2a7be41d8065c7a9f2e3b6d4018a';
const OTHER_HEX = 'b81e4c0d93a7f2651e0c8d4b7a39f6e2';

function quietly<T>(fn: () => T): { value: T; warnings: string } {
  const warn = console.warn;
  let warnings = '';
  console.warn = (...args: unknown[]) => void (warnings += args.join(' ') + '\n');
  try {
    return { value: fn(), warnings };
  } finally {
    console.warn = warn;
  }
}

let t: ReturnType<typeof makeTestApp>;
afterEach(() => {
  t?.cleanup();
  t = undefined!;
});

const filesUnder = (dir: string): string[] => !existsSync(dir) ? [] : readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));

test('two imports racing on the same attachments never leave a committed row without its file', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'race-'));
  t = makeTestApp();
  writeDump(path.join(root, 'dump'), sampleDump());
  const dataDir = path.join(root, 'data');
  const load = () => loadTwistDump(t.db, { dumpDir: path.join(root, 'dump'), dataDir, publicUrl: 'http://localhost:8080' });
  const results = await Promise.allSettled([load(), load()]);
  const rows = all<{ path: string }>(t.db, 'SELECT path FROM files');
  assert.ok(rows.length >= 1, 'the dump has attachments');
  for (const r of rows) assert.ok(existsSync(path.join(dataDir, r.path)), `${r.path} is on disk (${results.map((x) => x.status).join(', ')})`);
  assert.deepEqual(filesUnder(path.join(dataDir, 'files')).sort(), rows.map((r) => path.join(dataDir, r.path)).sort(), 'no staged copies left behind');
  rmSync(root, { recursive: true, force: true });
});

test('a key the old length rule accepted still opens the data it encrypted; a new or rotated-to key must be strong', () => {
  assert.equal(loadConfig({ HIDOKI_SECRET_KEY: HEX }).secretKey, HEX);
  const fresh = testConfig({ secretKey: HEX });
  assert.throws(() => openDataDir(fresh), /32 random bytes/, 'a weak key on an empty secrets store');
  rmSync(fresh.dataDir, { recursive: true, force: true });

  const config = testConfig({ secretKey: null });
  let db = openDataDir(config);
  run(db, "INSERT INTO settings (key, value) VALUES ('vapid_public_key', 'pub'), ('vapid_private_key', ?)", seal({ secretKey: HEX }, 'private'));
  db.close();
  const started = quietly(() => openDataDir({ ...config, secretKey: HEX }));
  db = started.value;
  assert.match(started.warnings, /rotat/i);
  const stored = getSetting(db, 'vapid_private_key')!;
  assert.match(stored, /^v2:/, 'resealed with its row binding');
  assert.equal(open({ secretKey: HEX }, stored, VAPID_AAD), 'private');
  db.close();

  assert.throws(() => openDataDir({ ...config, secretKey: OTHER_HEX, secretKeyPrevious: HEX }), /32 random bytes/, 'rotating to a weak key');
  db = openDataDir({ ...config, secretKey: KEY, secretKeyPrevious: HEX });
  assert.equal(open({ secretKey: KEY }, getSetting(db, 'vapid_private_key'), VAPID_AAD), 'private');
  db.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});

const PEER = { incoming: { socket: { remoteAddress: '127.0.0.1', remoteFamily: 'IPv4', remotePort: 40000 } } };
const DEVICE = `${BRAND.slug}_device`;
type App = { request: (input: string, init: RequestInit, env: unknown) => Response | Promise<Response> };
const signIn = (app: App, password: string, ip: string, cookie?: string, email = 'admin@example.com') => app.request('/api/v1/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-requested-with': BRAND.slug, 'x-forwarded-for': ip, ...(cookie ? { cookie } : {}) },
  body: JSON.stringify({ email, password }),
}, PEER);
const cookieFrom = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0];
const lockOut = async (app: App) => {
  for (let i = 0; i < 5; i++) assert.equal((await signIn(app, 'wrong-password', `10.3.0.${i}`)).status, 401);
};

test('the sign-in backoff is kept in the database under keyed email hashes, for unknown emails too, and survives a restart', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  await lockOut(t.app);
  const restarted = createApp({ db: t.db, config: t.config, hub: t.deps.hub, mailer: t.deps.mailer }).app;
  assert.equal((await signIn(restarted, 'correct horse', '10.3.1.1')).status, 429, 'a restart does not reset the backoff');
  for (let i = 0; i < 20; i++) await signIn(t.app, 'wrong-password', `10.3.2.${i}`, undefined, `nobody${i % 3}@example.com`);
  const rows = all<{ email_hash: string }>(t.db, 'SELECT email_hash FROM login_backoff').map((r) => r.email_hash).sort();
  const key = (e: string) => t.deps.login.backoff.key(e);
  assert.deepEqual(rows, ['admin@example.com', 'nobody0@example.com', 'nobody1@example.com', 'nobody2@example.com'].map(key).sort());
});

test('sign-ins refused while the hash queue is full count as no failed password anywhere', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  const q = crypto.hashQueue;
  q.maxWaiting = 0;
  const n = crypto.SCRYPT.N;
  crypto.SCRYPT.N = 2 ** 17;
  const holders = [crypto.hashPassword('hold-1'), crypto.hashPassword('hold-2')];
  crypto.SCRYPT.N = n;
  try {
    for (let i = 0; i < 12; i++) assert.equal((await signIn(t.app, 'correct horse', '10.4.0.1')).status, 503);
  } finally {
    q.maxWaiting = 32;
    await Promise.all(holders);
  }
  assert.equal((await signIn(t.app, 'correct horse', '10.4.0.1')).status, 200);
  assert.equal(one(t.db, 'SELECT 1 FROM login_backoff'), undefined);
});

test('a verification takes one queue admission for its whole fixed schedule of hashes', async () => {
  const n = crypto.SCRYPT.N;
  crypto.SCRYPT.N = 1024;
  const legacy = await crypto.hashPassword('old password');
  crypto.SCRYPT.N = n;
  const pad = () => [{ N: 1024, r: 8, p: 1 }];
  for (const stored of [legacy, null]) {
    const before = crypto.hashQueue.admitted;
    assert.equal(await crypto.verifyPassword('wrong', stored, { pad }), false);
    assert.equal(crypto.hashQueue.admitted - before, 1, String(stored));
  }
  assert.equal(await crypto.verifyPassword('old password', legacy, { pad }), true);
});

test('a known-device credential is random, ends with its session or a credential change, and a reset gets a locked-out user back in', async () => {
  t = makeTestApp({ trustProxy: 1 });
  const { admin } = await setupAdmin(t);
  const first = await signIn(t.app, 'correct horse', '10.5.0.1');
  const session = cookieFrom(first, `${BRAND.slug}_session`)!;
  const device = cookieFrom(first, DEVICE)!;
  assert.equal((await t.app.request('/api/v1/auth/logout', { method: 'POST', headers: { cookie: session, 'x-requested-with': BRAND.slug } })).status, 200);
  await lockOut(t.app);
  assert.equal((await signIn(t.app, 'correct horse', '10.5.0.2', device)).status, 429, 'a copied cookie stops working after sign-out');
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM known_devices')!.n, 0);

  run(t.db, 'DELETE FROM login_backoff');
  const phone = await signIn(t.app, 'correct horse', '10.5.1.1');
  const phoneDevice = cookieFrom(phone, DEVICE)!;
  assert.equal((await admin.post('/me/password', { currentPassword: 'correct horse', newPassword: 'battery staple' })).status, 200);
  for (let i = 0; i < 5; i++) await signIn(t.app, 'wrong-password', `10.5.2.${i}`);
  assert.equal((await signIn(t.app, 'battery staple', '10.5.1.2', phoneDevice)).status, 429, 'a password change ends other devices');

  run(t.db, 'DELETE FROM login_backoff');
  const laptop = await signIn(t.app, 'battery staple', '10.5.3.1');
  const laptopDevice = cookieFrom(laptop, DEVICE)!;
  const list = await admin.get('/me/sessions');
  const other = list.json.sessions.find((s: any) => !s.current);
  assert.equal((await admin.del(`/me/sessions/${other.id}`)).status, 200);
  for (let i = 0; i < 5; i++) await signIn(t.app, 'wrong-password', `10.5.4.${i}`);
  assert.equal((await signIn(t.app, 'battery staple', '10.5.3.2', laptopDevice)).status, 429, 'ending a session ends its device');

  const locked = await signIn(t.app, 'battery staple', '10.5.5.1');
  assert.equal(locked.status, 429);
  assert.match(((await locked.json()) as { error: { message: string } }).error.message, /reset your password/);
  t.deps.mailer = { enabled: true, send: async (m) => void sent.push(m.text) };
  const sent: string[] = [];
  assert.equal((await t.client().post('/auth/password-reset', { email: 'admin@example.com' })).status, 200);
  await new Promise((r) => setTimeout(r, 10));
  const token = /\/reset\/([\w-]+)/.exec(sent[0]!)![1]!;
  assert.equal((await t.client().post('/auth/password-reset/confirm', { token, password: 'fresh password' })).status, 200);
  assert.equal((await signIn(t.app, 'fresh password', '10.5.5.2')).status, 200, 'the emailed reset is the verified way back in');
});

test('only listed proxies may pick the client IP, and equal addresses share one limiter key however they are spelled', async () => {
  t = makeTestApp({ trustProxy: 1, trustedProxies: ['127.0.0.1'] });
  await setupAdmin(t);
  const from = (peer: string, xff: string, i: number) => t.app.request('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': BRAND.slug, 'x-forwarded-for': xff },
    body: JSON.stringify({ email: `u${i}@example.com`, password: 'wrong-password' }),
  }, { incoming: { socket: { remoteAddress: peer, remoteFamily: 'IPv4', remotePort: 40000 } } });
  const lan: number[] = [];
  for (let i = 0; i < 12; i++) lan.push((await from('10.9.9.9', `203.0.113.${i}`, i)).status);
  assert.equal(lan[10], 429, 'a LAN peer that is not a listed proxy is counted by its own address');
  const spellings = ['2001:db8::7', '2001:DB8:0:0:0:0:0:7', '2001:0db8::0:7'];
  const v6: number[] = [];
  for (let i = 0; i < 12; i++) v6.push((await from('127.0.0.1', spellings[i % 3]!, i + 20)).status);
  assert.equal(v6[10], 429, 'one IPv6 address written three ways is one key');
  assert.throws(() => loadConfig({ HIDOKI_TRUST_PROXY: '1' }), /HIDOKI_TRUSTED_PROXIES/);
  assert.throws(() => loadConfig({ HIDOKI_TRUST_PROXY: '1', HIDOKI_TRUSTED_PROXIES: '10.0.0.0/33' }), /not an IP address/);
  assert.deepEqual(loadConfig({ HIDOKI_TRUST_PROXY: '1', HIDOKI_TRUSTED_PROXIES: '172.30.0.0/24, ::1' }).trustedProxies, ['172.30.0.0/24', '::1']);
});

test('another container\'s staged upload survives while its owner keeps it fresh, whatever its PID or age', () => {
  const config = testConfig();
  const other = path.join(config.dataDir, 'tmp', `${process.pid}-abcdef`);
  mkdirSync(other, { recursive: true });
  writeFileSync(path.join(other, 'in-progress'), 'x');
  writeFileSync(path.join(other, '.owner'), '');
  const day = new Date(Date.now() - 25 * 3600_000);
  utimesSync(other, day, day);
  openDataDir(config).close();
  assert.ok(existsSync(path.join(other, 'in-progress')));
  rmSync(config.dataDir, { recursive: true, force: true });
});

test('rotation re-seals the Twist tokens kept inside the webhook cleanup list, and startup refuses one it cannot open', () => {
  const OLD = KEY;
  const NEW = 'Zr4Kp9WmX2vB7nQ1tY6cH3jL8sD5fG0aEuIoNbVxMl=';
  const config = testConfig({ secretKey: OLD });
  let db = openDataDir(config);
  run(db, "INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Acme', 0)");
  const list = (key: string) => JSON.stringify([{ url: 'https://hooks.example.com/a', token: seal({ secretKey: key }, 'old-token', twistTokenAad(1)) }]);
  run(db, 'INSERT INTO twist_sync (workspace_id, hooks_cleanup, created_at, updated_at) VALUES (1, ?, 0, 0)', seal({ secretKey: OLD }, list(OLD), twistSyncAad('hooks_cleanup', 1)));
  db.close();
  db = openDataDir({ ...config, secretKey: NEW, secretKeyPrevious: OLD });
  db.close();
  db = openDataDir({ ...config, secretKey: NEW });
  const outer = open({ secretKey: NEW }, one<{ c: string }>(db, 'SELECT hooks_cleanup AS c FROM twist_sync')!.c, twistSyncAad('hooks_cleanup', 1))!;
  const [entry] = JSON.parse(outer) as { token: string }[];
  assert.equal(open({ secretKey: NEW }, entry!.token, twistTokenAad(1)), 'old-token', 'the nested token moved to the new key');
  run(db, 'UPDATE twist_sync SET hooks_cleanup = ?', seal({ secretKey: NEW }, list(OLD), twistSyncAad('hooks_cleanup', 1)));
  db.close();
  assert.throws(() => openDataDir({ ...config, secretKey: NEW }), /can't be decrypted/, 'a nested token only the old key opens blocks startup');
  rmSync(config.dataDir, { recursive: true, force: true });
});

test('deleting threads, comments and messages spends the posting budget', async () => {
  t = makeTestApp();
  const { admin, workspace: ws } = await setupAdmin(t);
  const threads = [];
  for (let i = 0; i < 4; i++) threads.push((await admin.post(`/channels/${ws.defaultChannelId}/threads`, { title: `t${i}`, content: 'x' })).json.thread);
  const comment = (await admin.post(`/threads/${threads[0].id}/comments`, { content: 'c' })).json.comment;
  (t.deps.buckets as { post: ratelimit.TokenBucket }).post = new ratelimit.TokenBucket(3, 0.0001);
  const statuses = [];
  for (const th of threads.slice(1)) statuses.push((await admin.del(`/threads/${th.id}`)).status);
  statuses.push((await admin.del(`/comments/${comment.id}`)).status);
  statuses.push((await admin.del('/messages/1')).status);
  assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
});

test('a shorter configured session lifetime also ends sessions from before the upgrade', () => {
  const config = testConfig({ sessionLifetime: 7 * 86400 });
  let db = openDataDir({ ...config, sessionLifetime: 30 * 86400 });
  const t0 = Math.floor(Date.now() / 1000);
  run(db, "INSERT INTO users (id, email, name, created_at) VALUES (1, 'user@example.com', 'User', 0)");
  run(db, "INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ('old', 1, ?, ?, ?), ('new', 1, ?, ?, ?)",
    t0 - 10 * 86400, t0 - 10 * 86400, t0 + 20 * 86400, t0 - 86400, t0, t0 + 29 * 86400);
  db.close();
  db = openDataDir(config);
  const rows = Object.fromEntries(all<{ token_hash: string; expires_at: number }>(db, 'SELECT token_hash, expires_at FROM sessions').map((r) => [r.token_hash, r.expires_at]));
  assert.ok(rows.old! <= t0, 'a session idle for ten days is past a seven-day lifetime');
  assert.equal(rows.new, t0 + 7 * 86400, 'a session in use runs seven days from its last use');
  db.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});

test('a workspace over its quota is refused while the upload streams in, not after it is staged', async () => {
  t = makeTestApp({ workspaceQuotaBytes: 1000, maxUploadBytes: 64 * 1024 * 1024 });
  const { admin, workspace: ws } = await setupAdmin(t);
  const f = new FormData();
  f.append('workspaceId', String(ws.id));
  f.append('file', new Blob([new Uint8Array(600)]), 'a.bin');
  assert.equal((await admin.req('POST', '/files', f)).status, 201);
  for (const fieldFirst of [true, false]) {
    const boundary = 'b0undary';
    const field = `--${boundary}\r\nContent-Disposition: form-data; name="workspaceId"\r\n\r\n${ws.id}\r\n`;
    const fileHead = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    const chunk = new Uint8Array(64 * 1024).fill(7);
    let pulled = 0;
    let started = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!started) {
          started = true;
          return controller.enqueue(new TextEncoder().encode((fieldFirst ? field : '') + fileHead));
        }
        if (pulled >= 8 * 1024 * 1024) {
          controller.enqueue(new TextEncoder().encode(`\r\n${fieldFirst ? '' : field}--${boundary}--\r\n`));
          return controller.close();
        }
        controller.enqueue(chunk);
        pulled += chunk.length;
      },
    });
    const res = await t.app.request('/api/v1/files', {
      method: 'POST', body, duplex: 'half',
      headers: { cookie: admin.cookie!, 'x-requested-with': BRAND.slug, 'content-type': `multipart/form-data; boundary=${boundary}` },
    } as RequestInit);
    assert.equal(res.status, fieldFirst ? 413 : 400);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, fieldFirst ? 'quota_exceeded' : 'invalid_body');
    assert.ok(pulled < 1024 * 1024, `read ${pulled} bytes of an 8 MB body (workspaceId ${fieldFirst ? 'first' : 'last'})`);
  }
});

test('a client that disconnects after its password check started still spends a guess', async () => {
  t = makeTestApp({ trustProxy: 1 });
  const { user } = await setupAdmin(t);
  const n = crypto.SCRYPT.N;
  crypto.SCRYPT.N = 2 ** 15;
  run(t.db, 'UPDATE users SET password_hash = ? WHERE id = ?', await crypto.hashPassword('correct horse'), user.id);
  crypto.SCRYPT.N = 2 ** 16;
  try {
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController();
      const before = crypto.hashQueue.admitted;
      const pending = Promise.resolve(t.app.request(new Request('http://localhost/api/v1/auth/login', {
        method: 'POST', signal: ac.signal,
        headers: { 'content-type': 'application/json', 'x-requested-with': BRAND.slug, 'x-forwarded-for': '10.6.0.1' },
        body: JSON.stringify({ email: 'admin@example.com', password: 'wrong-password' }),
      }), undefined, PEER)).catch(() => null);
      while (crypto.hashQueue.admitted === before) await new Promise((r) => setTimeout(r, 0));
      ac.abort();
      await pending;
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    crypto.SCRYPT.N = n;
  }
  assert.equal(one<{ n: number }>(t.db, 'SELECT failed_count AS n FROM login_backoff WHERE email_hash = ?', t.deps.login.backoff.key('admin@example.com'))?.n, 3);
});

test('a sign-in abandoned while queued, before any hashing, is not counted', async () => {
  t = makeTestApp({ trustProxy: 1 });
  const { user } = await setupAdmin(t);
  const n = crypto.SCRYPT.N;
  crypto.SCRYPT.N = 2 ** 17;
  const holders = [crypto.hashPassword('hold-1'), crypto.hashPassword('hold-2')];
  crypto.SCRYPT.N = n;
  const ac = new AbortController();
  const pending = Promise.resolve(t.app.request(new Request('http://localhost/api/v1/auth/login', {
    method: 'POST', signal: ac.signal,
    headers: { 'content-type': 'application/json', 'x-requested-with': BRAND.slug, 'x-forwarded-for': '10.6.1.1' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'wrong-password' }),
  }), undefined, PEER)).catch(() => null);
  while (!crypto.hashQueue.waiting.length) await new Promise((r) => setTimeout(r, 0));
  ac.abort();
  await pending;
  await Promise.all(holders);
  assert.equal(one(t.db, 'SELECT 1 FROM login_backoff WHERE email_hash = ?', t.deps.login.backoff.key('admin@example.com')), undefined);
});

test('one client spraying addresses inside its /64 or many emails cannot fill the limiter maps and lock out anyone else', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  assert.equal(rateKey('2001:db8:1:2:aaaa::1'), '2001:0db8:0001:0002::/64');
  assert.equal(rateKey('2001:db8:1:2::ffff'), rateKey('2001:db8:1:2:ffff:ffff:ffff:ffff'));
  assert.equal(rateKey('198.51.100.4'), '198.51.100.4');
  const login = t.deps.login as { pair: ratelimit.LoginLimiter; ip: ratelimit.LoginLimiter };
  login.pair = new ratelimit.LoginLimiter(10, 15 * 60_000, { maxEntries: 15 });
  login.ip = new ratelimit.LoginLimiter(10, 15 * 60_000, { maxEntries: 15 });
  const statuses: number[] = [];
  for (let i = 0; i < 40; i++) {
    statuses.push((await signIn(t.app, 'wrong-password', `2001:db8:7:7::${(i + 1).toString(16)}`, undefined, `victim${i}@example.com`)).status);
  }
  assert.equal(statuses[10], 429, 'the whole /64 shares one budget');
  for (let i = 0; i < 40; i++) await signIn(t.app, 'wrong-password', '198.51.100.9', undefined, `spray${i}@example.com`);
  assert.ok(login.pair.slots.size <= 15);
  assert.equal((await signIn(t.app, 'correct horse', '198.51.100.77')).status, 200, 'an unrelated client still signs in');
});
