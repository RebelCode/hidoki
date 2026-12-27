import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, mock, test } from 'node:test';
import { all } from '../db/db.ts';
import { comment, newThread, world } from '../routes/threads.testkit.ts';
import { makeTestApp } from '../testing.ts';
import { sendDigests } from './digest.ts';
import { notifyUsers } from './notify.ts';

// A digest or a delayed push goes out up to an hour after it was queued, so it looks again at who
// may still see it: someone removed from the team, a channel gone private or a deleted post drop out.

let t: ReturnType<typeof makeTestApp> | undefined;
let relay: Server;
let relayUrl: string;
const pushed: string[] = [];
const pushedBodies: string[] = [];

before(async () => {
  relay = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const sent = JSON.parse(Buffer.concat(chunks).toString());
      pushed.push(sent.token);
      pushedBodies.push(sent.body);
      res.statusCode = 201;
      res.end();
    });
  });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}/relay`;
});
after(() => new Promise<void>((r) => { relay.close(() => r()); relay.closeAllConnections(); }));
afterEach(() => {
  mock.timers.reset();
  t?.cleanup();
  t = undefined;
  pushed.splice(0);
  pushedBodies.splice(0);
});

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const withSmtp = (app: NonNullable<typeof t>) => ({ db: app.db, config: app.config, mailer: { enabled: true, send: app.deps.mailer.send } });
const queuedFor = (app: NonNullable<typeof t>, userId: number) => all<{ id: number }>(app.db, 'SELECT id FROM notification_digest WHERE user_id = ?', userId).length;
const recipients = (app: NonNullable<typeof t>) => app.mails.map((m) => m.to).sort();

async function setup() {
  t = makeTestApp({ pushRelayUrl: relayUrl });
  const w = await world(t);
  for (const c of [w.bob, w.cara, w.dan]) await c.req('PATCH', `/workspaces/${w.ws}/notification-settings`, { email: 'all' });
  return { t, w };
}

test('the digest leaves out someone removed from the team since', async () => {
  const { t, w } = await setup();
  const th = await newThread(w.admin, w.pub, { title: 'Keys', recipients: [] });
  await notifyUsers(t.deps, { workspaceId: w.ws, userIds: [w.ids.bob, w.ids.cara], kind: 'comment', title: 'Keys', body: 'Ada: the key is hunter2', url: 'http://localhost/u', threadId: th.id });
  assert.equal(queuedFor(t, w.ids.bob), 1, 'control: bob was queued');
  assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.bob}`)).status, 200);
  t.mails.splice(0);
  await sendDigests(withSmtp(t));
  assert.deepEqual(recipients(t), ['cara@example.com'], 'cara still gets it; bob is gone');
  assert.equal(queuedFor(t, w.ids.bob), 0, 'bob\'s row is cleared, not kept for later');
});

test('the digest leaves out a thread whose channel went private', async () => {
  const { t, w } = await setup();
  const th = await newThread(w.admin, w.pub, { title: 'Plans', recipients: [] });
  // dan isn't in the channel and sees it only while it's public; bob is a member.
  await notifyUsers(t.deps, { workspaceId: w.ws, userIds: [w.ids.bob, w.ids.dan], kind: 'comment', title: 'Plans', body: 'x', url: 'http://localhost/u', threadId: th.id });
  const res = await w.admin.patch(`/channels/${w.pub}`, { public: false });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  t.mails.splice(0);
  await sendDigests(withSmtp(t));
  assert.deepEqual(recipients(t), ['bob@example.com']);
});

test('the digest leaves out a comment deleted since it was queued', async () => {
  const { t, w } = await setup();
  const th = await newThread(w.admin, w.pub, { title: 'Oops', recipients: [w.ids.bob, w.ids.cara] });
  const kept = await comment(w.admin, th.id, { content: 'kept', recipients: [w.ids.cara] });
  const gone = await comment(w.admin, th.id, { content: 'the secret', recipients: [w.ids.bob] });
  assert.ok(kept.id && gone.id);
  const bodies = () => all<{ body: string; user_id: number }>(t.db, 'SELECT body, user_id FROM notification_digest');
  assert.ok(bodies().some((r) => r.user_id === w.ids.bob && r.body.includes('the secret')), 'control: the comment was queued for bob');
  assert.equal((await w.admin.del(`/comments/${gone.id}`)).status, 200);
  t.mails.splice(0);
  await sendDigests(withSmtp(t));
  const bob = t.mails.find((m) => m.to === 'bob@example.com');
  assert.ok(!bob || !bob.text.includes('the secret'), 'the deleted comment is not mailed');
  assert.ok(t.mails.find((m) => m.to === 'cara@example.com')?.text.includes('kept'), 'control: cara\'s live comment is mailed');
});

test('a delayed push is dropped for someone removed from the team during the wait', async () => {
  const { t, w } = await setup();
  for (const [name, id] of Object.entries(w.ids)) {
    t.db.prepare("INSERT INTO push_subscriptions (user_id, kind, endpoint, keys, platform, created_at) VALUES (?, 'relay', ?, '{}', 'android', 0)").run(id, `token-${name}`);
  }
  for (const c of [w.bob, w.cara]) assert.equal((await c.req('PATCH', `/workspaces/${w.ws}/notification-settings`, { mobileDelay: 5 })).status, 200);
  const th = await newThread(w.admin, w.pub, { title: 'Later', recipients: [] });
  pushed.splice(0);
  mock.timers.enable({ apis: ['setTimeout'] });
  await notifyUsers(t.deps, { workspaceId: w.ws, userIds: [w.ids.bob, w.ids.cara], kind: 'comment', title: 'Later', body: 'hi', url: 'http://localhost/u', threadId: th.id });
  assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.bob}`)).status, 200);
  mock.timers.tick(5 * 60_000);
  mock.timers.reset();
  await settle();
  assert.deepEqual(pushed, ['token-cara'], 'cara, still in the team, gets it; bob does not');
});

test('a delayed push is dropped once its message is deleted', async () => {
  const { t, w } = await setup();
  t.db.prepare("INSERT INTO push_subscriptions (user_id, kind, endpoint, keys, platform, created_at) VALUES (?, 'relay', 'token-bob', '{}', 'android', 0)").run(w.ids.bob);
  assert.equal((await w.bob.req('PATCH', `/workspaces/${w.ws}/notification-settings`, { mobileDelay: 5 })).status, 200);
  const conv = await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] });
  assert.ok([200, 201].includes(conv.status), JSON.stringify(conv.json));
  const convId = conv.json.conversation.id as number;
  mock.timers.enable({ apis: ['setTimeout'] });
  const sent = await w.admin.post(`/conversations/${convId}/messages`, { content: 'a password' });
  assert.equal(sent.status, 201, JSON.stringify(sent.json));
  assert.equal((await w.admin.post(`/conversations/${convId}/messages`, { content: 'kept' })).status, 201);
  assert.equal((await w.admin.del(`/messages/${sent.json.message.id}`)).status, 200);
  mock.timers.tick(5 * 60_000);
  mock.timers.reset();
  await settle();
  assert.deepEqual(pushed, ['token-bob'], 'only the message still there is pushed');
  assert.ok(pushedBodies[0]?.includes('kept') && !pushedBodies[0].includes('a password'), pushedBodies[0]);
});
