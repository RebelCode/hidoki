import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('admin invites a user who accepts and joins the workspace and default channel', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const inv = await admin.post(`/workspaces/${workspace.id}/invites`, { email: 'bea@example.com', role: 'USER' });
  assert.equal(inv.status, 201);
  assert.match(inv.json.link, /^http:\/\/localhost:8080\/invite\/[\w-]+$/);
  assert.equal(t.mails[0]!.to, 'bea@example.com');
  const token = inv.json.link.split('/invite/')[1];

  const anon = t.client();
  const preview = await anon.get(`/invites/${token}`);
  assert.equal(preview.json.workspace.name, 'Acme');
  assert.equal(preview.json.email, 'bea@example.com');

  const accepted = await anon.post(`/invites/${token}/accept`, { name: 'Bea User', password: 'password123' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.workspace.role, 'USER');
  assert.equal((await anon.get('/auth/me')).json.user.name, 'Bea User');
  assert.equal((await t.client().post(`/invites/${token}/accept`, { name: 'X', password: 'password123' })).status, 410);

  const users = await admin.get(`/workspaces/${workspace.id}/users`);
  assert.deepEqual(users.json.users.map((u: { email: string }) => u.email).sort(), ['admin@example.com', 'bea@example.com']);
  const general = await anon.get(`/channels/${workspace.defaultChannelId}`);
  assert.equal(general.json.channel.isMember, true);
});

test('only admins manage invites, roles and groups; last admin is protected', async () => {
  const { admin, user: adminUser, workspace } = await setupAdmin(t);
  const { client: bea, user: beaUser } = await inviteUser(t, admin, workspace.id, 'bea@example.com');
  assert.equal((await bea.post(`/workspaces/${workspace.id}/invites`, { email: 'c@example.com' })).status, 403);
  assert.equal((await bea.patch(`/workspaces/${workspace.id}`, { name: 'Nope' })).status, 403);
  const demote = await admin.patch(`/workspaces/${workspace.id}/users/${adminUser.id}`, { role: 'USER' });
  assert.equal(demote.status, 409);

  const group = await admin.post(`/workspaces/${workspace.id}/groups`, { name: 'Design', userIds: [beaUser.id] });
  assert.equal(group.status, 201);
  assert.deepEqual(group.json.group.userIds, [beaUser.id]);
  assert.equal((await bea.get(`/workspaces/${workspace.id}/groups`)).json.groups.length, 1);
  assert.equal((await bea.del(`/groups/${group.json.group.id}`)).status, 403);
  const members = await admin.put(`/groups/${group.json.group.id}/members`, { userIds: [adminUser.id, beaUser.id] });
  assert.deepEqual(members.json.group.userIds, [adminUser.id, beaUser.id].sort((a, b) => a - b));

  assert.equal((await admin.del(`/workspaces/${workspace.id}/users/${beaUser.id}`)).status, 200);
  assert.equal((await bea.get(`/workspaces/${workspace.id}`)).status, 404);
});

test('members of one workspace cannot read another', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const other = await admin.post('/workspaces', { name: 'Other' });
  assert.equal(other.status, 201);
  const { client: outsider } = await inviteUser(t, admin, other.json.workspace.id, 'out@example.com');
  assert.equal((await outsider.get(`/workspaces/${workspace.id}/users`)).status, 404);
  assert.equal((await outsider.get(`/workspaces/${workspace.id}/channels`)).status, 404);
  assert.equal((await outsider.get(`/channels/${workspace.defaultChannelId}`)).status, 404);
  assert.deepEqual((await outsider.get('/workspaces')).json.workspaces.map((w: { name: string }) => w.name), ['Other']);
});

test('a logged-in user can only accept invites sent to their own email', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const other = (await admin.post('/workspaces', { name: 'Other' })).json.workspace;
  const { client: out } = await inviteUser(t, admin, other.id, 'out@example.com');

  const foreign = await admin.post(`/workspaces/${workspace.id}/invites`, { email: 'someone@example.com' });
  const stolen = await out.post(`/invites/${foreign.json.link.split('/invite/')[1]}/accept`);
  assert.equal(stolen.status, 403);
  assert.equal(stolen.json.error.code, 'invite_email_mismatch');
  assert.equal((await out.get(`/workspaces/${workspace.id}`)).status, 404);

  const own = await admin.post(`/workspaces/${workspace.id}/invites`, { email: 'OUT@Example.com' });
  const accepted = await out.post(`/invites/${own.json.link.split('/invite/')[1]}/accept`);
  assert.equal(accepted.status, 200);
  assert.equal((await out.get(`/workspaces/${workspace.id}`)).status, 200);
});

