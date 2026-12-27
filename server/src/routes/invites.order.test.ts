import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { hashToken } from '../auth/crypto.ts';
import { now, one, run } from '../db/db.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { inviteUser, makeTestApp, setupAdmin, type Client } from '../testing.ts';

// Removing someone or changing their role beats every invite sent before it, whichever address it went
// to and whenever they confirmed that address. An invite a current admin sends or resends later works.

let t: ReturnType<typeof makeTestApp>;
let admin: Client;
let ws: number;
beforeEach(async () => {
  t = makeTestApp({ allowSignup: true });
  const s = await setupAdmin(t);
  admin = s.admin;
  ws = s.workspace.id;
  run(t.db, 'UPDATE workspaces SET prevent_invites = 0 WHERE id = ?', ws);
});
afterEach(() => t.cleanup());

const tokenIn = (link: string) => link.split('/invite/')[1]!;
const invite = async (email: string, role = 'USER', c = admin) => {
  const r = await c.post(`/workspaces/${ws}/invites`, { email, role });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { id: r.json.invite.id as number, token: tokenIn(r.json.link) };
};
const resend = async (id: number, c = admin) => {
  const r = await c.post(`/invites/${id}/resend`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return { token: tokenIn(r.json.link), invitedBy: r.json.invite.invitedBy as number };
};
const accept = async (token: string, c = t.client()) => {
  const r = await c.post(`/invites/${token}/accept`, { name: 'N', password: 'a long password' });
  return { status: r.status, code: r.json.error?.code as string | undefined, id: r.json.user?.id as number };
};
const member = (id: number) => ({ ...one<{ role: string; removed: number }>(t.db, 'SELECT role, removed FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws, id)! });
const remove = async (id: number, c = admin) => (await c.del(`/workspaces/${ws}/users/${id}`)).status;
const setRole = async (id: number, role: string, c = admin) => (await c.patch(`/workspaces/${ws}/users/${id}`, { role })).status;
const isOpen = (id: number) => !!one(t.db, 'SELECT 1 FROM invites WHERE id = ? AND accepted_at IS NULL', id);
const admins = () => one<{ n: number }>(t.db, "SELECT count(*) AS n FROM workspace_users WHERE workspace_id = ? AND role = 'ADMIN' AND removed = 0", ws)!.n;
async function confirm(id: number, email: string) {
  const token = 'confirm-' + email + '-' + Math.random();
  run(t.db, 'INSERT INTO email_additions (token_hash, user_id, email, created_at) VALUES (?, ?, ?, ?)', hashToken(token), id, email, now());
  assert.equal((await t.client().post('/me/emails/confirm', { token })).status, 200);
}
async function dropExtra(c: Client, email: string) {
  const extra = (await c.get('/me/emails')).json.emails.find((e: any) => e.email === email);
  assert.equal((await c.del('/me/emails/' + extra.id)).status, 200);
}

test('an admin invite sent before a removal brings nobody back, however late its address is confirmed', async () => {
  const bo = await inviteUser(t, admin, ws, 'bo@example.com');
  const id = bo.user.id as number;
  const old = await invite('bo2@example.com', 'ADMIN');
  assert.equal(await remove(id), 200);
  await confirm(id, 'BO2@example.com');
  const refused = await accept(old.token, bo.client);
  assert.deepEqual([refused.status, refused.code], [403, 'rejoin_needs_invite']);
  assert.deepEqual(member(id), { role: 'USER', removed: 1 });

  const fresh = await invite('bo2@example.com');
  assert.equal((await accept(fresh.token, bo.client)).status, 200, 'an invite sent after the removal');
  assert.deepEqual(member(id), { role: 'USER', removed: 0 });
  assert.equal((await accept(old.token, bo.client)).code, 'invite_revoked', 'and the old one is still no good');
  assert.deepEqual(member(id), { role: 'USER', removed: 0 });
});

test('dropping an extra address and adding it again after a removal revives no invite', async () => {
  const bo = await inviteUser(t, admin, ws, 'bo@example.com');
  const id = bo.user.id as number;
  const old = await invite('bo2@example.com');
  await confirm(id, 'bo2@example.com');
  await dropExtra(bo.client, 'bo2@example.com');
  assert.equal(await remove(id), 200);
  await confirm(id, 'bo2@example.com');
  assert.equal((await accept(old.token, bo.client)).code, 'rejoin_needs_invite');
  assert.equal(member(id).removed, 1);
});

test('an admin invite sent before a demotion raises nobody again; one sent after it does', async () => {
  const bo = await inviteUser(t, admin, ws, 'bo@example.com', 'ADMIN');
  const id = bo.user.id as number;
  const old = await invite('bo2@example.com', 'ADMIN');
  assert.equal(await setRole(id, 'USER'), 200);
  await confirm(id, 'bo2@example.com');
  const refused = await accept(old.token, bo.client);
  assert.deepEqual([refused.status, refused.code], [410, 'invite_revoked']);
  assert.deepEqual(member(id), { role: 'USER', removed: 0 });
  await dropExtra(bo.client, 'bo2@example.com');
  const fresh = await invite('bo2@example.com', 'ADMIN');
  await confirm(id, 'bo2@example.com');
  assert.equal((await accept(fresh.token, bo.client)).status, 200);
  assert.equal(member(id).role, 'ADMIN');
});

test('resending an invite after the removal makes it a new one', async () => {
  const bo = await inviteUser(t, admin, ws, 'bo@example.com');
  const old = await invite('bo2@example.com');
  assert.equal(await remove(bo.user.id), 200);
  await confirm(bo.user.id, 'bo2@example.com');
  assert.equal((await accept(old.token, bo.client)).status, 403, 'control');
  assert.equal((await accept((await resend(old.id)).token, bo.client)).status, 200);
  assert.equal(member(bo.user.id).removed, 0);
});

test('invites and removals in the same second keep their order', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const bo = await inviteUser(t, admin, ws, 'bo@example.com');
  const id = bo.user.id as number;
  await confirm(id, 'bo2@example.com');
  await dropExtra(bo.client, 'bo2@example.com');
  for (let i = 0; i < 3; i++) {
    const before = await invite('bo2@example.com');
    assert.equal(await remove(id), 200);
    const after = await invite('bo2@example.com');
    await confirm(id, 'bo2@example.com');
    assert.equal((await accept(before.token, bo.client)).code, 'rejoin_needs_invite');
    assert.equal((await accept(after.token, bo.client)).status, 200);
    await dropExtra(bo.client, 'bo2@example.com');
  }
});

test('accepting and removing at once always ends with the person out', async () => {
  for (let i = 0; i < 6; i++) {
    const bo = await inviteUser(t, admin, ws, `bo${i}@example.com`);
    const old = await invite(`late${i}@example.com`, 'ADMIN');
    await confirm(bo.user.id, `late${i}@example.com`);
    const ops: (() => Promise<unknown>)[] = [() => remove(bo.user.id), () => accept(old.token, bo.client)];
    if (i % 2) ops.reverse();
    await Promise.all(ops.map((f) => f()));
    assert.equal(member(bo.user.id).removed, 1);
  }
});

test('no order of removals, demotions and old invites leaves the team without an admin', async () => {
  const ada = one<{ id: number }>(t.db, "SELECT id FROM users WHERE email = 'admin@example.com'")!.id;
  const boss = await inviteUser(t, admin, ws, 'boss@example.com', 'ADMIN');
  const lower = [await invite('ada2@example.com', 'GUEST', boss.client), await invite('boss2@example.com', 'GUEST')];
  await confirm(ada, 'ada2@example.com');
  await confirm(boss.user.id, 'boss2@example.com');
  await Promise.all([remove(boss.user.id), remove(ada, boss.client), accept(lower[0]!.token, admin), accept(lower[1]!.token, boss.client),
    setRole(ada, 'USER'), setRole(boss.user.id, 'USER', boss.client)]);
  assert.equal(admins(), 1);
});

test('someone who never joined is unaffected by what happens to others', async () => {
  const bo = await inviteUser(t, admin, ws, 'bo@example.com');
  const [asMember, asAdmin] = [await invite('new@example.com'), await invite('chief@example.com', 'ADMIN')];
  assert.equal(await remove(bo.user.id), 200);
  const [a, b] = [await accept(asMember.token), await accept(asAdmin.token)];
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.deepEqual([member(a.id).role, member(b.id).role], ['USER', 'ADMIN']);
});

test("a current admin's resend carries their rights, whoever sent the invite first", async () => {
  const ada = one<{ id: number }>(t.db, "SELECT id FROM users WHERE email = 'admin@example.com'")!.id;
  const bo = await inviteUser(t, admin, ws, 'bo@example.com');
  const boss = await inviteUser(t, admin, ws, 'boss@example.com', 'ADMIN');
  const mem = await inviteUser(t, admin, ws, 'mem@example.com');
  assert.equal(await remove(bo.user.id), 200);
  const byBoss = await invite('bo@example.com', 'USER', boss.client);
  const byMember = await invite('cy@example.com', 'USER', mem.client);
  assert.equal(await setRole(boss.user.id, 'USER'), 200);
  assert.equal((await accept(byBoss.token, bo.client)).code, 'rejoin_needs_invite', 'control');
  const again = await resend(byBoss.id);
  assert.equal(again.invitedBy, ada);
  assert.equal((await accept(again.token, bo.client)).status, 200);
  assert.equal(member(bo.user.id).removed, 0);

  // It follows whoever sent it last: the first sender leaving doesn't stop it, the resender's demotion does.
  await resend(byMember.id);
  assert.equal(await remove(mem.user.id), 200);
  assert.ok(isOpen(byMember.id));
});

test('only a signed-in admin can resend, and a token cannot resend an invite that makes an admin', async () => {
  const boss = await inviteUser(t, admin, ws, 'boss@example.com', 'ADMIN');
  const [toAdmin, toMember] = [await invite('chief@example.com', 'ADMIN'), await invite('new@example.com')];
  const token = t.client();
  token.bearer = (await admin.post('/me/tokens', { name: 'script' })).json.token;
  const refused = await token.post(`/invites/${toAdmin.id}/resend`);
  assert.deepEqual([refused.status, refused.json.error?.code], [403, 'session_required']);
  assert.equal((await token.post(`/invites/${toMember.id}/resend`)).status, 200, 'control: a plain invite');

  assert.equal(await setRole(boss.user.id, 'USER'), 200);
  assert.equal((await boss.client.post(`/invites/${toAdmin.id}/resend`)).status, 403);
  assert.equal((await accept(toAdmin.token)).status, 200, 'the refused resends changed nothing');
});

test('a removed member keeps no way in through an invite they sent, unless an admin has sent it again', async () => {
  const eve = await inviteUser(t, admin, ws, 'eve@example.com');
  const [own, resent] = [await invite('eve2@example.com', 'USER', eve.client), await invite('new@example.com', 'USER', eve.client)];
  const byAdmin = await invite('other@example.com');
  const { token } = await resend(resent.id);
  assert.equal(await remove(eve.user.id), 200);
  assert.equal((await accept(own.token)).status, 404);
  assert.deepEqual([(await accept(token)).status, (await accept(byAdmin.token)).status], [200, 200]);
});

test('a demotion ends the invites someone sent for a role above their new one, for good', async () => {
  const boss = await inviteUser(t, admin, ws, 'boss@example.com', 'ADMIN');
  const [a, u, g] = [await invite('a@example.com', 'ADMIN', boss.client), await invite('u@example.com', 'USER', boss.client), await invite('g@example.com', 'GUEST', boss.client)];
  const opens = async () => [(await t.client().get('/invites/' + a.token)).status, (await t.client().get('/invites/' + u.token)).status, (await t.client().get('/invites/' + g.token)).status];
  assert.deepEqual(await opens(), [200, 200, 200], 'control');
  assert.equal(await setRole(boss.user.id, 'USER'), 200);
  assert.deepEqual(await opens(), [410, 200, 200]);
  assert.equal(await setRole(boss.user.id, 'ADMIN'), 200);
  assert.deepEqual(await opens(), [410, 200, 200], 'becoming an admin again revives nothing');
  assert.equal((await accept(a.token)).code, 'invite_revoked');
  assert.equal(await setRole(boss.user.id, 'GUEST'), 200);
  assert.deepEqual(await opens(), [410, 404, 200]);
  assert.equal((await accept((await resend(a.id)).token)).status, 200, 'another admin can still send it again');
});

// Bob is 502 in the sample dump.
async function load(change: (bob: any) => void = () => {}) {
  const d = sampleDump();
  change(d.users.find((u) => u.id === 502)!);
  const dumpDir = mkdtempSync(path.join(t.config.dataDir, 'dump-'));
  writeDump(dumpDir, d);
  await loadTwistDump(t.db, { dumpDir, dataDir: t.config.dataDir, publicUrl: t.config.publicUrl, workspaceId: ws });
}
const gone = (bob: any) => void (bob.removed = true);

test('an import leaves someone an admin brought back in, and keeps one it took out until an admin does', async () => {
  await load();
  const c = t.client();
  const { id } = await accept((await invite('bob@example.com')).token, c);
  await load(gone);
  assert.equal(member(id).removed, 1, 'control: Twist removed him');
  await load();
  assert.equal(member(id).removed, 1, 'an older dump is no invite');
  assert.equal((await c.get(`/workspaces/${ws}/users`)).status, 404);
  await load(gone);

  assert.equal((await accept((await invite('bob@example.com')).token, c)).status, 200);
  const later = await invite('bob2@example.com');
  await load(gone);
  assert.deepEqual(member(id), { role: 'USER', removed: 0 });
  await confirm(id, 'bob2@example.com');
  assert.equal((await accept(later.token, c)).status, 200, 'nobody was removed, so no invite is beaten');
  await load();
  await load(gone);
  assert.equal(member(id).removed, 0, 'nor does an older dump in between change that');

  assert.equal(await remove(id), 200);
  await load();
  assert.equal(member(id).removed, 1, 'a later removal here stands too');
});

test('a removal an import makes beats an older invite to an address confirmed later', async () => {
  await load();
  const c = t.client();
  const { id } = await accept((await invite('bob@example.com')).token, c);
  const old = await invite('bob2@example.com', 'ADMIN');
  await load(gone);
  await confirm(id, 'bob2@example.com');
  assert.equal((await accept(old.token, c)).code, 'rejoin_needs_invite');
  assert.equal(member(id).removed, 1);
});

test('an import that lists every admin as removed leaves one in', async () => {
  await load();
  const { id } = await accept((await invite('bob@example.com', 'ADMIN')).token);
  const ada = one<{ id: number }>(t.db, "SELECT id FROM users WHERE email = 'admin@example.com'")!.id;
  assert.equal(await remove(ada), 200);
  await load(gone);
  assert.deepEqual([member(id), admins()], [{ role: 'ADMIN', removed: 0 }, 1]);
});
