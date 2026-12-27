import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, test } from 'node:test';
import { comment, mention, newThread, world } from '../routes/threads.testkit.ts';
import { makeTestApp } from '../testing.ts';
import { deliverPush, vapidKeys } from './push.ts';
import { createPasswordReset } from './users.ts';

type Hit = { path: string; headers: IncomingHttpHeaders; body: Buffer };
let server: Server;
let base: string;
const hits: Hit[] = [];
const STATUS: Record<string, number> = { '/sub/gone': 410, '/sub/missing': 404, '/sub/broken': 500, '/sub/redirect': 307 };

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.statusCode = STATUS[req.url ?? ''] ?? 201;
      if (res.statusCode === 307) res.setHeader('location', '/sub/ok');
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

let t: ReturnType<typeof makeTestApp> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
  hits.splice(0);
});

const clientKeys = () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
};

function subscribe(app: ReturnType<typeof makeTestApp>, userId: number, kind: 'webpush' | 'relay', endpoint: string, platform: string | null = null) {
  const id = (app.db.prepare('SELECT coalesce(max(id), 0) + 1 AS id FROM push_subscriptions').get() as { id: number }).id;
  app.db.prepare('INSERT INTO push_subscriptions (id, user_id, kind, endpoint, keys, platform, created_at) VALUES (?, ?, ?, ?, ?, ?, 0)')
    .run(id, userId, kind, endpoint, JSON.stringify(kind === 'webpush' ? clientKeys() : {}), platform);
  return id;
}

