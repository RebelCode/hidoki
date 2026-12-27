import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, test } from 'node:test';
import { LEGACY_WEBHOOK_EVENT_HEADER, LEGACY_WEBHOOK_SIGNATURE_HEADER } from '../legacy.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { checkWebhookUrl, emitWebhookEvent, isBlockedIp, registerOutgoingWebhooks, type DeliveryResult } from './outgoing-webhooks.ts';

let t: ReturnType<typeof makeTestApp>;
const servers: http.Server[] = [];
beforeEach(() => (t = makeTestApp({ allowHttpWebhooks: true })));
afterEach(async () => {
  t.cleanup();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.close(r); s.closeAllConnections(); })));
});

type Seen = { body: string; headers: http.IncomingHttpHeaders };

async function listen(handler: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen[]) => void) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ body: Buffer.concat(chunks).toString(), headers: req.headers });
      handler(req, res, seen);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, port: (server.address() as AddressInfo).port };
}

async function world() {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const ann = await inviteUser(t, admin, ws.id, 'ann@example.com');
  const bob = await inviteUser(t, admin, ws.id, 'bob@example.com');
  return { admin, adminUser, ws, ann, bob };
}

function addHook(_admin: unknown, wsId: number, targetUrl: string, events = ['message.created']) {
  const secret = `secret-${Math.random().toString(36).slice(2)}`;
  const admin = t.db.prepare('SELECT id FROM users WHERE email = ?').get('admin@example.com') as { id: number };
  const res = t.db.prepare(
    'INSERT INTO outgoing_webhooks (workspace_id, target_url, events, secret, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0)',
  ).run(wsId, targetUrl, JSON.stringify(events), secret, admin.id);
  return { webhook: { id: Number(res.lastInsertRowid) }, secret };
}

function collect(opts: Parameters<typeof registerOutgoingWebhooks>[1] = {}) {
  const results: DeliveryResult[] = [];
  const service = registerOutgoingWebhooks(t.deps, { allowPrivateNetwork: true, retryDelaysMs: [5, 5, 5], onResult: (r) => results.push(r), ...opts });
  return { results, service };
}

test('isBlockedIp blocks private, loopback, link-local, metadata and embedded-v4 forms, and allows public addresses', () => {
  const blocked = [
    '127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1',
    '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '2001:db8::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', '2002:a9fe:a9fe::',
  ];
  const allowed = ['8.8.8.8', '93.184.216.34', '172.32.0.1', '172.15.255.255', '100.63.255.255', '2606:4700:4700::1111', '::ffff:8.8.8.8', '2002:0808:0808::'];
  assert.ok(blocked.length > 20 && allowed.length > 5);
  for (const ip of blocked) assert.equal(isBlockedIp(ip), true, ip);
  for (const ip of allowed) assert.equal(isBlockedIp(ip), false, ip);
  assert.equal(isBlockedIp('not-an-ip'), true);
});

test('checkWebhookUrl enforces https, no credentials, no literal private hosts', () => {
  assert.throws(() => checkWebhookUrl('http://example.com/h', { allowHttp: false }), /https/);
  assert.doesNotThrow(() => checkWebhookUrl('http://example.com/h', { allowHttp: true }));
  assert.doesNotThrow(() => checkWebhookUrl('https://example.com/h', { allowHttp: false }));
  assert.throws(() => checkWebhookUrl('ftp://example.com', { allowHttp: true }), /https/);
  assert.throws(() => checkWebhookUrl('https://user:pw@example.com/', { allowHttp: false }), /credentials/);
  for (const u of ['https://127.0.0.1/', 'https://[::1]/', 'https://169.254.169.254/latest/meta-data', 'https://2130706433/', 'https://0x7f.1/', 'https://[::ffff:10.0.0.1]/']) {
    assert.throws(() => checkWebhookUrl(u, { allowHttp: false }), /private/, u);
  }
  assert.throws(() => checkWebhookUrl('nonsense', { allowHttp: false }), /valid URL/);
});