test('an invite revoked while the password is hashing creates no account or session', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const inv = await admin.post(`/workspaces/${workspace.id}/invites`, { email: 'late@example.com' });
  const token = inv.json.link.split('/invite/')[1];
  const anon = t.client();
  const accepting = anon.post(`/invites/${token}/accept`, { name: 'Late', password: 'password123' });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await admin.del(`/invites/${inv.json.invite.id}`)).status, 200);
  const res = await accepting;
  assert.equal(res.status, 404);
  assert.equal(anon.cookie, null);
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM users WHERE email = 'late@example.com'").get()!.n, 0);
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM sessions').get()!.n, 1);
});

test('invite links never set a password on an existing account; placeholders are claimed by email', async () => {
  const { admin, workspace: acme } = await setupAdmin(t);
  t.db.prepare("INSERT INTO users (id, email, name, pending, created_at) VALUES (900, 'bob@example.com', 'Bob', 1, 0)").run();
  t.db.prepare("INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, twist_status) VALUES (?, 900, 'USER', 0, 'current')").run(acme.id);
  const passwordOf = () => t.db.prepare('SELECT password_hash FROM users WHERE id = 900').get()!.password_hash;

  const { client: mallory } = await inviteUser(t, admin, acme.id, 'mallory@example.com');
  const evil = (await mallory.post('/workspaces', { name: 'Evil' })).json.workspace;
  const foreign = await mallory.post(`/workspaces/${evil.id}/invites`, { email: 'bob@example.com' });
  assert.equal(foreign.status, 201, JSON.stringify(foreign.json));
  const attempt = await t.client().post(`/invites/${foreign.json.link.split('/invite/')[1]}/accept`, { name: 'Bob', password: 'attacker-pass' });
  assert.equal(attempt.status, 409);
  assert.equal(attempt.json.error.code, 'login_required');
  assert.equal(passwordOf(), null);

  const own = await admin.post(`/workspaces/${acme.id}/invites`, { email: 'bob@example.com' });
  const ownToken = own.json.link.split('/invite/')[1];
  const byAdmin = await t.client().post(`/invites/${ownToken}/accept`, { name: 'Bob', password: 'admin-chosen' });
  assert.equal(byAdmin.status, 409);
  assert.equal(passwordOf(), null);

  const bob = t.client();
  await bob.post('/auth/password-reset', { email: 'bob@example.com' });
  const reset = /\/reset\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  assert.equal(t.mails.at(-1)!.to, 'bob@example.com');
  assert.equal((await bob.post('/auth/password-reset/confirm', { token: reset, password: 'bobs-password' })).status, 200);
  assert.equal((await bob.post('/auth/login', { email: 'bob@example.com', password: 'bobs-password' })).status, 200);
  const accepted = await bob.post(`/invites/${ownToken}/accept`);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.user.id, 900);
  assert.equal(accepted.json.user.pending, false);
});

test('an invite to an email with a full account needs that user signed in', async () => {
  const { admin, workspace: acme } = await setupAdmin(t);
  const other = (await admin.post('/workspaces', { name: 'Other' })).json.workspace;
  await inviteUser(t, admin, other.id, 'carol@example.com');
  const before = t.db.prepare("SELECT password_hash FROM users WHERE email = 'carol@example.com'").get()!.password_hash;
  const inv = await admin.post(`/workspaces/${acme.id}/invites`, { email: 'carol@example.com' });
  const res = await t.client().post(`/invites/${inv.json.link.split('/invite/')[1]}/accept`, { name: 'C', password: 'admin-knows-this' });
  assert.equal(res.status, 409);
  assert.equal(t.db.prepare("SELECT password_hash FROM users WHERE email = 'carol@example.com'").get()!.password_hash, before);
});

test('link previews are on by default and only an admin can turn them off', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const member = await inviteUser(t, admin, ws, 'member@example.com', 'USER');
  assert.equal((await member.client.get(`/workspaces/${ws}`)).json.workspace.linkPreviews, true);
  assert.equal((await member.client.patch(`/workspaces/${ws}`, { linkPreviews: false })).status, 403);
  const res = await admin.patch(`/workspaces/${ws}`, { linkPreviews: false });
  assert.equal(res.status, 200);
  assert.equal(res.json.workspace.linkPreviews, false);
  assert.equal((await member.client.get(`/workspaces/${ws}`)).json.workspace.linkPreviews, false);
  assert.equal((await admin.patch(`/workspaces/${ws}`, { linkPreviews: 'no' })).status, 400);
});
