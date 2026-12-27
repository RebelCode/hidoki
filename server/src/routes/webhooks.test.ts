import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, test } from 'node:test';
import { hashToken } from '../auth/crypto.ts';
import { registerOutgoingWebhooks, type DeliveryResult } from '../services/outgoing-webhooks.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

async function world() {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const ann = await inviteUser(t, admin, ws.id, 'ann@example.com');
  const bob = await inviteUser(t, admin, ws.id, 'bob@example.com');
  const channel = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Alerts' })).json.channel;
  return { admin, adminUser, ws, ann, bob, channel };
}

const tokenOf = (json: { token: string }) => json.token;
const incoming = (admin: Awaited<ReturnType<typeof world>>['admin'], wsId: number, body: object) =>
  admin.post(`/workspaces/${wsId}/webhooks/incoming`, body);

test('creating an incoming hook returns the token once and stores only its hash', async () => {
  const { admin, ws, channel, ann } = await world();
  const created = await incoming(admin, ws.id, { name: 'Deploys', channelId: channel.id, avatarUrl: 'https://example.com/a.png' });
  assert.equal(created.status, 201);
  const token = tokenOf(created.json);
  assert.ok(token.length >= 40);
  assert.equal(created.json.url, `http://localhost:8080/api/v1/hooks/${token}`);

  const stored = t.db.prepare('SELECT * FROM incoming_webhooks').all() as Record<string, unknown>[];
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.token_hash, hashToken(token));
  assert.equal(JSON.stringify(stored).includes(token), false);

  const list = await admin.get(`/workspaces/${ws.id}/webhooks/incoming`);
  assert.equal(list.json.webhooks.length, 1);
  assert.equal(JSON.stringify(list.json).includes(token), false);
  assert.equal(list.json.webhooks[0].name, 'Deploys');

  assert.deepEqual((await ann.client.get(`/workspaces/${ws.id}/webhooks/incoming`)).json.webhooks, [], "a member sees none of the admin's hooks");
  assert.equal((await incoming(ann.client, ws.id, { name: 'x', channelId: channel.id })).status, 403);
});

test('incoming hook targets are validated', async () => {
  const { admin, adminUser, ws, ann, channel } = await world();
  const priv = (await ann.client.post(`/workspaces/${ws.id}/channels`, { name: 'Closed', public: false })).json.channel;
  assert.equal((await incoming(admin, ws.id, { name: 'x' })).status, 400);
  assert.equal((await incoming(admin, ws.id, { name: 'x', channelId: channel.id, conversationId: 1 })).status, 400);
  assert.equal((await incoming(admin, ws.id, { name: 'x', channelId: priv.id })).status, 404);
  assert.equal((await incoming(admin, ws.id, { name: 'x', channelId: 9999 })).status, 404);
  assert.equal((await incoming(admin, ws.id, { name: 'x', conversationId: 9999 })).status, 404);
  assert.equal((await incoming(admin, ws.id, { name: 'x', channelId: channel.id, avatarUrl: 'javascript:alert(1)' })).status, 400);
  assert.equal((await incoming(admin, ws.id, { name: '  ', channelId: channel.id })).status, 400);
  const dm = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  assert.equal((await incoming(admin, ws.id, { name: 'x', conversationId: dm.id })).status, 201);
});

test('a channel hook posts a masked thread, then masked comments with threadId', async () => {
  const { admin, adminUser, ws, ann, channel } = await world();
  const token = tokenOf((await incoming(admin, ws.id, { name: 'Deploys', channelId: channel.id, avatarUrl: 'https://example.com/a.png' })).json);
  const anon = t.client();

  const thread = await anon.post(`/hooks/${token}`, { title: 'Build 42 passed', content: 'All green' });
  assert.equal(thread.status, 201);
  const seen = (await ann.client.get(`/threads/${thread.json.threadId}`)).json.thread;
  assert.equal(seen.title, 'Build 42 passed');
  assert.equal(seen.content, 'All green');
  assert.deepEqual(seen.mask, { name: 'Deploys', avatarUrl: 'https://example.com/a.png' });
  const hookUser = t.db.prepare('SELECT user_id FROM incoming_webhooks WHERE token_hash = ?').get(hashToken(token)) as { user_id: number };
  assert.equal(seen.creator, hookUser.user_id);
  assert.equal((t.db.prepare('SELECT kind FROM users WHERE id = ?').get(hookUser.user_id) as { kind: string }).kind, 'integration');

  const comment = await anon.post(`/hooks/${token}`, { threadId: thread.json.threadId, content: 'Deployed' });
  assert.equal(comment.status, 201);
  const comments = (await ann.client.get(`/threads/${thread.json.threadId}/comments`)).json.comments;
  assert.equal(comments.length, 1);
  assert.deepEqual(comments[0].mask, { name: 'Deploys', avatarUrl: 'https://example.com/a.png' });

  assert.equal((await anon.post(`/hooks/${token}`, { content: 'no title' })).status, 400);
  assert.equal((await anon.post(`/hooks/${token}`, { title: 'x' })).status, 400);
  assert.equal((await anon.post(`/hooks/${token}`, { threadId: 9999, content: 'x' })).status, 404);
  const other = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Other' })).json.channel;
  const elsewhere = (await admin.post(`/channels/${other.id}/threads`, { title: 'Elsewhere', content: 'x' })).json.thread;
  assert.equal((await anon.post(`/hooks/${token}`, { threadId: elsewhere.id, content: 'x' })).status, 404);
  assert.equal((await anon.post(`/hooks/not-a-token`, { title: 'x', content: 'x' })).status, 404);

  const hit = t.db.prepare("SELECT count(*) AS n FROM search WHERE kind = 'thread' AND search MATCH 'build'").get() as { n: number };
  assert.equal(hit.n, 1);
});

