import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { canSeeChannel, visibleUserIdsForChannel } from '../permissions.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const names = (res: { json: { channels: { name: string }[] } }) => res.json.channels.map((c) => c.name).sort();

test('channel visibility: USER sees public, GUEST only membership, private only members', async () => {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const { client: user, user: userRow } = await inviteUser(t, admin, ws.id, 'user@example.com', 'USER');
  const { client: guest, user: guestRow } = await inviteUser(t, admin, ws.id, 'guest@example.com', 'GUEST');

  const pub = await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Public', description: 'Open' });
  assert.equal(pub.status, 201);
  const priv = await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Secret', public: false });
  const guestRoom = await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Clients', public: false, userIds: [guestRow.id] });

  assert.deepEqual(names(await admin.get(`/workspaces/${ws.id}/channels`)), ['Clients', 'General', 'Public', 'Secret']);
  assert.deepEqual(names(await user.get(`/workspaces/${ws.id}/channels`)), ['General', 'Public']);
  assert.deepEqual(names(await guest.get(`/workspaces/${ws.id}/channels`)), ['Clients', 'General']);

  assert.equal((await user.get(`/channels/${priv.json.channel.id}`)).status, 404);
  assert.equal((await guest.get(`/channels/${pub.json.channel.id}`)).status, 404);
  assert.equal((await guest.post(`/channels/${pub.json.channel.id}/join`)).status, 404);
  assert.equal((await guest.post(`/workspaces/${ws.id}/channels`, { name: 'Guest made' })).status, 403);

  assert.equal(canSeeChannel(t.db, userRow.id, priv.json.channel.id), false);
  assert.deepEqual(visibleUserIdsForChannel(t.db, priv.json.channel.id), [adminUser.id]);
  assert.deepEqual(visibleUserIdsForChannel(t.db, pub.json.channel.id).sort(), [adminUser.id, userRow.id].sort());
  assert.deepEqual(visibleUserIdsForChannel(t.db, guestRoom.json.channel.id).sort(), [adminUser.id, guestRow.id].sort());

  const added = await admin.put(`/channels/${priv.json.channel.id}/members`, { userIds: [adminUser.id, userRow.id] });
  assert.deepEqual(added.json.channel.memberIds.sort(), [adminUser.id, userRow.id].sort());
  assert.equal((await user.get(`/channels/${priv.json.channel.id}`)).status, 200);
});

test('channel actions: join, leave, favorite, mute, archive, patch', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const { client: user } = await inviteUser(t, admin, ws.id, 'user@example.com', 'USER');
  const ch = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Dev' })).json.channel;
  const id = ch.id;

  assert.equal((await user.post(`/channels/${id}/join`)).json.channel.isMember, true);
  assert.equal((await user.post(`/channels/${id}/favorite`)).json.channel.favorited, true);
  assert.equal((await user.post(`/channels/${id}/mute`, { until: 2000000000 })).json.channel.mutedUntil, 2000000000);
  assert.equal((await user.post(`/channels/${id}/mute`, { until: null })).json.channel.mutedUntil, null);
  assert.equal((await user.post(`/channels/${id}/leave`)).json.channel.isMember, false);

  assert.equal((await user.patch(`/channels/${id}`, { name: 'Nope' })).status, 403);
  await user.post(`/channels/${id}/join`);
  const patched = await user.patch(`/channels/${id}`, { name: 'Development', color: 3, useDefaultRecipients: true });
  assert.equal(patched.json.channel.name, 'Development');
  assert.equal(patched.json.channel.color, 3);
  assert.equal(patched.json.channel.useDefaultRecipients, true);

  assert.equal((await user.post(`/channels/${id}/archive`)).status, 403);
  assert.equal((await admin.post(`/channels/${id}/archive`)).json.channel.archived, true);
  assert.deepEqual(names(await user.get(`/workspaces/${ws.id}/channels`)), ['General']);
  assert.deepEqual(names(await user.get(`/workspaces/${ws.id}/channels?archived=1`)), ['Development']);
  assert.deepEqual(names(await user.get(`/workspaces/${ws.id}/channels?archived=all`)), ['Development', 'General']);
  assert.equal((await admin.post(`/channels/${id}/unarchive`)).json.channel.archived, false);
  assert.equal((await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Bad', defaultRecipients: [999] })).status, 400);
});

test('only the creator or a workspace admin manages visibility, archiving and membership', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const { client: owner, user: ownerUser } = await inviteUser(t, admin, ws.id, 'owner@example.com', 'USER');
  const { client: member, user: memberUser } = await inviteUser(t, admin, ws.id, 'member@example.com', 'USER');
  const { client: outsider, user: outsiderUser } = await inviteUser(t, admin, ws.id, 'outsider@example.com', 'USER');

  const pub = (await owner.post(`/workspaces/${ws.id}/channels`, { name: 'Open' })).json.channel;
  assert.equal((await outsider.put(`/channels/${pub.id}/members`, { userIds: [outsiderUser.id] })).status, 403);
  assert.equal((await outsider.patch(`/channels/${pub.id}`, { public: false })).status, 403);
  assert.equal((await outsider.post(`/channels/${pub.id}/join`)).status, 200);
  assert.equal((await outsider.patch(`/channels/${pub.id}`, { public: false })).status, 403);
  assert.equal((await outsider.post(`/channels/${pub.id}/archive`)).status, 403);
  assert.equal((await outsider.post(`/channels/${pub.id}/leave`)).status, 200);

  const priv = (await owner.post(`/workspaces/${ws.id}/channels`, { name: 'Private', public: false, userIds: [memberUser.id] })).json.channel;
  assert.equal((await member.patch(`/channels/${priv.id}`, { public: true })).status, 403);
  assert.equal((await member.put(`/channels/${priv.id}/members`, { userIds: [memberUser.id, outsiderUser.id] })).status, 403);
  assert.equal((await member.patch(`/channels/${priv.id}`, { description: 'notes' })).status, 200);
  assert.equal((await outsider.get(`/channels/${priv.id}`)).status, 404);

  assert.equal((await owner.put(`/channels/${priv.id}/members`, { userIds: [ownerUser.id, memberUser.id, outsiderUser.id] })).status, 200);
  assert.equal((await owner.patch(`/channels/${priv.id}`, { public: true })).json.channel.public, true);
  assert.equal((await admin.post(`/channels/${priv.id}/archive`)).json.channel.archived, true);
  assert.equal((await admin.patch(`/channels/${priv.id}`, { public: false })).json.channel.public, false);
});

