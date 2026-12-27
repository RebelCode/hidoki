import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { resolveCredential, type Credential } from '../auth/credentials.ts';
import { createAgentRecord } from './agents.ts';
import { one, run, tx } from '../db/db.ts';
import type { Hub } from '../realtime/hub.ts';
import { comment, mention, newThread, world } from '../routes/threads.testkit.ts';
import { Client, inviteUser } from '../testing.ts';
import { eventLogFor } from './event-log.ts';
import { notifyUsers } from './notify.ts';
import { publishNotification } from './push.ts';

// The realtime `notification` event (NATIVE-BRIDGE.md): it reaches the people a notification is
// for, on their own sockets, after the commit, and never enters the event log.

type App = ReturnType<typeof makeApiApp>;
let t: App | undefined;
let relay: Server;
let relayUrl: string;
const relayed: string[] = [];

before(async () => {
  relay = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      relayed.push(JSON.parse(Buffer.concat(chunks).toString()).token);
      res.statusCode = 201;
      res.end();
    });
  });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}/relay`;
});
after(() => new Promise<void>((r) => { relay.close(() => r()); relay.closeAllConnections(); }));
afterEach(() => {
  t?.cleanup();
  t = undefined;
  relayed.splice(0);
});

const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

// Sockets registered straight on the hub, one per (user, credential), recording what each was sent.
function sockets(hub: Hub) {
  const got: { label: string; userId: number; event: any }[] = [];
  const open = (userId: number, credential: Credential | null = null, label = String(userId)) => {
    const ws = { readyState: 1, OPEN: 1, bufferedAmount: 0, send: (p: string) => void got.push({ label, userId, event: JSON.parse(p) }), close() {}, terminate() {}, ping() {} };
    const conn = { ws, userId, credential, alive: true } as any;
    hub.conns.add(conn);
    let set = hub.byUser.get(userId);
    if (!set) hub.byUser.set(userId, (set = new Set()));
    set.add(conn);
  };
  const notifications = () => got.filter((g) => g.event.type === 'notification');
  return {
    open,
    notifications,
    notified: () => [...new Set(notifications().map((g) => g.userId))].sort((a, b) => a - b),
    labels: () => [...new Set(notifications().map((g) => g.label))].sort(),
    clear: () => void got.splice(0),
  };
}

const subscribe = (app: App, userId: number, token: string) => {
  const id = one<{ id: number }>(app.db, 'SELECT coalesce(max(id), 0) + 1 AS id FROM push_subscriptions')!.id;
  run(app.db, "INSERT INTO push_subscriptions (id, user_id, kind, endpoint, keys, platform, created_at) VALUES (?, ?, 'relay', ?, '{}', 'android', 0)", id, userId, token);
};

const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);

test('a thread notification reaches its recipients only: not the actor, a channel member who was not notified, or someone in another workspace', async () => {
  t = makeApiApp();
  const w = await world(t as any);
  const side = (await w.bob.post('/workspaces', { name: 'Side' })).json.workspace.id as number;
  const eve = await inviteUser(t as any, w.bob, side, 'eve@example.com', 'USER');
  const eveId = eve.user.id as number;
  const s = sockets(t.deps.hub);
  for (const id of [...Object.values(w.ids), eveId]) s.open(id);

  const th = await newThread(w.admin, w.pub, { title: 'Launch', recipients: [w.ids.bob], content: `ship it ${mention('Eve', eveId)}` });
  await settle();
  assert.deepEqual(s.notified(), [w.ids.bob], 'only bob: not cara (in the channel), not the admin (the actor), not eve (another workspace)');
  const [only] = s.notifications();
  assert.equal(only!.event.workspaceId, w.ws);
  assert.deepEqual(only!.event.data, {
    title: 'Launch',
    body: 'Ada Admin: ship it @Eve',
    url: `${t.config.publicUrl}/w/${w.ws}/ch/${w.pub}/t/${th.id}`,
    tag: `thread-${th.id}`,
  });

  s.clear();
  assert.deepEqual(await notifyUsers(t.deps, { workspaceId: w.ws, userIds: [eveId], kind: 'mention', title: 'x', body: 'y', url: '/', threadId: th.id }), []);
  await settle(20);
  assert.deepEqual(s.notified(), [], 'a user outside the workspace is dropped even when named directly');
});

test('online recipients get the realtime copy without a push; mentions get both; muted and snoozed people get neither', async () => {
  t = makeApiApp({ pushRelayUrl: relayUrl });
  const w = await world(t as any);
  for (const [name, id] of Object.entries(w.ids)) subscribe(t, id, `token-${name}`);
  const s = sockets(t.deps.hub);
  s.open(w.ids.bob);
  s.open(w.ids.cara);

  const th = await newThread(w.admin, w.pub, { recipients: [w.ids.bob, w.ids.dan], content: `hey ${mention('Cara', w.ids.cara)}` });
  await settle(150);
  assert.deepEqual(s.notified(), sorted([w.ids.bob, w.ids.cara]), 'both online recipients get it live');
  assert.deepEqual(relayed.sort(), ['token-cara', 'token-dan'], 'push: offline dan, and online cara because she was mentioned');

  s.clear();
  relayed.splice(0);
  await w.bob.post(`/threads/${th.id}/mute`, { until: Math.floor(Date.now() / 1000) + 600 });
  run(t.db, 'UPDATE users SET snooze_until = ? WHERE id = ?', Math.floor(Date.now() / 1000) + 600, w.ids.cara);
  s.open(w.ids.admin);
  await comment(w.dan, th.id, { recipients: [w.ids.bob, w.ids.cara, w.ids.admin] });
  await settle(150);
  assert.deepEqual(s.notified(), [w.ids.admin], 'muted bob and snoozed cara get no realtime copy');

  relayed.splice(0);
  for (const id of [w.ids.bob, w.ids.admin]) t.deps.hub.byUser.delete(id);
  await comment(w.dan, th.id, { recipients: [w.ids.bob, w.ids.cara, w.ids.admin], content: `ping ${mention('Cara', w.ids.cara)}` });
  await settle(150);
  assert.deepEqual(relayed, ['token-admin'], 'no push for muted bob offline or snoozed cara mentioned; control: offline admin is pushed');
});

test('a direct message notifies the other participant, not the sender or anyone outside the conversation', async () => {
  t = makeApiApp();
  const w = await world(t as any);
  const s = sockets(t.deps.hub);
  for (const id of Object.values(w.ids)) s.open(id);
  const dm = await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] });
  assert.equal(dm.status, 201, JSON.stringify(dm.json));
  const conversationId = dm.json.conversation.id as number;
  s.clear();
  const sent = await w.admin.post(`/conversations/${conversationId}/messages`, { content: 'lunch?' });
  assert.equal(sent.status, 201, JSON.stringify(sent.json));
  await settle();
  assert.deepEqual(s.notified(), [w.ids.bob]);
  assert.equal(s.notifications()[0]!.event.data.tag, `conversation-${conversationId}`);
});

test('a scoped credential never receives notifications, even its own user\'s', async () => {
  t = makeApiApp();
  const w = await world(t as any);
  const token = t.mint(w.ids.bob, { kind: 'pat', workspaceId: w.ws, scopes: ['events:read', 'threads:read', 'messages:read', 'inbox:read', 'users:read', 'channels:read'] });
  const r = resolveCredential(t.db, token, 'api');
  assert.equal(r?.status, 'ok');
  const s = sockets(t.deps.hub);
  s.open(w.ids.bob, null, 'session');
  s.open(w.ids.bob, (r as { credential: Credential }).credential, 'scoped');
  await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  await settle();
  assert.deepEqual(s.labels(), ['session']);
});

test('notifications are ephemeral: never logged, so a reconnect cannot replay them', async () => {
  t = makeApiApp();
  const w = await world(t as any);
  const s = sockets(t.deps.hub);
  s.open(w.ids.bob);
  await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  await settle();
  assert.equal(s.notified().length, 1, 'control: the notification was sent live');
  assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM events WHERE type = 'notification'")!.n, 0);
  assert.ok(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM events WHERE type = 'thread.created'")!.n > 0, 'control: the thread itself is in the log');
  assert.throws(() => eventLogFor(t!.db).record({ type: 'notification', workspaceId: w.ws, data: {}, audience: { users: [w.ids.bob] } }), /ephemeral/);
});

test('a notification goes out after the commit, and not at all when the write rolls back', async () => {
  t = makeApiApp();
  const w = await world(t as any);
  const s = sockets(t.deps.hub);
  s.open(w.ids.bob);
  const payload = { title: 'T', body: 'B', url: '/', tag: 'x' };
  let pending: Promise<void> | undefined;
  assert.throws(() => tx(t!.db, () => {
    pending = publishNotification(t!.deps, w.ws, [w.ids.bob], payload);
    throw new Error('commit failed');
  }), /commit failed/);
  await pending;
  assert.deepEqual(s.notified(), [], 'a rolled-back write sent a notification');

  tx(t.db, () => {
    pending = publishNotification(t!.deps, w.ws, [w.ids.bob], payload);
    assert.deepEqual(s.notified(), [], 'nothing before the commit');
  });
  await pending;
  assert.deepEqual(s.notified(), [w.ids.bob]);
});

test('a device push still goes out when the realtime copy fails', async () => {
  t = makeApiApp({ pushRelayUrl: relayUrl });
  const w = await world(t as any);
  subscribe(t, w.ids.bob, 'token-bob');
  const hub = t.deps.hub;
  const publish = hub.publish.bind(hub);
  hub.publish = (userIds, event) => {
    if (event.type === 'notification') throw new Error('hub down');
    publish(userIds, event);
  };
  const th = await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  await settle(150);
  assert.deepEqual(relayed, ['token-bob'], 'a thread notification');

  relayed.splice(0);
  const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.cara, name: 'Docs Bot', channelIds: [w.pub] });
  run(t.db, "UPDATE workspace_users SET role = 'USER' WHERE user_id = ?", agentId);
  const agent = new Client(t.app);
  agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write', 'approvals:request'] });
  agent.csrf = false;
  const ask = await agent.post(`/workspaces/${w.ws}/approvals`, { title: 'Ship', command: { post: 'x' }, threadId: th.id, approvers: { users: [w.ids.bob] } });
  assert.equal(ask.status, 202, JSON.stringify(ask.json));
  await settle(150);
  assert.deepEqual(relayed, ['token-bob'], 'an approval request');
});

test('an approval request notifies its approvers, not the requesting agent or other members', async () => {
  t = makeApiApp();
  const w = await world(t as any);
  const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.cara, name: 'Docs Bot', channelIds: [w.pub] });
  run(t.db, "UPDATE workspace_users SET role = 'USER' WHERE user_id = ?", agentId);
  const agent = new Client(t.app);
  agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write', 'approvals:request', 'events:read'] });
  agent.csrf = false;
  const th = await newThread(w.admin, w.pub);
  const s = sockets(t.deps.hub);
  for (const id of [...Object.values(w.ids), agentId]) s.open(id);
  const ask = await agent.post(`/workspaces/${w.ws}/approvals`, { title: 'Announce the launch', body: 'Friday', command: { post: 'Friday' }, threadId: th.id, approvers: { users: [w.ids.bob] } });
  assert.equal(ask.status, 202, JSON.stringify(ask.json));
  await settle();
  assert.deepEqual(s.notified(), [w.ids.bob]);
  const n = s.notifications()[0]!.event;
  assert.equal(n.workspaceId, w.ws);
  assert.equal(n.data.title, 'Docs Bot is asking for approval');
  assert.equal(n.data.tag, `approval-${ask.json.id}`);
});

test('in an alerts channel each level decides the push: all, mentions (the default) or none; mute still wins', async () => {
  t = makeApiApp({ pushRelayUrl: relayUrl });
  const w = await world(t as any);
  for (const [name, id] of Object.entries(w.ids)) subscribe(t, id, `token-${name}`);
  await w.admin.patch(`/channels/${w.pub}`, { alerts: true });
  await w.bob.post(`/channels/${w.pub}/notify`, { level: 'all' });
  // cara keeps the default, mentions.
  await w.dan.post(`/channels/${w.pub}/join`);
  await w.dan.post(`/channels/${w.pub}/notify`, { level: 'none' });

  const recipients = [w.ids.bob, w.ids.cara, w.ids.dan];
  const th = await newThread(w.admin, w.pub, { recipients });
  await settle(150);
  assert.deepEqual(relayed.sort(), ['token-bob'], 'a post by a person pushes only to "All posts"');

  relayed.splice(0);
  await comment(w.admin, th.id, { recipients, content: `look ${mention('Cara', w.ids.cara)} ${mention('Dan', w.ids.dan)}` });
  await settle(150);
  assert.deepEqual(relayed.sort(), ['token-bob', 'token-cara'], 'mentions push for cara; dan chose nothing');
  assert.ok(one(t.db, 'SELECT 1 FROM thread_user_state WHERE thread_id = ? AND user_id = ? AND in_inbox = 1', th.id, w.ids.dan),
    'a mention still puts the thread in the Inbox of someone who chose nothing');

  relayed.splice(0);
  await w.bob.post(`/channels/${w.pub}/mute`, { until: Math.floor(Date.now() / 1000) + 600 });
  await comment(w.admin, th.id, { recipients });
  await settle(150);
  assert.deepEqual(relayed, [], 'mute wins over "All posts"');

  relayed.splice(0);
  await w.bob.post(`/channels/${w.pub}/mute`, { until: null });
  await w.admin.patch(`/channels/${w.pub}`, { alerts: false });
  await comment(w.admin, th.id, { recipients });
  await settle(150);
  assert.deepEqual(relayed.sort(), ['token-bob', 'token-cara', 'token-dan'], 'with alerts off the stored levels are ignored');
});
