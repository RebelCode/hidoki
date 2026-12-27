import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';
import * as crypto from './auth/crypto.ts';
import { attachmentOut, threadOut } from './compat/wire.ts';
import { loadConfig } from './config.ts';
import { one, run } from './db/db.ts';
import { loadTwistDump, mapAttachments } from './importers/twist/load.ts';
import { sampleDump, writeDump } from './importers/twist/testdump.ts';
import { vapidKeys } from './services/push.ts';
import { ensureSyncRow, syncRow, updateSync } from './sync/twist/store.ts';
import * as ratelimit from './ratelimit.ts';
import { openDataDir } from './server.ts';
import { inviteUser, makeTestApp, setupAdmin, testConfig } from './testing.ts';
import { uploadTempDir } from './upload.ts';

const KEY = 'q7Vd2xL9pR4mT8wZ1cB6nH3jK5fG0sYaEuIoXvNbMl=';
let t: ReturnType<typeof makeTestApp>;
afterEach(() => {
  t?.cleanup();
  t = undefined!;
});

const PEER = { incoming: { socket: { remoteAddress: '127.0.0.1', remoteFamily: 'IPv4', remotePort: 40000 } } };
const json = (body: unknown, ip?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-requested-with': 'hidoki', ...(ip ? { 'x-forwarded-for': ip } : {}) },
  body: JSON.stringify(body),
});
const login = (email: string, password: string, ip: string) => t.app.request('/api/v1/auth/login', json({ email, password }, ip), PEER);

function form(data: Buffer | string, name: string, workspaceId: number) {
  const f = new FormData();
  f.append('workspaceId', String(workspaceId));
  f.append('file', new Blob([typeof data === 'string' ? data : new Uint8Array(data)], { type: 'application/octet-stream' }), name);
  return f;
}

test('security headers on the web app and the API; HSTS only behind https', async () => {
  const dist = mkdtempSync(path.join(tmpdir(), 'dist-'));
  writeFileSync(path.join(dist, 'index.html'), '<!doctype html><div id=root></div>');
  t = makeTestApp({ webDistDir: dist });
  for (const url of ['/', '/w/1/inbox', '/reset/abc', '/api/v1/health']) {
    const res = await t.app.request(url);
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'self'/, url);
    assert.match(csp, /frame-ancestors 'none'/, url);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/, url);
    // Images from other hosts come through the media proxy, never straight from the reader's browser.
    assert.match(csp, /(^|; )img-src 'self' data: blob:(;|$)/, url);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', url);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', url);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', url);
    assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin', url);
    assert.match(res.headers.get('permissions-policy') ?? '', /camera=\(\)/, url);
    assert.equal(res.headers.get('strict-transport-security'), null, url);
  }
  t.cleanup();
  t = makeTestApp({ publicUrl: 'https://chat.example.com' });
  assert.equal((await t.app.request('/api/v1/health')).headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  rmSync(dist, { recursive: true, force: true });
});

test('files keep their stricter sandbox policy under the global headers', async () => {
  t = makeTestApp();
  const { admin, workspace: ws } = await setupAdmin(t);
  const up = await admin.req('POST', '/files', form('hello', 'a.txt', ws.id));
  const res = await t.app.request(up.json.url, { headers: { cookie: admin.cookie! } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
});

test('a malformed path is a 400, not a 500', async () => {
  const dist = mkdtempSync(path.join(tmpdir(), 'dist-'));
  writeFileSync(path.join(dist, 'index.html'), '<!doctype html>');
  t = makeTestApp({ webDistDir: dist });
  assert.equal((await t.app.request('/%E0%A4%A')).status, 400);
  assert.equal((await t.app.request('/w/%E0%A4%A/inbox')).status, 400);
  rmSync(dist, { recursive: true, force: true });
});

const backoffRow = (email: string) => one<{ failed_count: number; not_before: number }>(t.db,
  'SELECT failed_count, not_before FROM login_backoff WHERE email_hash = ?', t.deps.login.backoff.key(email));
const expireWindow = (email: string) => {
  run(t.db, 'UPDATE login_backoff SET not_before = 0 WHERE email_hash = ?', t.deps.login.backoff.key(email));
};

test('after five failures an account backs off: 429 with Retry-After and no password check', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  for (let i = 0; i < 5; i++) assert.equal((await login('admin@example.com', 'wrong-password', `10.0.0.${i}`)).status, 401);
  const blocked = await login('admin@example.com', 'correct horse', '10.0.1.1');
  assert.equal(blocked.status, 429);
  const retry = Number(blocked.headers.get('retry-after'));
  assert.ok(retry > 0 && retry <= 30, `retry-after ${retry}`);
  expireWindow('admin@example.com');
  assert.equal((await login('admin@example.com', 'correct horse', '10.0.1.1')).status, 200, 'a correct login after the window succeeds');
  assert.equal(backoffRow('admin@example.com'), undefined, 'success resets the counter');
});

test('parallel wrong attempts after the threshold get at most one password check', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  for (let i = 0; i < 5; i++) await login('admin@example.com', 'wrong-password', `10.0.0.${i}`);
  const during = await Promise.all(Array.from({ length: 20 }, (_, i) => login('admin@example.com', 'wrong-password', `10.0.2.${i}`)));
  assert.deepEqual([...new Set(during.map((r) => r.status))], [429], 'no checks while the window is open');
  expireWindow('admin@example.com');
  const after = await Promise.all(Array.from({ length: 20 }, (_, i) => login('admin@example.com', 'wrong-password', `10.0.3.${i}`)));
  const checked = after.filter((r) => r.status === 401).length;
  assert.equal(checked, 1, `password checks: ${checked}`);
  assert.equal(after.filter((r) => r.status === 429).length, 19);
});

