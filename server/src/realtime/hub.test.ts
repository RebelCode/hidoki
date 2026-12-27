import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';
import { startServer } from '../server.ts';
import { Client, TEST_SETUP_CODE, testConfig } from '../testing.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
let base: string;
const config = testConfig({ port: 0 });

before(async () => {
  srv = await startServer(config, { hostname: '127.0.0.1' });
  base = `http://127.0.0.1:${srv.port}`;
});
after(async () => {
  await srv.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});

const http = () => new Client({ request: (url, init) => fetch(base + url, init) });

type Msg = { type: string; workspaceId: number | null; data: any };

function connect(headers: Record<string, string> = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/v1/ws`, { headers });
  const messages: Msg[] = [];
  const waiters: Array<() => void> = [];
  ws.on('message', (raw) => {
    messages.push(JSON.parse(String(raw)));
    waiters.splice(0).forEach((w) => w());
  });
  const next = (type: string, timeout = 2000) =>
    new Promise<Msg>((resolve, reject) => {
      const check = () => {
        const i = messages.findIndex((m) => m.type === type);
        if (i >= 0) return resolve(messages.splice(i, 1)[0]!);
        waiters.push(check);
      };
      setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeout).unref();
      check();
    });
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  return { ws, messages, next, closed, opened: new Promise((r) => ws.once('open', r)) };
}

test('ws auth, publish only to users who can see the object, typing relay', async () => {
  const admin = http();
  const setup = await admin.post('/setup', { name: 'Ada', email: 'admin@example.com', password: 'password123', workspaceName: 'Acme', setupCode: TEST_SETUP_CODE });
  assert.equal(setup.status, 201);
  const wsId = setup.json.workspace.id;
  const inv = await admin.post(`/workspaces/${wsId}/invites`, { email: 'bob@example.com' });
  const bob = http();
  const accepted = await bob.post(`/invites/${inv.json.link.split('/invite/')[1]}/accept`, { name: 'Bob', password: 'password123' });
  assert.equal(accepted.status, 200);

  const adminWs = connect({ cookie: admin.cookie! });
  const ready = await adminWs.next('ready');
  assert.equal(ready.data.userId, setup.json.user.id);

  const bobWs = connect();
  await bobWs.opened;
  bobWs.ws.send(JSON.stringify({ type: 'auth', token: accepted.json.token }));
  assert.equal((await bobWs.next('ready')).data.userId, accepted.json.user.id);
  assert.equal((await adminWs.next('presence')).data.online, true);

  const priv = await admin.post(`/workspaces/${wsId}/channels`, { name: 'Private', public: false });
  const created = await adminWs.next('channel.created');
  assert.equal(created.data.id, priv.json.channel.id);
  assert.equal(created.workspaceId, wsId);

  const pub = await admin.post(`/workspaces/${wsId}/channels`, { name: 'Public' });
  const bobCreated = await bobWs.next('channel.created');
  assert.equal((await adminWs.next('channel.created')).data.id, pub.json.channel.id);
  assert.equal(bobCreated.data.id, pub.json.channel.id);
  assert.equal(bobWs.messages.some((m) => m.type === 'channel.created' && m.data.id === priv.json.channel.id), false);

  const now = Math.floor(Date.now() / 1000);
  srv.db.prepare('INSERT INTO threads (id, workspace_id, channel_id, creator, title, posted_at, last_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(900, wsId, pub.json.channel.id, setup.json.user.id, 'Open thread', now, now);
  srv.db.prepare('INSERT INTO threads (id, workspace_id, channel_id, creator, title, posted_at, last_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(901, wsId, priv.json.channel.id, setup.json.user.id, 'Hidden thread', now, now);
  adminWs.ws.send(JSON.stringify({ type: 'typing', threadId: 901 }));
  adminWs.ws.send(JSON.stringify({ type: 'typing', threadId: 900 }));
  const typing = await bobWs.next('typing');
  assert.deepEqual(typing.data, { userId: setup.json.user.id, threadId: 900 });
  assert.equal(adminWs.messages.some((m) => m.type === 'typing'), false);

  bobWs.ws.send(JSON.stringify({ type: 'ping' }));
  await bobWs.next('pong');

  const bad = connect();
  await bad.opened;
  bad.ws.send(JSON.stringify({ type: 'auth', token: 'not-a-token' }));
  assert.equal(await bad.closed, 4001);

  const foreign = connect({ cookie: admin.cookie!, origin: 'https://evil.example.com' });
  await foreign.opened;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(foreign.messages.some((m) => m.type === 'ready'), false);
  foreign.ws.close();

  bobWs.ws.close();
  assert.equal((await adminWs.next('presence')).data.online, false);
  adminWs.ws.close();
});

const closedWithin = (c: { closed: Promise<number> }, ms = 1000) =>
  Promise.race([c.closed, new Promise<string>((r) => setTimeout(() => r('still open'), ms).unref())]);

test('ending a session or token closes its sockets right away', async () => {
  const login = async () => {
    const c = http();
    const res = await c.post('/auth/login', { email: 'admin@example.com', password: 'password123' });
    assert.equal(res.status, 200);
    return { c, token: res.json.token as string };
  };

  const a = await login();
  const aWs = connect({ cookie: a.c.cookie! });
  await aWs.next('ready');
  const other = await login();
  const otherWs = connect({ cookie: other.c.cookie! });
  await otherWs.next('ready');
  assert.equal((await a.c.post('/auth/logout')).status, 200);
  assert.equal(await closedWithin(aWs), 4001);
  assert.equal(otherWs.ws.readyState, WebSocket.OPEN);

  const created = await other.c.post('/me/tokens', { name: 'bot' });
  const botWs = connect();
  await botWs.opened;
  botWs.ws.send(JSON.stringify({ type: 'auth', token: created.json.token }));
  await botWs.next('ready');
  assert.equal((await other.c.del(`/me/tokens/${created.json.apiToken.id}`)).status, 200);
  assert.equal(await closedWithin(botWs), 4001);

  const b = await login();
  const bWs = connect({ cookie: b.c.cookie! });
  await bWs.next('ready');
  const ci = await other.c.post('/me/tokens', { name: 'ci' });
  const ciWs = connect();
  await ciWs.opened;
  ciWs.ws.send(JSON.stringify({ type: 'auth', token: ci.json.token }));
  await ciWs.next('ready');
  const changed = await other.c.post('/me/password', { currentPassword: 'password123', newPassword: 'password123' });
  assert.equal(changed.status, 200);
  assert.equal(await closedWithin(bWs), 4001);
  assert.equal(await closedWithin(ciWs), 4001);
  assert.equal(otherWs.ws.readyState, WebSocket.OPEN);

  srv.db.prepare('DELETE FROM sessions').run();
  srv.hub.sweep();
  assert.equal(await closedWithin(otherWs), 4001);
});

test('an upgrade for anything but the socket path is dropped', async () => {
  for (const target of ['//', 'http://a:99999/', '/elsewhere']) {
    const reply = await new Promise<string>((resolve, reject) => {
      let text = '';
      const s = net.connect(srv.port, '127.0.0.1', () => s.write(`GET ${target} HTTP/1.1\r\nHost: chat.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
      s.setTimeout(2000, () => s.destroy(new Error(`${target} was left open`)));
      s.on('data', (d) => (text += d)).on('close', () => resolve(text)).on('error', reject);
    });
    assert.equal(reply, '', target);
  }
  assert.equal((await http().get('/setup-status')).status, 200);
});

test('malformed frames and cookies never take the server down', async () => {
  const bad = connect({ cookie: 'hidoki_session=%E0%A4%A' });
  await bad.opened;
  for (const frame of ['null', '[]', '"text"', '42', 'true', '{"type":"typing","threadId":{"x":1}}', '{"type":"auth","token":{"a":1}}']) {
    bad.ws.send(frame);
  }
  const res = await fetch(`http://127.0.0.1:${srv.port}/api/v1/setup-status`, { headers: { cookie: 'hidoki_session=%E0%A4%A' } });
  assert.equal(res.status, 200);
  const login = await http().post('/auth/login', { email: 'admin@example.com', password: 'password123' });
  const good = connect();
  await good.opened;
  good.ws.send('null');
  good.ws.send(JSON.stringify({ type: 'auth', token: login.json.token }));
  assert.equal((await good.next('ready')).data.userId, login.json.user.id);
  good.ws.send('[]');
  good.ws.send(JSON.stringify({ type: 'ping' }));
  await good.next('pong');
  good.ws.close();
  bad.ws.close();
});
