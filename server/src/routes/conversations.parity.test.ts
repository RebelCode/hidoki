import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

async function setup() {
  const { admin, user, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const bob = await inviteUser(t, admin, ws, 'bob@example.com');
  const cara = await inviteUser(t, admin, ws, 'cara@example.com');
  const dan = await inviteUser(t, admin, ws, 'dan@example.com');
  const conv = (await admin.post(`/workspaces/${ws}/conversations`, { userIds: [bob.user.id] })).json.conversation;
  return { admin, adminId: user.id as number, ws, bob, cara, dan, conv };
}

const messages = async (client: { get(u: string): Promise<{ json: any }> }, id: number, q = '') =>
  (await client.get(`/conversations/${id}/messages${q}`)).json.messages as any[];
const systemRows = async (client: { get(u: string): Promise<{ json: any }> }, id: number) =>
  (await messages(client, id)).filter((m) => m.systemMessage).map((m) => m.systemMessage);

test('conversation title set, changed and removed write system messages', async () => {
  const s = await setup();
  await s.admin.post(`/conversations/${s.conv.id}/messages`, { content: 'hello there' });
  assert.equal((await s.bob.client.patch(`/conversations/${s.conv.id}`, { title: 'Plans' })).status, 200);
  await s.bob.client.patch(`/conversations/${s.conv.id}`, { title: 'Plans' });
  await s.admin.patch(`/conversations/${s.conv.id}`, { title: 'Plans 2' });
  await s.admin.patch(`/conversations/${s.conv.id}`, { title: '' });
  const rows = await systemRows(s.bob.client, s.conv.id);
  assert.deepEqual(rows.map((r) => r.type), ['TITLE_SET', 'TITLE_CHANGED', 'TITLE_REMOVED']);
  assert.deepEqual([rows[0].title, rows[0].oldTitle], ['Plans', undefined]);
  assert.deepEqual([rows[1].oldTitle, rows[1].newTitle], ['Plans', 'Plans 2']);
  assert.deepEqual([rows[2].oldTitle, rows[2].newTitle], ['Plans 2', undefined]);
  assert.equal(rows[0].initiatorId, s.bob.user.id);
  assert.equal(rows[0].native, true);
  const conv = (await s.bob.client.get(`/conversations/${s.conv.id}`)).json.conversation;
  assert.equal(conv.snippet, 'hello there', 'system rows are not the snippet');
  assert.equal(conv.lastObjIndex, 3);
  assert.equal((await s.cara.client.patch(`/conversations/${s.conv.id}`, { title: 'x' })).status, 404);
});

test('people added, removed and leaving write system messages', async () => {
  const s = await setup();
  const added = await s.admin.post(`/conversations/${s.conv.id}/users`, { userIds: [s.cara.user.id, s.dan.user.id] });
  assert.equal(added.status, 200);
  assert.equal((await s.cara.client.get(`/conversations/${s.conv.id}`)).json.conversation.unread, false);
  assert.equal((await s.bob.client.del(`/conversations/${s.conv.id}/users/${s.dan.user.id}`)).status, 403);
  assert.equal((await s.admin.del(`/conversations/${s.conv.id}/users/${s.dan.user.id}`)).status, 200);
  assert.equal((await s.cara.client.del(`/conversations/${s.conv.id}/users/${s.cara.user.id}`)).status, 200);
  const rows = await systemRows(s.bob.client, s.conv.id);
  assert.deepEqual(rows.map((r) => r.type),
    ['USER_ADDED', 'USER_ADDED', 'USER_REMOVED', 'USER_LEFT']);
  assert.deepEqual([rows[0].userId, rows[0].userName, rows[0].initiatorId], [s.cara.user.id, 'cara', s.adminId]);
  assert.deepEqual([rows[2].userId, rows[2].userName], [s.dan.user.id, 'dan']);
  assert.equal(rows[3].initiatorId, s.cara.user.id);
  assert.equal(rows[3].userId, s.cara.user.id);
  assert.equal((await s.dan.client.get(`/conversations/${s.conv.id}/messages`)).status, 404, 'a removed person sees nothing');
});

test('conversation unread from a message, and non-members get 404', async () => {
  const s = await setup();
  for (const content of ['one', 'two', 'three']) await s.admin.post(`/conversations/${s.conv.id}/messages`, { content });
  await s.bob.client.post(`/conversations/${s.conv.id}/read`, {});
  assert.equal((await s.bob.client.get(`/conversations/${s.conv.id}`)).json.conversation.unread, false);

  let res = await s.bob.client.post(`/conversations/${s.conv.id}/unread`, { objIndex: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.json.conversation.lastReadObjIndex, 0);
  assert.equal(res.json.conversation.unread, true);

  await s.bob.client.post(`/conversations/${s.conv.id}/read`, {});
  res = await s.bob.client.post(`/conversations/${s.conv.id}/unread`, {});
  assert.equal(res.json.conversation.lastReadObjIndex, 1);
  assert.equal((await s.bob.client.post(`/conversations/${s.conv.id}/unread`, { objIndex: 0 })).json.conversation.lastReadObjIndex, -1);
  assert.equal((await s.bob.client.post(`/conversations/${s.conv.id}/unread`, { objIndex: 50 })).json.conversation.lastReadObjIndex, 1);
  assert.equal((await s.bob.client.post(`/conversations/${s.conv.id}/unread`, { objIndex: -3 })).status, 400);
  assert.equal((await s.cara.client.post(`/conversations/${s.conv.id}/unread`, { objIndex: 1 })).status, 404);
});

test('includeDeleted returns tombstones for messages', async () => {
  const s = await setup();
  const m1 = (await s.admin.post(`/conversations/${s.conv.id}/messages`, { content: 'oops' })).json.message;
  const m2 = (await s.admin.post(`/conversations/${s.conv.id}/messages`, { content: 'kept' })).json.message;
  assert.equal((await s.admin.del(`/messages/${m1.id}`)).status, 200);
  assert.deepEqual((await messages(s.bob.client, s.conv.id)).map((m) => m.id), [m2.id]);
  const all = await messages(s.bob.client, s.conv.id, '?includeDeleted=1');
  assert.deepEqual(all.map((m) => m.id), [m1.id, m2.id]);
  assert.deepEqual(all[0], { id: m1.id, objIndex: m1.objIndex, deleted: true });
  assert.equal(all[1].content, 'kept');
  const after = await messages(s.bob.client, s.conv.id, `?includeDeleted=1&afterObjIndex=${m1.objIndex}`);
  assert.deepEqual(after.map((m) => m.id), [m2.id]);
  assert.equal((await s.cara.client.get(`/conversations/${s.conv.id}/messages?includeDeleted=1`)).status, 404);
});

test('mark all conversations read', async () => {
  const s = await setup();
  const other = (await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.bob.user.id, s.cara.user.id] })).json.conversation;
  const bobOnly = (await s.cara.client.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.dan.user.id] })).json.conversation;
  await s.admin.post(`/conversations/${s.conv.id}/messages`, { content: 'a' });
  await s.admin.post(`/conversations/${other.id}/messages`, { content: 'b' });
  await s.cara.client.post(`/conversations/${bobOnly.id}/messages`, { content: 'c' });
  const unread = async (c: typeof s.bob.client) => (await c.get(`/workspaces/${s.ws}/unread`)).json.messages;
  assert.equal(await unread(s.bob.client), 2);
  const res = await s.bob.client.post(`/workspaces/${s.ws}/conversations/mark-all-read`);
  assert.equal(res.status, 200);
  assert.equal(res.json.count, 2);
  assert.equal(await unread(s.bob.client), 0);
  assert.equal(await unread(s.dan.client), 1, 'other people\'s unread state is untouched');
  assert.equal((await s.bob.client.post(`/workspaces/${s.ws}/conversations/mark-all-read`)).json.count, 0);
  assert.equal((await t.client().post(`/workspaces/${s.ws}/conversations/mark-all-read`)).status, 401);
});

test('a titled two-person conversation is still one-on-one', async () => {
  const s = await setup();
  const titled = (await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.bob.user.id], title: 'Launch' })).json.conversation;
  assert.equal(titled.title, 'Launch');
  assert.equal(titled.kind, 'direct');
  await s.admin.patch(`/conversations/${s.conv.id}`, { title: 'Plans' });
  assert.equal((await s.bob.client.get(`/conversations/${s.conv.id}`)).json.conversation.kind, 'direct', 'a title does not change the kind');
});