test('the backoff doubles from 30 seconds and never exceeds 15 minutes', async () => {
  t = makeTestApp();
  await setupAdmin(t);
  let clock = 1_000_000;
  const b = new ratelimit.LoginBackoff(t.db, () => clock);
  const windows: number[] = [];
  for (let i = 0; i < 40; i++) {
    b.fail('admin@example.com');
    const notBefore = backoffRow('admin@example.com')!.not_before;
    windows.push(Math.max(0, notBefore - clock));
    clock = Math.max(clock + 1, notBefore);
  }
  assert.deepEqual(windows.slice(0, 9), [0, 0, 0, 0, 30, 60, 120, 240, 480]);
  assert.ok(windows.every((w) => w <= 900));
  assert.equal(windows.at(-1), 900);
});

test('ten failures from one IP block that email from that IP only', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  for (let i = 0; i < 10; i++) {
    expireWindow('admin@example.com');
    assert.equal((await login('admin@example.com', 'wrong-password', '10.0.0.1')).status, 401);
  }
  expireWindow('admin@example.com');
  assert.equal((await login('admin@example.com', 'correct horse', '10.0.0.1')).status, 429);
  assert.equal((await login('admin@example.com', 'correct horse', '10.0.0.2')).status, 200);
});

test('successful logins do not use up the per-IP allowance', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  for (let i = 0; i < 15; i++) assert.equal((await login('admin@example.com', 'correct horse', '10.0.0.9')).status, 200);
});

test('an IP spraying many emails is blocked', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await login(`u${i}@example.com`, 'wrong-password', '10.9.9.9')).status;
  assert.equal(last, 429);
});

test('login for an unknown email still runs the password hash', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  const time = async (email: string, i: number) => {
    const s = performance.now();
    await login(email, 'wrong-password', `10.1.0.${i}`);
    return performance.now() - s;
  };
  await time('nobody@example.com', 0);
  const known: number[] = [];
  const unknown: number[] = [];
  for (let i = 1; i < 6; i++) {
    known.push(await time('admin@example.com', i));
    unknown.push(await time(`nobody${i}@example.com`, i + 10));
  }
  const median = (xs: number[]) => xs.sort((a, b) => a - b)[2]!;
  assert.ok(median(unknown) > median(known) * 0.5, `unknown ${median(unknown)}ms vs known ${median(known)}ms`);
});

test('password reset answers without waiting for the mail server', async () => {
  t = makeTestApp();
  await setupAdmin(t);
  let sent = 0;
  t.deps.mailer = { enabled: true, send: () => new Promise((r) => setTimeout(() => { sent++; r(); }, 1500)) };
  const s = Date.now();
  const res = await t.client().post('/auth/password-reset', { email: 'admin@example.com' });
  assert.equal(res.status, 200);
  assert.ok(Date.now() - s < 1000);
  assert.equal(sent, 0);
});