test('creating hooks: admin only, validated, secret shown once', async () => {
  const strict = makeTestApp();
  try {
    const { admin, workspace: ws } = await setupAdmin(strict);
    const user = await inviteUser(strict, admin, ws.id, 'ann@example.com');
    const url = `/workspaces/${ws.id}/webhooks/outgoing`;
    assert.equal((await user.client.post(url, { targetUrl: 'https://example.com/h', events: ['message.created'] })).status, 403);
    assert.equal((await admin.post(url, { targetUrl: 'http://example.com/h', events: ['message.created'] })).status, 400);
    assert.equal((await admin.post(url, { targetUrl: 'https://10.0.0.1/h', events: ['message.created'] })).status, 400);
    assert.equal((await admin.post(url, { targetUrl: 'https://example.com/h', events: [] })).status, 400);
    assert.equal((await admin.post(url, { targetUrl: 'https://example.com/h', events: ['user.deleted'] })).status, 400);
    const ok = await admin.post(url, { targetUrl: 'https://example.com/h', events: ['message.created', 'message.created'] });
    assert.equal(ok.status, 201);
    assert.ok(ok.json.secret.length >= 40);
    assert.deepEqual(ok.json.webhook.events, ['message.created']);
    const list = await admin.get(url);
    assert.equal(list.json.webhooks.length, 1);
    assert.equal(JSON.stringify(list.json).includes(ok.json.secret), false);
    assert.equal((await user.client.get(url)).status, 403);
    assert.equal((await admin.del(`${url}/${ok.json.webhook.id}`)).status, 200);
    assert.equal((await admin.del(`${url}/${ok.json.webhook.id}`)).status, 404);
  } finally {
    strict.cleanup();
  }
});

test('delivery is signed with HMAC-SHA256 and carries the event', async () => {
  const { admin, adminUser, ws, ann } = await world();
  const { results, service } = collect();
  const { seen, port } = await listen((_req, res) => res.writeHead(204).end());
  const hook = addHook(admin, ws.id, `http://127.0.0.1:${port}/in`);
  const conv = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  await ann.client.post(`/conversations/${conv.id}/messages`, { content: 'hello hooks' });
  await service.idle();

  assert.equal(seen.length, 1);
  const { body, headers } = seen[0]!;
  const expected = `sha256=${createHmac('sha256', hook.secret).update(body).digest('hex')}`;
  assert.equal(headers['x-hidoki-signature'], expected);
  assert.notEqual(headers['x-hidoki-signature'], `sha256=${createHmac('sha256', 'wrong').update(body).digest('hex')}`);
  assert.equal(headers['x-hidoki-event'], 'message.created');
  // Compat: receivers written before the rename still get the old header names, same values.
  assert.equal(headers[LEGACY_WEBHOOK_SIGNATURE_HEADER], expected);
  assert.equal(headers[LEGACY_WEBHOOK_EVENT_HEADER], 'message.created');
  const payload = JSON.parse(body);
  assert.equal(payload.event, 'message.created');
  assert.equal(payload.workspaceId, ws.id);
  assert.equal(payload.data.content, 'hello hooks');
  assert.deepEqual(results.map((r) => [r.ok, r.attempts]), [[true, 1]]);
});

test('hooks only get the events they subscribed to', async () => {
  const { admin, adminUser, ws, ann } = await world();
  const { service } = collect();
  const { seen, port } = await listen((_req, res) => res.writeHead(200).end());
  addHook(admin, ws.id, `http://127.0.0.1:${port}/`, ['thread.created']);
  const conv = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  await ann.client.post(`/conversations/${conv.id}/messages`, { content: 'nope' });
  await service.idle();
  assert.equal(seen.length, 0);
});

test('conversation messages reach a hook only when its admin is a member of the conversation', async () => {
  const { admin, ws, ann, bob } = await world();
  const { service } = collect();
  const { seen, port } = await listen((_req, res) => res.writeHead(200).end());
  addHook(admin, ws.id, `http://127.0.0.1:${port}/`);
  const conv = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [bob.user.id] })).json.conversation;
  await ann.client.post(`/conversations/${conv.id}/messages`, { content: 'private chat' });
  await service.idle();
  assert.equal(seen.length, 0);
});

