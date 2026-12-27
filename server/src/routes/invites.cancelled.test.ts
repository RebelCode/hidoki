import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { inviteUser, makeTestApp, setupAdmin, type Client } from '../testing.ts';

// Removing someone or changing their role overrides the invites sent to them before it.

let t: ReturnType<typeof makeTestApp>;
let admin: Client;
let ws: number;
beforeEach(async () => {
  t = makeTestApp({ allowSignup: true });
  const s = await setupAdmin(t);
  admin = s.admin;
  ws = s.workspace.id;
});
afterEach(() => t.cleanup());

const invite = async (email: string, role = 'USER') => {
  const r = await admin.post(`/workspaces/${ws}/invites`, { email, role });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.link.split('/invite/')[1] as string;
};
const accept = async (token: string, c = t.client()) => (await c.post(`/invites/${token}/accept`, { name: 'N', password: 'a long password' })).status;
const opens = async (token: string) => (await t.client().get('/invites/' + token)).status;
const member = (id: number) => ({ ...one<{ role: string; removed: number }>(t.db, 'SELECT role, removed FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws, id)! });
const cancelled = (id: number) => all<{ detail: string }>(t.db,
  "SELECT detail FROM audit_log WHERE operation_id = 'cancelInvites' AND workspace_id = ? AND target_type = 'user' AND target_id = ? ORDER BY id", ws, id).map((r) => JSON.parse(r.detail));
const remove = async (id: number, c = admin) => assert.equal((await c.del(`/workspaces/${ws}/users/${id}`)).status, 200);

// Bo is in the team, with open admin invites to his primary and an extra address, sent before either was his.
async function bo(role: 'USER' | 'ADMIN' = 'USER') {
  const [primary, extra, bystander] = [await invite('bo@example.com'), await invite('bo.work@example.com', 'ADMIN'), await invite('new@example.com')];
  const { client, user } = await inviteUser(t, admin, ws, 'bo@example.com', role);
  run(t.db, "INSERT INTO user_emails (user_id, email, added_at) VALUES (?, 'bo.work@example.com', 0)", user.id);
  return { client, id: user.id as number, primary, extra, bystander };
}

for (const [how, reason, act] of [
  ['an admin removes them', 'removed', (b) => remove(b.id)],
  ['they leave', 'removed', (b) => remove(b.id, b.client)],
  ['their role changes', 'role_changed', async (b) => assert.equal((await admin.patch(`/workspaces/${ws}/users/${b.id}`, { role: 'GUEST' })).status, 200)],
] as [string, string, (b: Awaited<ReturnType<typeof bo>>) => Promise<void>][]) {
  test(`invites sent before stop working once ${how}`, async () => {
    const b = await bo();
    assert.deepEqual([await opens(b.primary), await opens(b.extra)], [200, 200], 'control');
    await act(b);
    const after = member(b.id);
    for (const token of [b.primary, b.extra]) {
      assert.equal(await opens(token), 404);
      assert.equal(await accept(token, b.client), 404);
    }
    assert.deepEqual(member(b.id), after);
    const [entry, ...more] = cancelled(b.id);
    assert.equal(more.length, 0);
    assert.equal(entry.reason, reason);
    assert.equal(entry.invites.length, 2);
    assert.equal(await accept(b.bystander), 200, "someone else's invite is untouched");
    if (reason === 'removed') {
      assert.equal(await accept(await invite('bo@example.com'), b.client), 200, 'an invite sent after the removal');
      assert.equal(member(b.id).removed, 0);
    }
  });
}

test('setting the role someone already has cancels nothing', async () => {
  const b = await bo();
  assert.equal((await admin.patch(`/workspaces/${ws}/users/${b.id}`, { role: 'USER' })).status, 200);
  assert.equal(await opens(b.primary), 200);
});

test('an invite that changes a role cancels the others to the same person', async () => {
  const b = await bo();
  assert.equal(await accept(b.extra, b.client), 200);
  assert.equal(member(b.id).role, 'ADMIN');
  assert.equal(await opens(b.primary), 404);
  assert.deepEqual(cancelled(b.id).map((e) => [e.reason, e.invites.length]), [['role_changed', 1]]);
});

test('deleting an account cancels the invites to all its addresses', async () => {
  const b = await bo();
  run(t.db, "UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = 'admin@example.com') WHERE id = ?", b.id);
  const res = await b.client.post('/me/delete', { password: 'correct horse' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual([await opens(b.primary), await opens(b.extra), await opens(b.bystander)], [404, 404, 200]);
  assert.deepEqual(cancelled(b.id).map((e) => [e.reason, e.invites.length]), [['removed', 2]]);
});

test('an import that takes someone out cancels their invites, and leaves later ones and everyone else alone', async () => {
  const load = async (d: ReturnType<typeof sampleDump>) => {
    const dumpDir = mkdtempSync(path.join(t.config.dataDir, 'dump-'));
    writeDump(dumpDir, d);
    await loadTwistDump(t.db, { dumpDir, dataDir: t.config.dataDir, publicUrl: t.config.publicUrl, workspaceId: ws });
  };
  // Gina is already listed as removed when Twist is first imported, so no removal came after her invite.
  const gina = await invite('gina@example.com');
  await load(sampleDump());
  const bob = one<{ id: number }>(t.db, "SELECT id FROM users WHERE claim_email = 'bob@example.com'")!.id;
  const [before, bystander] = [await invite('bob@example.com'), await invite('new@example.com')];
  await load(sampleDump());
  assert.equal(await opens(before), 200, 'control: still current');
  const gone = sampleDump();
  gone.users.find((u) => u.id === 502)!.removed = true;
  await load(gone);
  assert.equal(await opens(before), 404);
  assert.deepEqual(cancelled(bob).map((e) => [e.reason, e.invites.length]), [['removed', 1]]);
  const after = await invite('bob@example.com');
  await load(gone);
  assert.deepEqual([await opens(after), await opens(bystander), await opens(gina)], [200, 200, 200]);
});