test('a login with an old-cost hash upgrades it to the current cost', async () => {
  t = makeTestApp();
  const { user } = await setupAdmin(t);
  const { SCRYPT } = crypto as unknown as { SCRYPT: { N: number } };
  const n = SCRYPT.N;
  SCRYPT.N = 1024;
  run(t.db, 'UPDATE users SET password_hash = ? WHERE id = ?', await crypto.hashPassword('correct horse'), user.id);
  SCRYPT.N = n;
  assert.equal((await t.client().post('/auth/login', { email: 'admin@example.com', password: 'correct horse' })).status, 200);
  const stored = one<{ password_hash: string }>(t.db, 'SELECT password_hash FROM users WHERE id = ?', user.id)!.password_hash;
  assert.equal(stored.split('$')[1], String(n));
  assert.equal((await t.client().post('/auth/login', { email: 'admin@example.com', password: 'correct horse' })).status, 200);
});

test('sessions end at their absolute lifetime even when used every day', async () => {
  t = makeTestApp();
  const { admin } = await setupAdmin(t);
  assert.equal((await admin.get('/auth/me')).status, 200);
  run(t.db, 'UPDATE sessions SET created_at = created_at - ?, expires_at = expires_at - ?', 31 * 86400, 31 * 86400);
  assert.equal((await admin.get('/auth/me')).status, 401);
  assert.equal(loadConfig({ HIDOKI_SESSION_LIFETIME_DAYS: '7' }).sessionLifetime, 7 * 86400);
  assert.equal(loadConfig({}).sessionLifetime, 30 * 86400);
});

test('sign out other sessions keeps this one', async () => {
  t = makeTestApp();
  const { admin } = await setupAdmin(t);
  const other = t.client();
  assert.equal((await other.post('/auth/login', { email: 'admin@example.com', password: 'correct horse' })).status, 200);
  const res = await admin.post('/me/sessions/sign-out-others');
  assert.equal(res.status, 200);
  assert.equal(res.json.ended, 1);
  assert.equal((await other.get('/auth/me')).status, 401);
  assert.equal((await admin.get('/auth/me')).status, 200);
});

async function streamUpload(cookie: string, workspaceId: number, size: number) {
  const boundary = 'b0undary';
  const headBytes = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="workspaceId"\r\n\r\n${workspaceId}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const chunk = Buffer.alloc(256 * 1024, 7);
  let sent = 0;
  let stage = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (stage === 0) { controller.enqueue(new Uint8Array(headBytes)); stage = 1; return; }
      if (stage === 1) {
        const n = Math.min(chunk.length, size - sent);
        controller.enqueue(new Uint8Array(chunk.subarray(0, n)));
        sent += n;
        if (sent >= size) stage = 2;
        return;
      }
      controller.enqueue(new Uint8Array(tail));
      controller.close();
    },
  });
  return t.app.request('/api/v1/files', {
    method: 'POST', body, duplex: 'half',
    headers: { cookie, 'x-requested-with': 'hidoki', 'content-type': `multipart/form-data; boundary=${boundary}` },
  } as RequestInit);
}

test('uploads stream to disk instead of being held in memory', async () => {
  t = makeTestApp({ maxUploadBytes: 64 * 1024 * 1024 });
  const { admin, workspace: ws } = await setupAdmin(t);
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc') as () => void;
  gc();
  const base = process.memoryUsage().arrayBuffers;
  let peak = base;
  const timer = setInterval(() => {
    gc();
    peak = Math.max(peak, process.memoryUsage().arrayBuffers);
  }, 20);
  const res = await streamUpload(admin.cookie!, ws.id, 40 * 1024 * 1024);
  clearInterval(timer);
  assert.equal(res.status, 201);
  const body = await res.json() as { size: number; fileId: string };
  assert.equal(body.size, 40 * 1024 * 1024);
  assert.ok(peak - base < 24 * 1024 * 1024, `peak extra memory ${Math.round((peak - base) / 1048576)} MB for a 40 MB upload`);
  const f = one<{ sha256: string; size: number }>(t.db, 'SELECT sha256, size FROM files WHERE id = ?', body.fileId)!;
  assert.equal(f.size, 40 * 1024 * 1024);
  assert.deepEqual(readdirSync(uploadTempDir(t.config.dataDir)), ['.owner']);
});

