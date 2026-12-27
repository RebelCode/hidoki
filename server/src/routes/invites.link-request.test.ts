import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { inviteUser, makeTestApp, setupAdmin, type Client } from '../testing.ts';

// An invite someone asked for through the team link lasts only as long as that link does.

let t: ReturnType<typeof makeTestApp>;
let admin: Client;
let ws: number;
beforeEach(async () => {
  t = makeTestApp();
  const s = await setupAdmin(t);
  admin = s.admin;
  ws = s.workspace.id;
  t.deps.mailer.enabled = true;
});
afterEach(() => t.cleanup());

const link = async () => (await admin.get(`/workspaces/${ws}/invite-link`)).json.link.split('/join/')[1] as string;
const ask = async (email: string, team?: string) => {
  const before = t.mails.length;
  assert.equal((await t.client().post(`/join/${team ?? await link()}/request`, { email })).status, 202);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(t.mails.length, before + 1);
  return /\/invite\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
};
const accept = async (token: string, c = t.client()) => {
  const r = await c.post(`/invites/${token}/accept`, { name: 'N', password: 'a long password' });
  return [r.status, r.json.error?.code];
};
const preview = async (token: string) => {
  const r = await t.client().get('/invites/' + token);
  return [r.status, r.json.error?.code];
};
const people = () => all(t.db, 'SELECT user_id FROM workspace_users WHERE workspace_id = ? AND removed = 0', ws).length;
const REVOKED = [410, 'invite_revoked'];
const FINE = [200, undefined];

test('a member removed after asking for an invite to another address cannot join with it', async () => {
  // The invite is mailed while mail is on; inviteUser reads the link the server hands back with it off.
  t.deps.mailer.enabled = false;
  const eve = await inviteUser(t, admin, ws, 'eve@example.com');
  t.deps.mailer.enabled = true;
  const own = await ask('eve2@example.com');
  assert.deepEqual(await preview(own), FINE, 'control');
  assert.equal((await admin.del(`/workspaces/${ws}/users/${eve.user.id}`)).status, 200);
  const before = people();
  assert.deepEqual([await preview(own), await accept(own)], [REVOKED, REVOKED]);
  assert.equal(people(), before);
  assert.equal(one(t.db, "SELECT 1 FROM users WHERE email = 'eve2@example.com'"), undefined, 'no account is left behind');
});

test('resetting the link ends the requests made with the old one, and asking again with the new one works', async () => {
  const old = await ask('new@example.com');
  assert.equal((await admin.post(`/workspaces/${ws}/invite-link/reset`)).status, 200);
  assert.deepEqual([await preview(old), await accept(old)], [REVOKED, REVOKED]);
  const fresh = await ask('new@example.com');
  assert.equal(all(t.db, "SELECT id FROM invites WHERE email = 'new@example.com'").length, 1, 'still one open invite');
  assert.deepEqual([await preview(fresh), await accept(fresh)], [FINE, FINE]);
});

test('a request works while the link it came from does', async () => {
  const token = await ask('new@example.com');
  await ask('other@example.com');
  assert.deepEqual([await preview(token), await accept(token)], [FINE, FINE]);
});

test('switching the link off, or not knowing which link it was, ends a request too', async () => {
  const [off, unknown] = [await ask('off@example.com'), await ask('unknown@example.com')];
  // As migration 112 leaves the requests already open.
  run(t.db, "UPDATE invites SET link_hash = NULL WHERE email = 'unknown@example.com'");
  assert.deepEqual([await preview(unknown), await accept(unknown), await preview(off)], [REVOKED, REVOKED, FINE]);
  run(t.db, 'UPDATE workspaces SET invite_link_token = NULL WHERE id = ?', ws);
  assert.deepEqual([await preview(off), await accept(off), await accept(unknown)], [REVOKED, REVOKED, REVOKED]);
});

test('an admin who resends a request makes it their own invite, whatever becomes of the link', async () => {
  await ask('new@example.com');
  const id = one<{ id: number }>(t.db, "SELECT id FROM invites WHERE email = 'new@example.com'")!.id;
  await admin.post(`/workspaces/${ws}/invite-link/reset`);
  const res = await admin.post(`/invites/${id}/resend`);
  assert.equal(res.status, 200);
  assert.notEqual(res.json.invite.invitedBy, null);
  const token = /\/invite\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  await admin.post(`/workspaces/${ws}/invite-link/reset`);
  assert.deepEqual([await preview(token), await accept(token)], [FINE, FINE]);
});

// Whoever could see the link and is put out of the team, or made a guest, may still hold it, so it changes
// with them. The audit log says why.

const join = async (email: string, role: 'ADMIN' | 'USER' | 'GUEST' = 'USER') => {
  t.deps.mailer.enabled = false;
  const joined = await inviteUser(t, admin, ws, email, role);
  t.deps.mailer.enabled = true;
  return { client: joined.client, id: joined.user.id as number };
};
const setRole = async (id: number, role: string) => assert.equal((await admin.patch(`/workspaces/${ws}/users/${id}`, { role })).status, 200);
const reasons = () => all<{ detail: string }>(t.db, "SELECT detail FROM audit_log WHERE operation_id = 'resetInviteLink' AND workspace_id = ? AND detail IS NOT NULL ORDER BY id", ws).map((r) => JSON.parse(r.detail));
async function load(removed: number[] = [], change: (d: ReturnType<typeof sampleDump>) => void = () => {}) {
  const d = sampleDump();
  for (const id of [505, 506]) d.users.push({ ...d.users.find((u) => u.id === 502)!, id, email: `p${id}@example.com`, name: 'P' + id });
  for (const u of d.users) if (removed.includes(u.id)) u.removed = true;
  change(d);
  const dumpDir = mkdtempSync(path.join(t.config.dataDir, 'dump-'));
  writeDump(dumpDir, d);
  await loadTwistDump(t.db, { dumpDir, dataDir: t.config.dataDir, publicUrl: t.config.publicUrl, workspaceId: ws });
}

