import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';
import { issueCredential } from '../auth/credentials.ts';
import { now, run } from '../db/db.ts';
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

function connect(token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/v1/ws`);
  const messages: Msg[] = [];
  const waiters: Array<() => void> = [];
  ws.on('message', (raw) => {
    messages.push(JSON.parse(String(raw)));
    waiters.splice(0).forEach((w) => w());
  });
  ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
  const next = (match: (m: Msg) => boolean, timeout = 2000) =>
    new Promise<Msg>((resolve, reject) => {
      const check = () => {
        const m = messages.find(match);
        if (m) return resolve(m);
        waiters.push(check);
      };
      setTimeout(() => reject(new Error('timed out')), timeout).unref();
      check();
    });
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  return { ws, messages, next, closed };
}

const closedWithin = (c: { closed: Promise<number> }, ms = 1000) =>
  Promise.race([c.closed, new Promise<string>((r) => setTimeout(() => r('still open'), ms).unref())]);

let ctx: { admin: Client; adminId: number; wsId: number; token: string };

test('setup', async () => {
  const admin = http();
  const setup = await admin.post('/setup', { name: 'Ada', email: 'scoped@example.com', password: 'correct horse', workspaceName: 'Acme', setupCode: TEST_SETUP_CODE });
  assert.equal(setup.status, 201);
  ctx = { admin, adminId: setup.json.user.id, wsId: setup.json.workspace.id, token: setup.json.token };
});

test('a PAT limited to one channel receives nothing from other channels on the WebSocket', async () => {
  const { admin, adminId, wsId } = ctx;
  const a = (await admin.post(`/workspaces/${wsId}/channels`, { name: 'Allowed' })).json.channel.id as number;
  const b = (await admin.post(`/workspaces/${wsId}/channels`, { name: 'Other' })).json.channel.id as number;
  const narrow = issueCredential(srv.db, { userId: adminId, kind: 'pat', scopes: ['events:read', 'threads:read', 'channels:read'], channelIds: [a] });
  const session = connect(ctx.token);
  const scoped = connect(narrow.token);
  await session.next((m) => m.type === 'ready');
  assert.equal((await scoped.next((m) => m.type === 'ready')).data.userId, adminId);

  const hidden = (await admin.post(`/channels/${b}/threads`, { title: 'Elsewhere', content: 'x' })).json.thread.id as number;
  const shown = (await admin.post(`/channels/${a}/threads`, { title: 'Here', content: 'y' })).json.thread.id as number;
  await session.next((m) => m.type === 'thread.created' && m.data.id === shown);
  await scoped.next((m) => m.type === 'thread.created' && m.data.id === shown);
  assert.ok(session.messages.some((m) => m.type === 'thread.created' && m.data.id === hidden), 'the session should see both channels');
  await new Promise((r) => setTimeout(r, 50));
  const leaked = scoped.messages.filter((m) => !['ready'].includes(m.type) && (m.data?.channelId ?? m.data?.id) !== a && m.data?.channelId !== a);
  assert.deepEqual(leaked.map((m) => m.type), [], 'events from outside the channel list reached the scoped socket');
  session.ws.close();
  scoped.ws.close();
});

test('a workspace-bound or channel-limited credential sees presence only inside its limits', async () => {
  const { admin, adminId, wsId } = ctx;
  const join = async (workspace: number, email: string) => {
    const inv = await admin.post(`/workspaces/${workspace}/invites`, { email });
    assert.equal(inv.status, 201);
    const accepted = await http().post(`/invites/${inv.json.link.split('/invite/')[1]}/accept`, { name: email.split('@')[0], password: 'correct horse' });
    assert.equal(accepted.status, 200);
    return { id: accepted.json.user.id as number, token: accepted.json.token as string };
  };
  const other = (await admin.post('/workspaces', { name: 'Side' })).json.workspace.id as number;
  const carol = await join(other, 'carol@example.com');
  const dave = await join(wsId, 'dave@example.com');
  const carolWs = connect(carol.token);
  const daveWs = connect(dave.token);
  await carolWs.next((m) => m.type === 'ready');
  await daveWs.next((m) => m.type === 'ready');

  const bound = issueCredential(srv.db, { userId: adminId, kind: 'pat', scopes: ['events:read', 'users:read'], workspaceId: wsId });
  const narrow = issueCredential(srv.db, { userId: adminId, kind: 'pat', scopes: ['events:read', 'users:read'], channelIds: [srv.db.prepare('SELECT id FROM channels WHERE workspace_id = ? LIMIT 1').get(wsId)!.id as number] });
  const wide = issueCredential(srv.db, { userId: adminId, kind: 'pat', scopes: ['events:read', 'users:read'] });
  const b = connect(bound.token);
  const n = connect(narrow.token);
  const w = connect(wide.token);
  const online = async (c: ReturnType<typeof connect>) => ((await c.next((m) => m.type === 'ready')).data.online as number[]).sort((x, y) => x - y);
  const sorted = (ids: number[]) => ids.sort((x, y) => x - y);
  assert.deepEqual(await online(w), sorted([adminId, carol.id, dave.id]), 'an unbound credential sees every coworker');
  assert.deepEqual(await online(b), sorted([adminId, dave.id]), 'a workspace-bound credential sees only its workspace');
  assert.deepEqual(await online(n), [], 'a channel-limited credential sees no presence');

  carolWs.ws.close();
  daveWs.ws.close();
  await w.next((m) => m.type === 'presence' && m.data.userId === carol.id && !m.data.online);
  await w.next((m) => m.type === 'presence' && m.data.userId === dave.id && !m.data.online);
  await b.next((m) => m.type === 'presence' && m.data.userId === dave.id && !m.data.online);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(b.messages.some((m) => m.type === 'presence' && m.data.userId === carol.id), false, 'presence leaked across workspaces');
  assert.equal(n.messages.some((m) => m.type === 'presence'), false, 'presence reached a channel-limited credential');
  for (const c of [b, n, w]) c.ws.close();
});

test('a scoped credential without events:read cannot open a socket', async () => {
  const noEvents = issueCredential(srv.db, { userId: ctx.adminId, kind: 'pat', scopes: ['threads:read'] });
  const c = connect(noEvents.token);
  assert.notEqual(await closedWithin(c), 'still open');
  assert.equal(c.messages.some((m) => m.type === 'ready'), false);
});

test('an SSE client that goes away is dropped from the hub', async () => {
  const reader = issueCredential(srv.db, { userId: ctx.adminId, kind: 'pat', scopes: ['events:read'] });
  const abort = new AbortController();
  const res = await fetch(`${base}/api/v1/workspaces/${ctx.wsId}/events/stream`, { headers: { authorization: `Bearer ${reader.token}` }, signal: abort.signal });
  assert.equal(res.status, 200);
  assert.equal(srv.hub.streams.size, 1);
  abort.abort();
  for (let i = 0; i < 50 && srv.hub.streams.size; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(srv.hub.streams.size, 0);
});

test('revoking or expiring a credential closes its socket within one sweep', async () => {
  const revoked = issueCredential(srv.db, { userId: ctx.adminId, kind: 'pat', scopes: ['events:read'] });
  const expiring = issueCredential(srv.db, { userId: ctx.adminId, kind: 'agk', scopes: ['events:read'] });
  const kept = issueCredential(srv.db, { userId: ctx.adminId, kind: 'pat', scopes: ['events:read'] });
  const r = connect(revoked.token);
  const e = connect(expiring.token);
  const k = connect(kept.token);
  for (const c of [r, e, k]) await c.next((m) => m.type === 'ready');
  run(srv.db, 'UPDATE credentials SET revoked_at = ? WHERE id = ?', now(), revoked.id);
  run(srv.db, 'UPDATE credentials SET expires_at = ? WHERE id = ?', now() - 1, expiring.id);
  srv.hub.sweep();
  assert.equal(await closedWithin(r), 4001);
  assert.equal(await closedWithin(e), 4001);
  assert.equal(k.ws.readyState, WebSocket.OPEN);
  k.ws.close();
});