test('hook threads notify the channel default recipients and mentioned users', async () => {
  const { admin, ws, ann, bob, channel } = await world();
  await admin.patch(`/channels/${channel.id}`, { useDefaultRecipients: true, defaultRecipients: [ann.user.id] });
  const token = tokenOf((await incoming(admin, ws.id, { name: 'Alerts', channelId: channel.id })).json);
  const anon = t.client();
  await anon.post(`/hooks/${token}`, { title: 'Down', content: `[Bob](mention://user/${bob.user.id}) look` });
  const inbox = async (c: typeof ann.client) => (await c.get(`/workspaces/${ws.id}/inbox`)).json;
  assert.equal((await inbox(ann.client)).threads.length, 1);
  assert.equal((await inbox(bob.client)).threads.length, 1);
  const mentions = t.db.prepare("SELECT user_id FROM mentions WHERE target_type = 'thread'").all() as { user_id: number }[];
  assert.deepEqual(mentions.map((m) => m.user_id), [bob.user.id]);
});

test('a conversation hook posts a masked message that notifies members', async () => {
  const { admin, adminUser, ws, ann, bob } = await world();
  const dm = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id, bob.user.id] })).json.conversation;
  const token = tokenOf((await incoming(admin, ws.id, { name: 'Calendar', conversationId: dm.id })).json);
  const anon = t.client();
  const res = await anon.post(`/hooks/${token}`, { content: `Standup now [Bob](mention://user/${bob.user.id}) [Out](mention://user/9999)` });
  assert.equal(res.status, 201);
  const messages = (await ann.client.get(`/conversations/${dm.id}/messages`)).json.messages;
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].mask, { name: 'Calendar', avatarUrl: null });
  assert.equal((await ann.client.get(`/conversations/${dm.id}`)).json.conversation.unread, true);
  assert.equal((await admin.get(`/conversations/${dm.id}`)).json.conversation.unread, true);
  const mentions = t.db.prepare("SELECT user_id FROM mentions WHERE target_type = 'message'").all() as { user_id: number }[];
  assert.deepEqual(mentions.map((m) => m.user_id), [bob.user.id]);
  assert.equal((await anon.post(`/hooks/${token}`, { title: 'ignored title', content: 'again' })).status, 201);
});

test('hooks are rate limited per token', async () => {
  const { admin, adminUser, ws, ann } = await world();
  const dm = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  const a = tokenOf((await incoming(admin, ws.id, { name: 'A', conversationId: dm.id })).json);
  const b = tokenOf((await incoming(admin, ws.id, { name: 'B', conversationId: dm.id })).json);
  const anon = t.client();
  const statuses: number[] = [];
  for (let i = 0; i < 62; i++) statuses.push((await anon.post(`/hooks/${a}`, { content: `m${i}` })).status);
  assert.equal(statuses.filter((s) => s === 201).length, 60);
  assert.deepEqual(statuses.slice(60), [429, 429]);
  assert.equal((await anon.post(`/hooks/${b}`, { content: 'other token' })).status, 201);
  const limited = await anon.post(`/hooks/${a}`, { content: 'x' });
  assert.equal(limited.json.error.code, 'rate_limited');
});