test('a demotion to guest changes the link and ends what they asked for with it; other role changes leave it', async () => {
  const eve = await join('eve@example.com', 'ADMIN');
  const own = await ask('eve2@example.com');
  const before = await link();
  await setRole(eve.id, 'USER');
  await setRole(eve.id, 'ADMIN');
  assert.equal(await link(), before, 'members and admins may both use the link');
  assert.deepEqual(await preview(own), FINE);
  await setRole(eve.id, 'GUEST');
  assert.notEqual(await link(), before);
  assert.deepEqual([await preview(own), await accept(own)], [REVOKED, REVOKED]);
  assert.deepEqual(reasons(), [{ reason: 'made_guest', users: [eve.id] }]);
  assert.equal((await eve.client.get(`/workspaces/${ws}/invite-link`)).status, 403, 'a guest cannot read the new one');
  const after = await link();
  await setRole(eve.id, 'GUEST');
  await setRole(eve.id, 'USER');
  assert.equal(await link(), after);
});

test('accepting an invite that makes a member a guest changes the link too', async () => {
  const eve = await join('eve@example.com');
  t.deps.mailer.enabled = false;
  const r = await admin.post(`/workspaces/${ws}/invites`, { email: 'eve2@example.com', role: 'GUEST' });
  run(t.db, "INSERT INTO user_emails (user_id, email, added_at) VALUES (?, 'eve2@example.com', 0)", eve.id);
  const before = await link();
  assert.deepEqual(await accept(r.json.link.split('/invite/')[1], eve.client), FINE);
  assert.notEqual(await link(), before);
});

test('an import changes the link once when it takes out people who had joined, and not when it runs again', async () => {
  await load();
  const [bob, p505] = [await join('bob@example.com'), await join('p505@example.com')];
  const own = await ask('bob2@example.com');
  const start = await link();
  await load();
  assert.equal(await link(), start, 'control: nobody left');
  await load([506]);
  assert.equal(await link(), start, 'someone who never joined never had the link');
  await load([502, 505, 506]);
  const after = await link();
  assert.notEqual(after, start);
  assert.deepEqual([await preview(own), await accept(own)], [REVOKED, REVOKED]);
  assert.deepEqual(reasons(), [{ reason: 'member_removed', users: [bob.id, p505.id].sort((a, b) => a - b) }], 'one change for both');
  await load([502, 505, 506]);
  await load();
  await load([502, 505, 506]);
  assert.equal(await link(), after, 'a rerun leaves it alone');
  assert.equal(reasons().length, 1);
});

test('an import that fails leaves the link and the member as they were', async () => {
  await load();
  const bob = await join('bob@example.com');
  const before = await link();
  // The next person in the list can't be written, after Bob was taken out in the same transaction.
  t.db.exec("CREATE TRIGGER stop_import BEFORE UPDATE ON workspace_users WHEN NEW.user_id = 505 BEGIN SELECT raise(ABORT, 'stop'); END");
  await assert.rejects(load([502]), /stop/);
  assert.equal(await link(), before);
  assert.equal(one<{ removed: number }>(t.db, 'SELECT removed FROM workspace_users WHERE user_id = ?', bob.id)!.removed, 0);
});

test('a removal says in the audit log why the link changed; someone waiting, or a link that is off, changes nothing', async () => {
  await load();
  const eve = await join('eve@example.com');
  const before = await link();
  assert.equal((await admin.del(`/workspaces/${ws}/users/505`)).status, 200);
  assert.equal(await link(), before, 'never joined');
  assert.equal((await admin.del(`/workspaces/${ws}/users/${eve.id}`)).status, 200);
  assert.notEqual(await link(), before);
  assert.deepEqual(reasons(), [{ reason: 'member_removed', users: [eve.id] }]);
  const listed = await admin.req('GET', `/workspaces/${ws}/audit?operationId=resetInviteLink`, undefined, { 'hidoki-version': '2026-11-24' });
  assert.deepEqual(listed.json.data[0].detail, { reason: 'member_removed', users: [eve.id] });
  assert.ok(!JSON.stringify(listed.json).includes(await link()), 'never the link itself');

  const sam = await join('sam@example.com');
  run(t.db, 'UPDATE workspaces SET invite_link_token = NULL WHERE id = ?', ws);
  assert.equal((await admin.del(`/workspaces/${ws}/users/${sam.id}`)).status, 200);
  assert.equal(one<{ l: string | null }>(t.db, 'SELECT invite_link_token AS l FROM workspaces WHERE id = ?', ws)!.l, null, 'off stays off');
  assert.equal(reasons().length, 1);
});

// Nobody shut them out, and the link they know still takes any address, so ending only the request
// would stop nothing. An admin who wants them out for good resets the link.
test('leaving, or deleting your account, changes neither the link nor what was asked for with it', async () => {
  const eve = await join('eve@example.com');
  const sam = await join('sam@example.com');
  const own = await ask('eve2@example.com');
  const before = await link();
  assert.equal((await eve.client.del(`/workspaces/${ws}/users/${eve.id}`)).status, 200);
  run(t.db, "UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = 'admin@example.com') WHERE id = ?", sam.id);
  assert.equal((await sam.client.post('/me/delete', { password: 'correct horse' })).status, 200);
  assert.equal(await link(), before);
  assert.deepEqual(await preview(own), FINE);
});

test('the team link itself is not stored with the request', async () => {
  const team = await link();
  await ask('new@example.com', team);
  assert.ok(!JSON.stringify(all(t.db, 'SELECT * FROM invites')).includes(team));
});