test('thread and comment events respect channel visibility for the hook creator', async () => {
  const { admin, adminUser, ws, ann } = await world();
  const { service } = collect();
  const { seen, port } = await listen((_req, res) => res.writeHead(200).end());
  addHook(admin, ws.id, `http://127.0.0.1:${port}/`, ['thread.created', 'comment.created']);
  const pub = (await ann.client.post(`/workspaces/${ws.id}/channels`, { name: 'Open' })).json.channel;
  const priv = (await ann.client.post(`/workspaces/${ws.id}/channels`, { name: 'Closed', public: false })).json.channel;
  const shared = (await ann.client.post(`/workspaces/${ws.id}/channels`, { name: 'Shared', public: false, userIds: [adminUser.id] })).json.channel;
  for (const [channelId, tag] of [[pub.id, 'public'], [priv.id, 'private'], [shared.id, 'shared']] as const) {
    emitWebhookEvent(t.db, { event: 'thread.created', workspaceId: ws.id, channelId, data: { tag } });
  }
  emitWebhookEvent(t.db, { event: 'message.created', workspaceId: ws.id, channelId: pub.id, data: { tag: 'wrong event' } });
  await service.idle();
  assert.deepEqual(seen.map((s) => JSON.parse(s.body).data.tag).sort(), ['public', 'shared']);

  t.db.prepare("UPDATE workspace_users SET role = 'USER' WHERE user_id = ?").run(adminUser.id);
  emitWebhookEvent(t.db, { event: 'thread.created', workspaceId: ws.id, channelId: pub.id, data: { tag: 'demoted' } });
  await service.idle();
  assert.equal(seen.length, 2);
});

test('SSRF: private targets are blocked by default and no request is made', async () => {
  const { admin, adminUser, ws, ann } = await world();
  const { results, service } = collect({ allowPrivateNetwork: false });
  const { seen, port } = await listen((_req, res) => res.writeHead(200).end());
  addHook(admin, ws.id, `http://127.0.0.1:${port}/`);
  const conv = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  await ann.client.post(`/conversations/${conv.id}/messages`, { content: 'x' });
  await service.idle();
  assert.equal(seen.length, 0);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.ok, false);
  assert.equal(results[0]!.attempts, 1);
  assert.match(results[0]!.error ?? '', /private or reserved/);
});

test('SSRF: a hostname resolving to a private address, even among public ones, is blocked', async () => {
  const { admin, adminUser, ws, ann } = await world();
  for (const answers of [[{ address: '10.0.0.5', family: 4 }], [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }]]) {
    const { results, service } = collect({ allowPrivateNetwork: false, lookup: async () => answers });
    addHook(admin, ws.id, 'http://hooks.example.com/in');
    const conv = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
    await ann.client.post(`/conversations/${conv.id}/messages`, { content: 'x' });
    await service.idle();
    assert.equal(results.at(-1)?.ok, false);
    assert.match(results.at(-1)?.error ?? '', /private or reserved/);
    t.db.prepare('DELETE FROM outgoing_webhooks').run();
  }
});