test('hook payload limits, bad JSON and dead hooks', async () => {
  const { admin, ws, channel } = await world();
  const created = (await incoming(admin, ws.id, { name: 'Deploys', channelId: channel.id })).json;
  const token = tokenOf(created);
  const anon = t.client();
  assert.equal((await anon.post(`/hooks/${token}`, { title: 't', content: 'x'.repeat(300 * 1024) })).status, 413);
  const bad = await t.app.request(`/api/v1/hooks/${token}`, { method: 'POST', body: '{nope', headers: { 'content-type': 'application/json' } });
  assert.equal(bad.status, 400);
  assert.equal((await anon.post(`/hooks/${token}`, { title: 't', content: '' })).status, 400);

  await admin.post(`/channels/${channel.id}/archive`);
  assert.equal((await anon.post(`/hooks/${token}`, { title: 't', content: 'x' })).status, 409);
  await admin.post(`/channels/${channel.id}/unarchive`);
  assert.equal((await anon.post(`/hooks/${token}`, { title: 't', content: 'x' })).status, 201);

  assert.equal((await admin.del(`/workspaces/${ws.id}/webhooks/incoming/${created.webhook.id}`)).status, 200);
  assert.equal((await anon.post(`/hooks/${token}`, { title: 't', content: 'x' })).status, 404);
});

test('a hook stops working when the admin who made it leaves the workspace', async () => {
  const { admin, ws } = await world();
  const second = await inviteUser(t, admin, ws.id, 'second@example.com', 'ADMIN');
  const ch = (await second.client.post(`/workspaces/${ws.id}/channels`, { name: 'Ops' })).json.channel;
  const token = tokenOf((await incoming(second.client, ws.id, { name: 'Ops hook', channelId: ch.id })).json);
  const anon = t.client();
  assert.equal((await anon.post(`/hooks/${token}`, { title: 't', content: 'x' })).status, 201);
  assert.equal((await admin.del(`/workspaces/${ws.id}/users/${second.user.id}`)).status, 200);
  assert.equal((await anon.post(`/hooks/${token}`, { title: 't', content: 'x' })).status, 403);
});

test('thread, comment and hook posts all reach outgoing webhooks', async () => {
  const { admin, ws, ann, channel } = await world();
  const bodies: { event: string; data: { title?: string; content: string; mask: { name: string } | null } }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const results: DeliveryResult[] = [];
    const service = registerOutgoingWebhooks(t.deps, { allowPrivateNetwork: true, onResult: (r) => results.push(r) });
    t.config.allowHttpWebhooks = true;
    const adminRow = t.db.prepare('SELECT id FROM users WHERE email = ?').get('admin@example.com') as { id: number };
    t.db.prepare('INSERT INTO outgoing_webhooks (workspace_id, target_url, events, secret, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0)')
      .run(ws.id, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, JSON.stringify(['thread.created', 'comment.created']), 's', adminRow.id);

    const thread = (await ann.client.post(`/channels/${channel.id}/threads`, { title: 'From a person', content: 'hello' })).json.thread;
    await ann.client.post(`/threads/${thread.id}/comments`, { content: 'a reply' });
    const token = tokenOf((await incoming(admin, ws.id, { name: 'Bot', channelId: channel.id })).json);
    await t.client().post(`/hooks/${token}`, { title: 'From a hook', content: 'beep' });
    await service.idle();

    assert.deepEqual(bodies.map((b) => b.event), ['thread.created', 'comment.created', 'thread.created']);
    assert.equal(bodies[0]!.data.title, 'From a person');
    assert.equal(bodies[1]!.data.content, 'a reply');
    assert.equal(bodies[2]!.data.mask?.name, 'Bot');
    assert.ok(results.every((r) => r.ok));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a hook is rejected and disabled once its creator loses access to the target', async () => {
  const { admin, adminUser, ws, ann, channel } = await world();
  const anon = t.client();
  const dm = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  const convHook = (await incoming(admin, ws.id, { name: 'DM bot', conversationId: dm.id })).json;
  assert.equal((await anon.post(`/hooks/${convHook.token}`, { content: 'ok' })).status, 201);
  t.db.prepare('DELETE FROM conversation_users WHERE conversation_id = ? AND user_id = ?').run(dm.id, adminUser.id);
  assert.equal((await anon.post(`/hooks/${convHook.token}`, { content: 'leak' })).status, 403);
  const row = t.db.prepare('SELECT disabled FROM incoming_webhooks WHERE id = ?').get(convHook.webhook.id) as { disabled: number };
  assert.equal(row.disabled, 1);
  t.db.prepare('INSERT INTO conversation_users (conversation_id, user_id) VALUES (?, ?)').run(dm.id, adminUser.id);
  assert.equal((await anon.post(`/hooks/${convHook.token}`, { content: 'still off' })).status, 403);
  assert.equal(((await admin.get(`/workspaces/${ws.id}/webhooks/incoming`)).json.webhooks as { disabled: boolean }[]).some((h) => h.disabled), true);

  const priv = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Vault', public: false })).json.channel;
  const chHook = (await incoming(admin, ws.id, { name: 'Vault bot', channelId: priv.id })).json;
  assert.equal((await anon.post(`/hooks/${chHook.token}`, { title: 't', content: 'x' })).status, 201);
  t.db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(priv.id, adminUser.id);
  assert.equal((await anon.post(`/hooks/${chHook.token}`, { title: 't', content: 'x' })).status, 403);

});
