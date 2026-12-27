import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const systemRows = async (client: { get(u: string): Promise<{ json: any }> }, id: number) =>
  ((await client.get(`/conversations/${id}/messages`)).json.messages as any[]).filter((m) => m.systemMessage).map((m) => m.systemMessage);

test('removing someone from the workspace writes USER_NOT_FOUND into their one-to-one conversations only', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const bob = await inviteUser(t, admin, ws, 'bob@example.com');
  const cara = await inviteUser(t, admin, ws, 'cara@example.com');
  const dm = (await bob.client.post(`/workspaces/${ws}/conversations`, { userIds: [cara.user.id] })).json.conversation;
  const group = (await admin.post(`/workspaces/${ws}/conversations`, { userIds: [bob.user.id, cara.user.id] })).json.conversation;
  const unrelated = (await admin.post(`/workspaces/${ws}/conversations`, { userIds: [bob.user.id] })).json.conversation;
  await bob.client.post(`/conversations/${dm.id}/messages`, { content: 'see you' });

  assert.equal((await admin.del(`/workspaces/${ws}/users/${cara.user.id}`)).status, 200);

  const rows = await systemRows(bob.client, dm.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'USER_NOT_FOUND');
  assert.deepEqual([rows[0].userId, rows[0].userName, rows[0].initiatorId, rows[0].native], [cara.user.id, 'cara', bob.user.id, true]);
  assert.deepEqual(await systemRows(bob.client, group.id), [], 'a group conversation gets no row');
  assert.deepEqual(await systemRows(admin, unrelated.id), [], 'control: conversations without them are untouched');
  const conv = (await bob.client.get(`/conversations/${dm.id}`)).json.conversation;
  assert.equal(conv.snippet, 'see you', 'the row is not the snippet');
  assert.equal(conv.unread, false, 'written as the remaining person, so it does not nag them');
});
