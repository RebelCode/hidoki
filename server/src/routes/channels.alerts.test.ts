import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { one, run } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { comment, mention } from './threads.testkit.ts';

// Alerts channels: an admin-only flag. Automated posts there stay out of the Inbox unless they
// mention someone; people's posts work as anywhere else; scope=alerts lists the joined channels' threads.

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

async function world() {
  const { admin, user: adminUser, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const ann = await inviteUser(t, admin, ws, 'ann@example.com');
  const bob = await inviteUser(t, admin, ws, 'bob@example.com');
  const ids = { admin: adminUser.id as number, ann: ann.user.id as number, bob: bob.user.id as number };
  const channel = (await admin.post(`/workspaces/${ws}/channels`, {
    name: 'Deploys', userIds: [ids.ann, ids.bob], useDefaultRecipients: true, defaultRecipients: [ids.ann, ids.bob],
  })).json.channel;
  const hook = await admin.post(`/workspaces/${ws}/webhooks/incoming`, { name: 'Deploy bot', channelId: channel.id });
  const post = async (body: object) => {
    const res = await t.client().post(`/hooks/${hook.json.token}`, body);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json as { id: number; threadId: number };
  };
  return { ws, ids, admin, ann: ann.client, bob: bob.client, channel, post };
}

const inInbox = (threadId: number, userId: number) =>
  one<{ in_inbox: number }>(t.db, 'SELECT in_inbox FROM thread_user_state WHERE thread_id = ? AND user_id = ?', threadId, userId)?.in_inbox === 1;

test('only admins can turn alerts on or off, on create and on edit', async () => {
  const w = await world();
  assert.equal(w.channel.alerts, false);
  assert.equal(w.channel.notify, null);
  const denied = await w.ann.patch(`/channels/${w.channel.id}`, { alerts: true });
  assert.equal(denied.status, 403);
  assert.equal((await w.ann.post(`/workspaces/${w.ws}/channels`, { name: 'Mine', alerts: true })).status, 403);
  assert.equal((await w.ann.patch(`/channels/${w.channel.id}`, { description: 'Deploy feed' })).status, 200, 'members still edit the rest');
  const on = await w.admin.patch(`/channels/${w.channel.id}`, { alerts: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.channel.alerts, true);
  assert.equal((await w.ann.get(`/channels/${w.channel.id}`)).json.channel.alerts, true);
  const created = await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Monitoring', alerts: true });
  assert.equal(created.status, 201);
  assert.equal(created.json.channel.alerts, true);
});

test('a webhook post in an alerts channel stays out of the Inbox unless it mentions someone; a person reply brings it in', async () => {
  const w = await world();
  await w.admin.patch(`/channels/${w.channel.id}`, { alerts: true });

  const quiet = await w.post({ title: 'Deployed v1.4.2 to production', content: 'All green' });
  assert.equal(inInbox(quiet.threadId, w.ids.ann), false);
  assert.equal(inInbox(quiet.threadId, w.ids.bob), false);
  const inbox = (await w.ann.get(`/workspaces/${w.ws}/inbox`)).json.threads.map((x: { id: number }) => x.id);
  assert.ok(!inbox.includes(quiet.threadId));

  const loud = await w.post({ title: 'Checkout errors', content: `5xx rate up ${mention('Ann', w.ids.ann)}` });
  assert.equal(inInbox(loud.threadId, w.ids.ann), true, 'the mentioned person gets it');
  assert.equal(inInbox(loud.threadId, w.ids.bob), false);

  // A webhook comment on the quiet thread still keeps it out.
  await w.post({ threadId: quiet.threadId, content: 'Rolled back' });
  assert.equal(inInbox(quiet.threadId, w.ids.ann), false);

  // Bob replies: the thread enters the Inbox of the people his reply notifies.
  await comment(w.bob, quiet.threadId, { content: 'Looking into it', recipients: [w.ids.ann] });
  assert.equal(inInbox(quiet.threadId, w.ids.ann), true);

  // A webhook comment after that leaves Ann holding it, unread again.
  await w.post({ threadId: quiet.threadId, content: 'Redeployed' });
  const row = (await w.ann.get(`/workspaces/${w.ws}/inbox`)).json.threads.find((x: { id: number }) => x.id === quiet.threadId);
  assert.ok(row && row.lastReadObjIndex < row.lastObjIndex, 'still in the Inbox, and unread');
});

test('the same webhook post in an ordinary channel still reaches the Inbox', async () => {
  const w = await world();
  const p = await w.post({ title: 'Deployed', content: 'ok' });
  assert.equal(inInbox(p.threadId, w.ids.ann), true);
  const counts = (await w.ann.get(`/workspaces/${w.ws}/unread`)).json;
  assert.ok(counts.inbox >= 1);
});

test('agents count as automated; a person writing with AI help does not', async () => {
  const w = await world();
  await w.admin.patch(`/channels/${w.channel.id}`, { alerts: true });
  const human = await w.ann.post(`/channels/${w.channel.id}/threads`, { title: 'Heads up', content: 'Maintenance tonight', recipients: [w.ids.bob] });
  assert.equal(inInbox(human.json.thread.id, w.ids.bob), true);
  run(t.db, 'UPDATE threads SET ai = 1 WHERE id = ?', human.json.thread.id);
  // An agent's thread: switch the author's kind and post a comment as the agent would.
  run(t.db, "UPDATE users SET kind = 'agent' WHERE id = ?", w.ids.ann);
  const agentThread = await w.ann.post(`/channels/${w.channel.id}/threads`, { title: 'Nightly report', content: 'All fine', recipients: [w.ids.bob] });
  assert.equal(inInbox(agentThread.json.thread.id, w.ids.bob), false);
});

test('scope=alerts lists threads from joined, unarchived alerts channels only', async () => {
  const w = await world();
  await w.admin.patch(`/channels/${w.channel.id}`, { alerts: true });
  const alert = await w.post({ title: 'Deployed', content: 'ok' });
  const other = await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Ops', alerts: true });
  const elsewhere = await w.admin.post(`/channels/${other.json.channel.id}/threads`, { title: 'Ops note', content: 'x' });
  const plain = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Chat', userIds: [w.ids.ann] })).json.channel;
  const chat = await w.admin.post(`/channels/${plain.id}/threads`, { title: 'Lunch', content: 'x', recipients: [w.ids.ann] });

  const list = async () => (await w.ann.get(`/workspaces/${w.ws}/inbox?scope=alerts`)).json.threads.map((x: { id: number }) => x.id);
  assert.deepEqual(await list(), [alert.threadId], 'not Ops (not joined) and not Chat (not alerts)');
  assert.ok(!(await list()).includes(elsewhere.json.thread.id));
  assert.ok(!(await list()).includes(chat.json.thread.id));
  assert.equal((await w.ann.get(`/workspaces/${w.ws}/inbox?scope=nope`)).status, 400);

  await w.admin.post(`/channels/${w.channel.id}/archive`);
  assert.deepEqual(await list(), []);
});

test('the notify level needs membership, is per person and comes back on the channel', async () => {
  const w = await world();
  const outsider = await inviteUser(t, w.admin, w.ws, 'cy@example.com');
  assert.equal((await outsider.client.post(`/channels/${w.channel.id}/notify`, { level: 'all' })).status, 403);
  const set = await w.ann.post(`/channels/${w.channel.id}/notify`, { level: 'none' });
  assert.equal(set.status, 200);
  assert.equal(set.json.channel.notify, 'none');
  assert.equal((await w.bob.get(`/channels/${w.channel.id}`)).json.channel.notify, null, "bob's level is his own");
  assert.equal((await w.ann.post(`/channels/${w.channel.id}/notify`, { level: 'loud' })).status, 400);
  assert.equal((await w.ann.post(`/channels/${w.channel.id}/notify`, { level: null })).json.channel.notify, null);

  // Leaving and rejoining starts again from the default.
  await w.ann.post(`/channels/${w.channel.id}/notify`, { level: 'all' });
  await w.ann.post(`/channels/${w.channel.id}/leave`);
  assert.equal((await w.ann.post(`/channels/${w.channel.id}/join`)).json.channel.notify, null);
});
