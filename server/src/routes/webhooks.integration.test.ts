import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, run, tx } from '../db/db.ts';
import { codeMigrations } from '../db/migrations/code.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

// Each incoming webhook posts as its own integration user (API-SPEC 3.2), so the author of record
// is the integration, never the admin who made the hook.

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

async function world() {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const ann = await inviteUser(t, admin, ws.id, 'ann@example.com');
  const channel = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Alerts' })).json.channel;
  return { admin, adminUser, ws, ann, channel };
}

type User = { id: number; kind: string; bot: number; email: string; password_hash: string | null; removed: number; name: string };
const userRow = (id: number) => one<User>(t.db, 'SELECT id, kind, bot, email, password_hash, removed, name FROM users WHERE id = ?', id)!;

test('each hook gets its own integration user, a guest with no password, and its posts are authored by it', async () => {
  const { admin, adminUser, ws, ann, channel } = await world();
  const created = await admin.post(`/workspaces/${ws.id}/webhooks/incoming`, { name: 'Deploy Alerts', channelId: channel.id, avatarUrl: 'https://example.com/a.png' });
  assert.equal(created.status, 201);
  const integrationId = created.json.webhook.userId as number;
  assert.equal(typeof integrationId, 'number');
  assert.notEqual(integrationId, adminUser.id);
  const u = userRow(integrationId);
  assert.deepEqual({ kind: u.kind, bot: u.bot, password_hash: u.password_hash, name: u.name, removed: u.removed },
    { kind: 'integration', bot: 1, password_hash: null, name: 'Deploy Alerts', removed: 0 });
  assert.match(u.email, /@integrations\.invalid$/);
  assert.equal(one<{ role: string }>(t.db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws.id, integrationId)?.role, 'GUEST');

  const anon = t.client();
  const token = created.json.token as string;
  const thread = await anon.post(`/hooks/${token}`, { title: 'Build 42', content: 'Green' });
  assert.equal(thread.status, 201);
  const seen = (await ann.client.get(`/threads/${thread.json.threadId}`)).json.thread;
  assert.equal(seen.creator, integrationId);
  assert.deepEqual(seen.mask, { name: 'Deploy Alerts', avatarUrl: 'https://example.com/a.png' });
  const comment = await anon.post(`/hooks/${token}`, { threadId: thread.json.threadId, content: 'Deployed' });
  assert.equal(comment.status, 201);
  assert.equal(one<{ creator: number }>(t.db, 'SELECT creator FROM comments WHERE id = ?', comment.json.id)?.creator, integrationId);

  // A conversation hook posts as its own integration too.
  const dm = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  const convHook = await admin.post(`/workspaces/${ws.id}/webhooks/incoming`, { name: 'Pager', conversationId: dm.id });
  const convAuthor = convHook.json.webhook.userId as number;
  assert.notEqual(convAuthor, integrationId, 'one integration user per hook');
  const msg = await anon.post(`/hooks/${convHook.json.token}`, { content: 'Disk at 91%' });
  assert.equal(msg.status, 201);
  assert.equal(one<{ creator: number }>(t.db, 'SELECT creator FROM conversation_messages WHERE id = ?', msg.json.id)?.creator, convAuthor);
  assert.equal(all(t.db, "SELECT id FROM threads WHERE creator = ? UNION ALL SELECT id FROM comments WHERE creator = ? UNION ALL SELECT id FROM conversation_messages WHERE creator = ?",
    adminUser.id, adminUser.id, adminUser.id).length, 0, 'nothing the hooks posted is authored by the admin');
});

test("the creating admin still vouches for the hook, and deleting it retires its integration user but keeps its posts", async () => {
  const { admin, ws, ann, channel } = await world();
  const promoted = await admin.patch(`/workspaces/${ws.id}/users/${ann.user.id}`, { role: 'ADMIN' });
  assert.equal(promoted.status, 200, JSON.stringify(promoted.json));
  const created = await ann.client.post(`/workspaces/${ws.id}/webhooks/incoming`, { name: 'CI', channelId: channel.id });
  const token = created.json.token as string;
  const integrationId = created.json.webhook.userId as number;
  const anon = t.client();
  const posted = await anon.post(`/hooks/${token}`, { title: 'Before', content: 'x' });
  assert.equal(posted.status, 201);
  assert.equal((await admin.patch(`/workspaces/${ws.id}/users/${ann.user.id}`, { role: 'USER' })).status, 200);
  assert.equal((await anon.post(`/hooks/${token}`, { title: 'After', content: 'x' })).status, 403, 'a demoted creator disables the hook');

  const other = await admin.post(`/workspaces/${ws.id}/webhooks/incoming`, { name: 'Builds', channelId: channel.id });
  const otherUser = other.json.webhook.userId as number;
  const kept = await anon.post(`/hooks/${other.json.token}`, { title: 'Kept', content: 'x' });
  assert.equal((await admin.del(`/workspaces/${ws.id}/webhooks/incoming/${other.json.webhook.id}`)).status, 200);
  assert.equal(userRow(otherUser).removed, 1);
  assert.equal(one<{ removed: number }>(t.db, 'SELECT removed FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws.id, otherUser)?.removed, 1);
  assert.equal(one<{ creator: number }>(t.db, 'SELECT creator FROM threads WHERE id = ?', kept.json.threadId)?.creator, otherUser);
  assert.equal(userRow(integrationId).removed, 0, 'only the deleted hook\'s user is retired');
  assert.equal((await anon.post(`/hooks/${other.json.token}`, { title: 'Gone', content: 'x' })).status, 404);
});

test('migration 58 gives each existing hook its own integration user, once', async () => {
  const { admin, ws, channel } = await world();
  const created = await admin.post(`/workspaces/${ws.id}/webhooks/incoming`, { name: 'Legacy Hook', channelId: channel.id });
  const hookId = created.json.webhook.id as number;
  const before = created.json.webhook.userId as number;
  run(t.db, 'UPDATE incoming_webhooks SET user_id = NULL WHERE id = ?', hookId);
  const m = codeMigrations.find((x) => x.version === 58)!;
  const users = () => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM users')!.n;
  const count = users();
  tx(t.db, () => m.up(t.db, {}));
  const after = one<{ user_id: number }>(t.db, 'SELECT user_id FROM incoming_webhooks WHERE id = ?', hookId)!.user_id;
  assert.ok(after && after !== before);
  assert.equal(users(), count + 1);
  const u = userRow(after);
  assert.equal(u.kind, 'integration');
  assert.equal(u.name, 'Legacy Hook');
  tx(t.db, () => m.up(t.db, {}));
  assert.equal(users(), count + 1, 'running it again adds nobody');
});