test('uploads beyond the concurrency cap and queue are refused', async () => {
  const { Semaphore } = ratelimit as unknown as { Semaphore: new (max: number, queue: number) => { acquire(): Promise<(() => void) | null> } };
  const s = new Semaphore(1, 1);
  const a = await s.acquire();
  const b = s.acquire();
  assert.equal(await s.acquire(), null);
  a!();
  const release = await b;
  assert.ok(release);
  release!();
  t = makeTestApp();
  const { admin, workspace: ws } = await setupAdmin(t);
  (t.deps as unknown as { uploadSlots: unknown }).uploadSlots = new Semaphore(0, 0);
  const res = await admin.req('POST', '/files', form('x', 'a.txt', ws.id));
  assert.equal(res.status, 429);
});

test('per-workspace storage quota', async () => {
  t = makeTestApp({ workspaceQuotaBytes: 1000 });
  const { admin, workspace: ws } = await setupAdmin(t);
  assert.equal((await admin.req('POST', '/files', form(Buffer.alloc(600), 'a.bin', ws.id))).status, 201);
  const over = await admin.req('POST', '/files', form(Buffer.alloc(600), 'b.bin', ws.id));
  assert.equal(over.status, 413);
  assert.equal(over.json.error.code, 'quota_exceeded');
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM files')!.n, 1);
  assert.deepEqual(readdirSync(uploadTempDir(t.config.dataDir)), ['.owner']);
  assert.equal(loadConfig({ HIDOKI_WORKSPACE_QUOTA_MB: '2' }).workspaceQuotaBytes, 2 * 1024 * 1024);
  assert.equal(loadConfig({}).workspaceQuotaBytes, null);
});

test('a push endpoint registered by one account does not lock out another', async () => {
  t = makeTestApp();
  const { admin, workspace: ws } = await setupAdmin(t);
  const { client: bob } = await inviteUser(t, admin, ws.id, 'bob@example.com');
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abcdefgh', keys: { p256dh: 'BBBBBBBBBBBB', auth: 'AAAAAAAAAAAA' } };
  const squat = await bob.post('/push/subscriptions', sub);
  assert.equal(squat.status, 201);
  const mine = await admin.post('/push/subscriptions', sub);
  assert.equal(mine.status, 201, 'registering first does not take the endpoint from its owner');
  assert.notEqual(mine.json.subscription.id, squat.json.subscription.id);
  assert.equal((await admin.post('/push/subscriptions', sub)).json.subscription.id, mine.json.subscription.id);
  assert.equal((await bob.del(`/push/subscriptions/${mine.json.subscription.id}`)).status, 404, 'nobody can remove another account\'s registration');
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM push_subscriptions WHERE endpoint = ?', sub.endpoint)!.n, 2);
});

test('device tokens are validated and subscriptions are capped per user', async () => {
  t = makeTestApp();
  const { admin } = await setupAdmin(t);
  assert.equal((await admin.post('/push/devices', { platform: 'ios', token: 'not a device token' })).status, 400);
  assert.equal((await admin.post('/push/devices', { platform: 'android', token: 'x'.repeat(8) })).status, 400);
  assert.equal((await admin.post('/push/devices', { platform: 'ios', token: 'ab'.repeat(32) })).status, 201);
  for (let i = 0; i < 25; i++) {
    const res = await admin.post('/push/devices', { platform: 'ios', token: i.toString(16).padStart(2, '0').repeat(32) });
    assert.equal(res.status, 201);
  }
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM push_subscriptions')!.n, 20);
});

test('non-http(s) attachment and avatar URLs from imports and sync are dropped', async () => {
  const out = mapAttachments([
    { url: 'javascript:alert(1)', title: 'x' },
    { url: 'https://example.com/a', title: 'ok', image: 'data:text/html,hi' },
    { url: 'https://files.twist.com/a/b.png', file_name: 'b.png', image: 'javascript:1' },
  ], new Map(), { local: 0, remote: 0, links: 0 }) as Record<string, unknown>[];
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((a) => a.url), ['https://example.com/a', 'https://files.twist.com/a/b.png']);
  assert.ok(out.every((a) => a.image === undefined));

  const root = mkdtempSync(path.join(tmpdir(), 'mask-'));
  t = makeTestApp();
  const d = sampleDump();
  const first = Object.values(d.threads)[0]![0]!;
  first.system_message = { type: 'USER_MASK', mask_type: 'integration', poster: 'Bot', avatar_url: 'javascript:alert(1)' };
  writeDump(path.join(root, 'dump'), d);
  await loadTwistDump(t.db, { dumpDir: path.join(root, 'dump'), dataDir: path.join(root, 'data'), publicUrl: 'http://localhost:8080' });
  const mask = JSON.parse(one<{ mask: string }>(t.db, 'SELECT mask FROM threads WHERE id = ?', first.id)!.mask);
  assert.equal(mask.avatarUrl, null);
  rmSync(root, { recursive: true, force: true });
});