async function waitForHits(n: number, ms = 2000) {
  const end = Date.now() + ms;
  while (hits.length < n && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  return hits;
}

test('VAPID keys are generated once and persisted, env keys win', () => {
  t = makeTestApp();
  const first = vapidKeys(t.db, t.config);
  assert.match(first.publicKey, /^[A-Za-z0-9_-]{80,}$/);
  assert.deepEqual(vapidKeys(t.db, t.config), first);
  const row = t.db.prepare("SELECT value FROM settings WHERE key = 'vapid_public_key'").get() as { value: string };
  assert.equal(row.value, first.publicKey);
  assert.deepEqual(vapidKeys(t.db, { ...t.config, vapidPublicKey: 'pub', vapidPrivateKey: 'priv' }), { publicKey: 'pub', privateKey: 'priv' });
});

test('web push is encrypted and signed; 404/410 subscriptions are dropped', async () => {
  t = makeTestApp();
  const w = await world(t);
  const ok = subscribe(t, w.ids.bob, 'webpush', `${base}/sub/ok`);
  subscribe(t, w.ids.bob, 'webpush', `${base}/sub/gone`);
  subscribe(t, w.ids.bob, 'webpush', `${base}/sub/missing`);
  const broken = subscribe(t, w.ids.bob, 'webpush', `${base}/sub/broken`);
  subscribe(t, w.ids.cara, 'webpush', `${base}/sub/cara`);
  const result = await deliverPush(t, [w.ids.bob], { title: 'Hello', body: 'secret words', url: 'http://localhost/x', tag: 'thread-1' }, { allowEndpoint: () => true });
  assert.deepEqual(result, { sent: 1, dropped: 2, failed: 1 });
  assert.deepEqual(hits.map((h) => h.path).sort(), ['/sub/broken', '/sub/gone', '/sub/missing', '/sub/ok']);
  const hit = hits.find((h) => h.path === '/sub/ok')!;
  assert.equal(hit.headers['content-encoding'], 'aes128gcm');
  assert.match(String(hit.headers.authorization), /^vapid t=.+, k=.+/);
  assert.equal(hit.body.includes(Buffer.from('secret words')), false);
  const left = (t.db.prepare('SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY id').all(w.ids.bob) as { id: number }[]).map((r) => r.id);
  assert.deepEqual(left, [ok, broken]);
});

test('web push only goes to known push services and never follows redirects', async () => {
  t = makeTestApp();
  const w = await world(t);
  const internal = subscribe(t, w.ids.bob, 'webpush', `${base}/sub/ok`);
  let result = await deliverPush(t, [w.ids.bob], { title: 'T', body: 'B', url: 'u', tag: 'x' });
  assert.deepEqual(result, { sent: 0, dropped: 1, failed: 0 });
  assert.equal(hits.length, 0, 'an endpoint outside the push-service allowlist is never contacted');
  assert.equal(t.db.prepare('SELECT 1 FROM push_subscriptions WHERE id = ?').get(internal), undefined);

  subscribe(t, w.ids.bob, 'webpush', `${base}/sub/redirect`);
  result = await deliverPush(t, [w.ids.bob], { title: 'T', body: 'B', url: 'u', tag: 'x' }, { allowEndpoint: () => true });
  assert.deepEqual(result, { sent: 0, dropped: 0, failed: 1 });
  assert.deepEqual(hits.map((h) => h.path), ['/sub/redirect'], 'the redirect target is not requested');
});

test('relay devices get a JSON POST with the relay key', async () => {
  t = makeTestApp({ pushRelayUrl: `${base}/relay`, pushRelayKey: 'relay-test-key' });
  const w = await world(t);
  subscribe(t, w.ids.bob, 'relay', 'device-token-123', 'ios');
  const result = await deliverPush(t, [w.ids.bob], { title: 'T', body: 'B', url: 'http://localhost/u', tag: 'thread-9' });
  assert.deepEqual(result, { sent: 1, dropped: 0, failed: 0 });
  assert.equal(hits[0]!.headers.authorization, 'Bearer relay-test-key');
  assert.deepEqual(JSON.parse(hits[0]!.body.toString()), { platform: 'ios', token: 'device-token-123', title: 'T', body: 'B', url: 'http://localhost/u', tag: 'thread-9' });
});

test('notifications push to offline users, and to online users only when mentioned', async () => {
  t = makeTestApp({ pushRelayUrl: `${base}/relay` });
  const w = await world(t);
  for (const [name, id] of Object.entries(w.ids)) subscribe(t, id, 'relay', `token-${name}`, 'android');
  const online = new Set([w.ids.cara, w.ids.dan]);
  t.deps.hub.isOnline = (id: number) => online.has(id);

  const th = await newThread(w.admin, w.pub, { title: 'Launch', recipients: [w.ids.bob, w.ids.cara], content: `hey ${mention('Dan', w.ids.dan)}` });
  const pushed = await waitForHits(2);
  const bodies = pushed.map((h) => JSON.parse(h.body.toString()));
  assert.deepEqual(bodies.map((b) => b.token).sort(), ['token-bob', 'token-dan'], 'cara is online and not mentioned');
  const bob = bodies.find((b) => b.token === 'token-bob');
  assert.equal(bob.title, 'Launch');
  assert.equal(bob.body, 'Ada Admin: hey @Dan');
  assert.equal(bob.tag, `thread-${th.id}`);
  assert.equal(bob.url, `${t.config.publicUrl}/w/${w.ws}/ch/${w.pub}/t/${th.id}`);

  hits.splice(0);
  await w.bob.post(`/threads/${th.id}/mute`, { until: Math.floor(Date.now() / 1000) + 600 });
  await comment(w.cara, th.id, { recipients: [w.ids.bob, w.ids.admin] });
  const second = (await waitForHits(1)).map((h) => JSON.parse(h.body.toString()));
  assert.deepEqual(second.map((b) => b.token), ['token-admin'], 'muted bob gets no push');
  assert.match(second[0].url, /#c\d+$/);
});

test('push subscription routes', async () => {
  t = makeTestApp();
  const w = await world(t);
  assert.equal((await w.bob.get('/push/vapid-public-key')).json.publicKey, vapidKeys(t.db, t.config).publicKey);
  assert.equal((await t.client().get('/push/vapid-public-key')).status, 401);
  const keys = clientKeys();
  assert.equal((await w.bob.post('/push/subscriptions', { endpoint: 'http://fcm.googleapis.com/fcm/send/x', keys })).status, 400);
  for (const endpoint of ['https://internal.example.com/x', 'https://10.0.0.1/x', 'https://fcm.googleapis.com.example.com/x',
    'https://fcm.googleapis.com:8443/x', 'https://user@fcm.googleapis.com/x']) {
    assert.equal((await w.bob.post('/push/subscriptions', { endpoint, keys })).status, 400, endpoint);
  }
  for (const endpoint of ['https://updates.push.services.mozilla.com/wpush/v2/a', 'https://web.push.apple.com/b',
    'https://wns2-par02p.notify.windows.com/w/?token=c']) {
    assert.equal((await w.bob.post('/push/subscriptions', { endpoint, keys })).status, 201, endpoint);
  }
  t.db.prepare("DELETE FROM push_subscriptions").run();
  assert.equal((await w.bob.post('/push/subscriptions', { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: '!!', auth: 'x' } })).status, 400);
  const sub = await w.bob.post('/push/subscriptions', { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys });
  assert.equal(sub.status, 201);
  const again = await w.bob.post('/push/subscriptions', { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys });
  assert.equal(again.json.subscription.id, sub.json.subscription.id);
  const dev = await w.bob.post('/push/devices', { platform: 'ios', token: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1' });
  assert.equal(dev.json.subscription.kind, 'relay');
  assert.equal((await w.bob.post('/push/devices', { platform: 'beos', token: 'abcdef123456' })).status, 400);
  assert.equal((await w.cara.del(`/push/subscriptions/${sub.json.subscription.id}`)).status, 404);
  assert.equal((await w.bob.del(`/push/subscriptions/${sub.json.subscription.id}`)).status, 200);
  assert.equal((t.db.prepare('SELECT count(*) AS n FROM push_subscriptions').get() as { n: number }).n, 1);
});

test('subscriptions end with the session that made them; a second account can register the same endpoint without taking it', async () => {
  t = makeTestApp();
  const w = await world(t);
  const keys = clientKeys();
  const count = (userId: number) => (t!.db.prepare('SELECT count(*) AS n FROM push_subscriptions WHERE user_id = ?').get(userId) as { n: number }).n;
  const login = async (email: string, password: string) => {
    const c = t!.client();
    assert.equal((await c.post('/auth/login', { email, password })).status, 200);
    return c;
  };

  const shared = 'https://fcm.googleapis.com/fcm/send/shared-device';
  const laptop = await login('bob@example.com', 'password123');
  assert.equal((await laptop.post('/push/subscriptions', { endpoint: shared, keys })).status, 201);
  assert.equal((await w.bob.post('/push/subscriptions', { endpoint: 'https://fcm.googleapis.com/fcm/send/phone', keys })).status, 201);
  assert.equal(count(w.ids.bob), 2);
  assert.equal((await laptop.post('/auth/logout')).status, 200);
  assert.equal(count(w.ids.bob), 1, 'logout removes only that session\'s subscription');
  assert.equal(t.db.prepare('SELECT 1 FROM push_subscriptions WHERE endpoint = ?').get(shared), undefined);

  const caraLaptop = await login('cara@example.com', 'password123');
  assert.equal((await caraLaptop.post('/push/subscriptions', { endpoint: shared, keys })).status, 201);
  const bobAgain = await login('bob@example.com', 'password123');
  assert.equal((await bobAgain.post('/push/subscriptions', { endpoint: shared, keys })).status, 201, 'no first-claim lock on an endpoint');
  assert.equal(count(w.ids.cara), 1, 'cara keeps her registration');
  await caraLaptop.post('/auth/logout');
  assert.equal(count(w.ids.cara), 0);
  assert.ok(t.db.prepare('SELECT 1 FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').get(shared, w.ids.bob), 'bob keeps his own registration');

  const token = (await w.bob.post('/me/tokens', { name: 'desktop app' })).json.token as string;
  const app = t.client();
  app.bearer = token;
  assert.equal((await app.post('/push/devices', { platform: 'macos', token: 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2' })).status, 201);
  assert.equal(count(w.ids.bob), 3);
  const link = createPasswordReset(t.db, t.config.publicUrl, w.ids.bob);
  assert.equal((await t.client().post('/auth/password-reset/confirm', { token: link.split('/reset/')[1], password: 'a new password 1' })).status, 200);
  assert.equal(count(w.ids.bob), 0, 'a password reset drops every subscription, including api-token devices');
});

test('api-token devices end with their token; a password change keeps only the calling session', async () => {
  t = makeTestApp();
  const w = await world(t);
  const keys = clientKeys();
  const endpoints = (userId: number) => (t!.db.prepare('SELECT endpoint FROM push_subscriptions WHERE user_id = ? ORDER BY endpoint').all(userId) as { endpoint: string }[]).map((r) => r.endpoint);
  const viaToken = async (name: string) => {
    const c = t!.client();
    c.bearer = (await w.bob.post('/me/tokens', { name })).json.token;
    return c;
  };
  const login = async () => {
    const c = t!.client();
    await c.post('/auth/login', { email: 'bob@example.com', password: 'password123' });
    return c;
  };

  const desktop = await viaToken('desktop');
  await desktop.post('/push/devices', { platform: 'macos', token: 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2' });
  const tokenId = (await w.bob.get('/me/tokens')).json.tokens.find((x: any) => x.name === 'desktop').id;
  assert.equal((await w.bob.del(`/me/tokens/${tokenId}`)).status, 200);
  assert.deepEqual(endpoints(w.ids.bob), [], 'revoking the token removes its device');

  const other = await login();
  await other.post('/push/subscriptions', { endpoint: 'https://fcm.googleapis.com/fcm/send/other', keys });
  await w.bob.post('/push/subscriptions', { endpoint: 'https://fcm.googleapis.com/fcm/send/mine', keys });
  await (await viaToken('phone')).post('/push/devices', { platform: 'ios', token: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1' });
  const changed = await w.bob.post('/me/password', { currentPassword: 'password123', newPassword: 'password456' });
  assert.equal(changed.status, 200);
  assert.deepEqual(endpoints(w.ids.bob), ['https://fcm.googleapis.com/fcm/send/mine'], 'only the calling session keeps its subscription');

  const third = await viaToken('cli');
  await third.post('/push/devices', { platform: 'windows', token: 'device-cli-1' });
  const before = endpoints(w.ids.bob);
  const tokenChange = await third.post('/me/password', { currentPassword: 'password456', newPassword: 'password789' });
  assert.equal(tokenChange.status, 403, 'an api token can no longer change the password (API-SPEC 3.2)');
  assert.deepEqual(endpoints(w.ids.bob), before, 'so nothing is dropped');
});

test('Apple devices register their APNs environment, and the relay gets it with each push', async () => {
  t = makeTestApp({ pushRelayUrl: `${base}/relay` });
  const w = await world(t);
  const iosToken = 'a'.repeat(64);
  const macToken = 'b'.repeat(64);
  const legacyToken = 'c'.repeat(64);
  assert.equal((await w.bob.post('/push/devices', { platform: 'ios', token: iosToken, environment: 'sandbox' })).status, 201);
  assert.equal((await w.bob.post('/push/devices', { platform: 'macos', token: macToken, environment: 'production' })).status, 201);
  assert.equal((await w.bob.post('/push/devices', { platform: 'ios', token: legacyToken })).status, 201);
  assert.equal((await w.bob.post('/push/devices', { platform: 'ios', token: 'd'.repeat(64), environment: 'staging' })).status, 400);
  const result = await deliverPush(t, [w.ids.bob], { title: 'T', body: 'B', url: 'http://localhost/u', tag: 'thread-9' });
  assert.deepEqual(result, { sent: 3, dropped: 0, failed: 0 });
  const bodies = hits.map((h) => JSON.parse(h.body.toString()));
  assert.deepEqual(bodies.map((b) => b.token).sort(), [iosToken, macToken, legacyToken]);
  assert.equal(bodies.find((b) => b.token === iosToken).environment, 'sandbox');
  assert.equal(bodies.find((b) => b.token === macToken).environment, 'production');
  assert.ok(!('environment' in bodies.find((b) => b.token === legacyToken)), 'an app that sends no environment leaves the choice to the relay');

  // Registering again from a TestFlight build of the same install updates the row.
  hits.splice(0);
  assert.equal((await w.bob.post('/push/devices', { platform: 'ios', token: iosToken, environment: 'production' })).status, 201);
  assert.deepEqual(await deliverPush(t, [w.ids.bob], { title: 'T', body: 'B', url: 'http://localhost/u', tag: 'thread-9' }), { sent: 3, dropped: 0, failed: 0 });
  const ios = hits.map((h) => JSON.parse(h.body.toString())).filter((b) => b.token === iosToken);
  assert.deepEqual(ios.map((b) => b.environment), ['production']);
});

test('a mention reaches the phone of someone online but not their Mac, which shows the realtime copy', async () => {
  t = makeTestApp({ pushRelayUrl: `${base}/relay` });
  const w = await world(t);
  const phone = 'e'.repeat(64);
  const mac = 'f'.repeat(64);
  subscribe(t, w.ids.dan, 'relay', phone, 'ios');
  subscribe(t, w.ids.dan, 'relay', mac, 'macos');
  subscribe(t, w.ids.bob, 'relay', 'a1'.repeat(32), 'macos');
  const online = new Set([w.ids.dan]);
  t.deps.hub.isOnline = (id: number) => online.has(id);

  await newThread(w.admin, w.pub, { title: 'Launch', recipients: [w.ids.bob], content: `hey ${mention('Dan', w.ids.dan)}` });
  // Wait for a third hit that must never come.
  const tokens = (await waitForHits(3, 750)).map((h) => JSON.parse(h.body.toString()).token).sort();
  assert.deepEqual(tokens, ['a1'.repeat(32), phone].sort(), "offline bob's Mac gets it; online dan's Mac doesn't");
  assert.ok(!tokens.includes(mac));
});