test('the connection is pinned to the resolved address, not re-resolved', async () => {
  const { admin, adminUser, ws, ann } = await world();
  const { results, service } = collect({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  const { seen, port } = await listen((_req, res) => res.writeHead(200).end());
  addHook(admin, ws.id, `http://pinned.invalid:${port}/in`);
  const conv = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  await ann.client.post(`/conversations/${conv.id}/messages`, { content: 'x' });
  await service.idle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.headers.host, `pinned.invalid:${port}`);
  assert.equal(results[0]!.ok, true);
});

test('redirects are never followed', async () => {
  const { admin, adminUser, ws, ann } = await world();
  const { results, service } = collect({ retryDelaysMs: [5, 5, 5] });
  const target = await listen((_req, res) => res.writeHead(200).end());
  const redirector = await listen((_req, res) => res.writeHead(302, { location: `http://127.0.0.1:${target.port}/stolen` }).end());
  addHook(admin, ws.id, `http://127.0.0.1:${redirector.port}/`);
  const conv = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  await ann.client.post(`/conversations/${conv.id}/messages`, { content: 'x' });
  await service.idle();
  assert.equal(redirector.seen.length, 1);
  assert.equal(target.seen.length, 0);
  assert.deepEqual([results[0]!.ok, results[0]!.status, results[0]!.attempts], [false, 302, 1]);
});

test('retries 5xx with backoff up to three times, never retries 4xx, times out slow targets', async () => {
  const { admin, adminUser, ws, ann } = await world();
  const conv = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  const send = async () => ann.client.post(`/conversations/${conv.id}/messages`, { content: 'x' });

  let calls = 0;
  const flaky = await listen((_req, res) => res.writeHead(++calls < 3 ? 503 : 200).end());
  let c = collect();
  addHook(admin, ws.id, `http://127.0.0.1:${flaky.port}/`);
  await send();
  await c.service.idle();
  assert.deepEqual([c.results[0]!.ok, c.results[0]!.attempts], [true, 3]);

  t.db.prepare('DELETE FROM outgoing_webhooks').run();
  const dead = await listen((_req, res) => res.writeHead(500).end());
  c = collect();
  addHook(admin, ws.id, `http://127.0.0.1:${dead.port}/`);
  await send();
  await c.service.idle();
  assert.deepEqual([c.results[0]!.ok, c.results[0]!.attempts, dead.seen.length], [false, 4, 4]);

  t.db.prepare('DELETE FROM outgoing_webhooks').run();
  const gone = await listen((_req, res) => res.writeHead(404).end());
  c = collect();
  addHook(admin, ws.id, `http://127.0.0.1:${gone.port}/`);
  await send();
  await c.service.idle();
  assert.deepEqual([c.results[0]!.ok, c.results[0]!.attempts, gone.seen.length], [false, 1, 1]);

  t.db.prepare('DELETE FROM outgoing_webhooks').run();
  const slow = await listen(() => {});
  c = collect({ timeoutMs: 80, retryDelaysMs: [5] });
  addHook(admin, ws.id, `http://127.0.0.1:${slow.port}/`);
  await send();
  await c.service.idle();
  assert.deepEqual([c.results[0]!.ok, c.results[0]!.attempts, slow.seen.length], [false, 2, 2]);
  assert.match(c.results[0]!.error ?? '', /abort|timeout/i);
});

test('retries recheck access and the hook itself before every attempt', async () => {
  const { admin, adminUser, ws, ann } = await world();
  const conv = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  const send = () => ann.client.post(`/conversations/${conv.id}/messages`, { content: 'private body' });

  const lose = await listen((_req, res) => {
    t.db.prepare('DELETE FROM conversation_users WHERE conversation_id = ? AND user_id = ?').run(conv.id, adminUser.id);
    res.writeHead(503).end();
  });
  let c = collect();
  addHook(admin, ws.id, `http://127.0.0.1:${lose.port}/`);
  await send();
  await c.service.idle();
  assert.equal(lose.seen.length, 1);
  assert.equal(c.results[0]!.ok, false);

  t.db.prepare('INSERT INTO conversation_users (conversation_id, user_id) VALUES (?, ?)').run(conv.id, adminUser.id);
  t.db.prepare('DELETE FROM outgoing_webhooks').run();
  const gone = await listen((_req, res) => {
    t.db.prepare('DELETE FROM outgoing_webhooks').run();
    res.writeHead(503).end();
  });
  c = collect();
  addHook(admin, ws.id, `http://127.0.0.1:${gone.port}/`);
  await send();
  await c.service.idle();
  assert.equal(gone.seen.length, 1);
});

test('native system rows never reach a comment.created hook, real comments do', async () => {
  const { admin, ws, ann } = await world();
  const { service } = collect();
  const { seen, port } = await listen((_req, res) => res.writeHead(200).end());
  addHook(admin, ws.id, `http://127.0.0.1:${port}/`, ['comment.created']);
  const ch = (await ann.client.post(`/workspaces/${ws.id}/channels`, { name: 'Open' })).json.channel;
  const th = (await ann.client.post(`/channels/${ch.id}/threads`, { title: 'Plan', content: 'body' })).json.thread;
  await ann.client.post(`/threads/${th.id}/comments`, { content: 'a real reply' });
  await ann.client.post(`/threads/${th.id}/pin`);
  await ann.client.post(`/threads/${th.id}/close`);
  await service.idle();
  assert.equal((t.db.prepare('SELECT count(*) AS n FROM comments WHERE thread_id = ? AND system_message IS NOT NULL').get(th.id) as any).n, 2);
  assert.deepEqual(seen.map((s) => JSON.parse(s.body).data.content), ['a real reply']);
});