test('channel symbol: set, change, clear and validate, with the same rights as colour', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const { client: user, user: userRow } = await inviteUser(t, admin, ws.id, 'user@example.com', 'USER');
  const { client: outsider } = await inviteUser(t, admin, ws.id, 'out@example.com', 'USER');

  const made = await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Bugs', symbol: { kind: 'icon', name: 'bug' }, userIds: [userRow.id] });
  assert.equal(made.status, 201);
  assert.deepEqual(made.json.channel.symbol, { kind: 'icon', name: 'bug' });
  assert.equal(made.json.channel.icon, null, 'the Twist icon is separate');
  const id = made.json.channel.id;
  const plain = await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Plain' });
  assert.equal(plain.json.channel.symbol, null);

  const events: { type: string; data: any }[] = [];
  const publish = t.deps.hub.publish.bind(t.deps.hub);
  t.deps.hub.publish = (ids, ev) => { events.push(ev as any); publish(ids, ev); };

  const emoji = await user.patch(`/channels/${id}`, { symbol: { kind: 'emoji', emoji: '👩‍💻' } });
  assert.equal(emoji.status, 200, 'any member can change it, like colour');
  assert.deepEqual(emoji.json.channel.symbol, { kind: 'emoji', emoji: '👩‍💻' });
  const updated = events.find((e) => e.type === 'channel.updated');
  assert.deepEqual(updated?.data.symbol, { kind: 'emoji', emoji: '👩‍💻' });
  assert.deepEqual((await admin.get(`/channels/${id}`)).json.channel.symbol, { kind: 'emoji', emoji: '👩‍💻' });

  const other = await user.patch(`/channels/${id}`, { name: 'Bug reports' });
  assert.deepEqual(other.json.channel.symbol, { kind: 'emoji', emoji: '👩‍💻' }, 'leaving it out keeps it');

  const bad = await user.patch(`/channels/${id}`, { symbol: { kind: 'emoji', emoji: '🚀🚀' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error?.code ?? bad.json.code, 'invalid_symbol');
  assert.equal((await user.patch(`/channels/${id}`, { symbol: { kind: 'emoji', emoji: 'hi' } })).status, 400);
  assert.equal((await user.patch(`/channels/${id}`, { symbol: { kind: 'icon', name: 'rocket' } })).status, 400);
  assert.equal((await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Bad', symbol: { kind: 'emoji', emoji: 'x' } })).status, 400);
  assert.equal((await outsider.patch(`/channels/${id}`, { symbol: null })).status, 403, 'a non-member cannot change it');

  const cleared = await user.patch(`/channels/${id}`, { symbol: null });
  assert.equal(cleared.json.channel.symbol, null);
  assert.equal((t.db.prepare('SELECT symbol FROM channels WHERE id = ?').get(id) as { symbol: string | null }).symbol, null);
});