test('compat output never emits non-http(s) attachment or avatar URLs', () => {
  const a = attachmentOut('https://chat.example.com', { url: 'javascript:alert(1)', image: 'data:x', fileName: 'x' });
  assert.equal(a.url, null);
  assert.equal(a.image, null);
  assert.equal(attachmentOut('https://chat.example.com', { url: '/api/v1/files/x/y' }).url, 'https://chat.example.com/api/v1/files/x/y');
  const th = threadOut({ publicUrl: 'https://chat.example.com' }, { id: 1, mask: { name: 'x', avatarUrl: 'javascript:1' }, attachments: [] });
  assert.equal(th.snippet_mask_avatar_url, null);
});

test('guests do not see other members\' emails', async () => {
  t = makeTestApp();
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const { client: guest, user: guestUser } = await inviteUser(t, admin, ws.id, 'guest@example.com', 'GUEST');
  await inviteUser(t, admin, ws.id, 'member@example.com');
  const seen = (await guest.get(`/workspaces/${ws.id}/users`)).json.users as { id: number; email?: string }[];
  assert.equal(seen.length, 3);
  assert.deepEqual(seen.filter((u) => u.email).map((u) => u.id), [guestUser.id]);
  const all = (await admin.get(`/workspaces/${ws.id}/users`)).json.users as { email?: string }[];
  assert.equal(all.filter((u) => u.email).length, 3);

  const sent: { ids: number[]; data: { email?: string } }[] = [];
  const orig = t.deps.events.toUsers;
  t.deps.events.toUsers = (ids, type, wsId, data) => {
    if (type === 'user.updated') sent.push({ ids: [...ids], data: data as { email?: string } });
    return orig(ids, type, wsId, data);
  };
  await admin.patch('/me', { name: 'Ada A.' });
  const toGuest = sent.find((s) => s.ids.includes(guestUser.id));
  const toOthers = sent.find((s) => s.ids.includes(adminUser.id));
  assert.equal(toGuest?.data.email, undefined);
  assert.equal(toOthers?.data.email, 'admin@example.com');
});

test('webhook secrets, the VAPID key and the Twist hook secret are sealed and bound to their row', async () => {
  t = makeTestApp({ secretKey: KEY, allowHttpWebhooks: true });
  const { admin, workspace: ws } = await setupAdmin(t);
  const a = await admin.post(`/workspaces/${ws.id}/webhooks/outgoing`, { targetUrl: 'https://hooks.example.com/a', events: ['thread.created'] });
  const b = await admin.post(`/workspaces/${ws.id}/webhooks/outgoing`, { targetUrl: 'https://hooks.example.com/b', events: ['thread.created'] });
  assert.equal(a.status, 201);
  const rowA = one<{ secret: string }>(t.db, 'SELECT secret FROM outgoing_webhooks WHERE id = ?', a.json.webhook.id)!;
  assert.match(rowA.secret, /^v2:/);
  assert.ok(!rowA.secret.includes(a.json.secret));
  const { openStored } = await import('./services/stored-secrets.ts' as string);
  assert.equal(openStored(t.config, `outgoing_webhooks:secret:${a.json.webhook.id}`, rowA.secret), a.json.secret);
  assert.equal(openStored(t.config, `outgoing_webhooks:secret:${b.json.webhook.id}`, rowA.secret), null);

  const vapid = vapidKeys(t.db, t.config);
  const stored = one<{ value: string }>(t.db, "SELECT value FROM settings WHERE key = 'vapid_private_key'")!.value;
  assert.match(stored, /^v2:/);
  assert.equal(vapidKeys(t.db, t.config).privateKey, vapid.privateKey);

  ensureSyncRow(t.db, ws.id);
  updateSync(t.db, ws.id, { hook_secret: 'h'.repeat(32), hooks_url: 'https://chat.example.com/api/v1/sync/twist/hook/' + 'h'.repeat(32) });
  const raw = one<{ hook_secret: string; hooks_url: string }>(t.db, 'SELECT hook_secret, hooks_url FROM twist_sync WHERE workspace_id = ?', ws.id)!;
  assert.match(raw.hook_secret, /^v2:/);
  assert.match(raw.hooks_url, /^v2:/);
  assert.equal(syncRow(t.db, ws.id)!.hook_secret, 'h'.repeat(32));
});

test('existing plaintext secrets are sealed on startup', async () => {
  t = makeTestApp();
  const { workspace: ws, user } = await setupAdmin(t);
  run(t.db, "INSERT INTO outgoing_webhooks (id, workspace_id, target_url, events, secret, created_by, created_at) VALUES (5, ?, 'https://h.example.com', '[]', 'plain-secret', ?, 0)", ws.id, user.id);
  const vapid = vapidKeys(t.db, t.config);
  run(t.db, 'INSERT INTO twist_sync (workspace_id, hook_secret, created_at, updated_at) VALUES (?, ?, 0, 0)', ws.id, 'h'.repeat(32));
  const keyed = { ...t.config, secretKey: KEY };
  const { sealStoredSecrets } = await import('./services/stored-secrets.ts' as string);
  assert.ok(sealStoredSecrets(t.db, keyed) >= 3);
  assert.match(one<{ secret: string }>(t.db, 'SELECT secret FROM outgoing_webhooks WHERE id = 5')!.secret, /^v2:/);
  assert.match(one<{ hook_secret: string }>(t.db, 'SELECT hook_secret FROM twist_sync')!.hook_secret, /^v2:/);
  assert.equal(vapidKeys(t.db, keyed).privateKey, vapid.privateKey);
  assert.equal(sealStoredSecrets(t.db, keyed), 0);
});

test('a short or low-entropy HIDOKI_SECRET_KEY is refused for a new secrets store', () => {
  for (const weak of ['short', 'k'.repeat(44), 'abcd'.repeat(12)]) {
    const config = testConfig({ secretKey: loadConfig({ HIDOKI_SECRET_KEY: weak }).secretKey });
    assert.throws(() => openDataDir(config), /32 random bytes/, weak);
    rmSync(config.dataDir, { recursive: true, force: true });
  }
  const config = testConfig({ secretKey: loadConfig({ HIDOKI_SECRET_KEY: KEY }).secretKey });
  openDataDir(config).close();
  rmSync(config.dataDir, { recursive: true, force: true });
});

async function chatWorld() {
  t = makeTestApp();
  const { admin, workspace: ws } = await setupAdmin(t);
  const ch = ws.defaultChannelId as number;
  const thread = (await admin.post(`/channels/${ch}/threads`, { title: 't', content: 'x' })).json.thread;
  return { admin, ws, thread };
}

test('posting is rate limited per user', async () => {
  const { admin, thread } = await chatWorld();
  const statuses: number[] = [];
  for (let i = 0; i < 140; i++) statuses.push((await admin.post(`/threads/${thread.id}/comments`, { content: 'c' + i })).status);
  assert.ok(statuses.slice(0, 100).every((s) => s === 201));
  assert.equal(statuses.at(-1), 429);
});

test('search is rate limited per user', async () => {
  const { admin, ws } = await chatWorld();
  let last = 0;
  for (let i = 0; i < 40; i++) last = (await admin.get(`/workspaces/${ws.id}/search?q=x`)).status;
  assert.equal(last, 429);
});

test('uploads are rate limited per user', async () => {
  const { admin, ws } = await chatWorld();
  let last = 0;
  for (let i = 0; i < 70; i++) last = (await admin.req('POST', '/files', form('x', 'a.txt', ws.id))).status;
  assert.equal(last, 429);
});


test('link previews go through the SSRF guard: private hosts, private DNS answers and redirects inward are refused', async () => {
  const { fetchPreview } = await import('./services/link-preview.ts');
  const seen: string[] = [];
  const net = {
    timeoutMs: 1000,
    lookup: async (host: string) => [{ address: host === 'rebind.example' ? '169.254.169.254' : '93.184.215.14', family: 4 }],
    transport: async ({ url }: { url: URL }) => {
      seen.push(url.href);
      return { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' }, body: (async function* () {})(), destroy: () => {} };
    },
  };
  for (const url of ['https://127.0.0.1/', 'https://[::ffff:10.0.0.1]/', 'https://rebind.example/', 'https://user:pw@public.example/', 'file:///etc/passwd']) {
    assert.equal((await fetchPreview(url, { allowHttp: true }, net)).status, 'error', url);
  }
  assert.deepEqual(seen, []);
  assert.equal((await fetchPreview('https://public.example/', { allowHttp: true }, net)).status, 'error');
  assert.deepEqual(seen, ['https://public.example/']);
});
