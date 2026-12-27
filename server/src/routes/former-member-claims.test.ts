import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { claimPlaceholder, createPasswordReset } from '../services/users.ts';
import { inviteUser, makeTestApp, setupAdmin, type Client } from '../testing.ts';

// An import brings over people who left the company, with their private chats. Whoever holds their old
// mailbox, or an admin on a server without email, must not get those chats by opening a link.
// Gina (503) left Twist; Bob (502) is still in it. Both have a private chat with Ada (501).

const SECRET = 'confidential salary chat';
const GINA_DM = 3001;
const BOB_DM = 3000;
const PRIVATE_CHANNEL = 701;

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ allowSignup: true })));
afterEach(() => t.cleanup());

function dump() {
  const d = sampleDump();
  d.channels.find((c: any) => c.id === PRIVATE_CHANNEL)!.archived = false;
  d.conversations.push({ ...d.conversations[0]!, id: GINA_DM, user_ids: [501, 503], last_obj_index: 0 });
  d.messages[GINA_DM] = [{ ...d.messages[BOB_DM]![0]!, id: 4100, conversation_id: GINA_DM, creator: 503, content: SECRET, reactions: {}, direct_mentions: [] }];
  return d;
}
async function load(ws: number, d = dump()) {
  const dumpDir = mkdtempSync(path.join(t.config.dataDir, 'dump-'));
  writeDump(dumpDir, d);
  return loadTwistDump(t.db, { dumpDir, dataDir: t.config.dataDir, publicUrl: t.config.publicUrl, workspaceId: ws } as any) as Promise<any>;
}
const local = (ws: number, src: number, kind = 'user') =>
  one<{ local_id: number }>(t.db, 'SELECT local_id FROM import_id_map WHERE kind = ? AND workspace_id = ? AND source_id = ?', kind, ws, src)!.local_id;
const userRow = (id: number) => one<any>(t.db, 'SELECT * FROM users WHERE id = ?', id)!;
const pending = (id: number) => [userRow(id).pending, userRow(id).password_hash];

async function invite(admin: Client, ws: number, email: string) {
  const res = await admin.post(`/workspaces/${ws}/invites`, { email });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return (res.json.link as string).split('/invite/')[1]!;
}
const accept = async (token: string, client = t.client()) =>
  ({ client, res: await client.post(`/invites/${token}/accept`, { name: 'New Person', password: 'a long password' }) });

async function seesNothingPrivate(client: Client, ws: number) {
  assert.equal((await client.get('/conversations/' + local(ws, GINA_DM, 'conversation'))).status, 404, 'the private chat');
  assert.equal((await client.get('/channels/' + local(ws, PRIVATE_CHANNEL, 'channel'))).status, 404, 'the private channel');
  const list = await client.get(`/workspaces/${ws}/conversations`);
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.json).includes(SECRET));
}
// Everything the others see: who is in each chat and channel, and what was written.
const content = () => ({
  chats: all(t.db, 'SELECT conversation_id, user_id FROM conversation_users ORDER BY 1, 2'),
  messages: all(t.db, 'SELECT id, creator, content, deleted FROM conversation_messages ORDER BY id'),
  privateChannel: all(t.db, 'SELECT channel_id, user_id FROM channel_members WHERE channel_id IN (SELECT id FROM channels WHERE public = 0) ORDER BY 1, 2'),
  comments: all(t.db, 'SELECT id, creator, content FROM comments ORDER BY id'),
});
const auditOf = async (admin: Client, ws: number, operation: string) => {
  const res = await admin.req('GET', `/workspaces/${ws}/audit?operationId=${operation}`, undefined, { 'hidoki-version': '2026-11-24' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.data as any[];
};

test("an invite to someone Twist lists as removed makes a new account without their private chats", async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  await load(ws);
  const gina = local(ws, 503);
  const before = content();
  assert.ok(before.messages.some((m: any) => m.content === SECRET), 'control: the private chat was imported');
  const token = await invite(admin, ws, 'gina@example.com');
  const preview = await t.client().get('/invites/' + token);
  const { client, res } = await accept(token);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  await seesNothingPrivate(client, ws);
  assert.notEqual(res.json.user.id, gina);
  assert.equal(preview.json.claimsImportedAccount, false);
  assert.deepEqual(pending(gina), [1, null]);
  assert.deepEqual(content(), before, 'nothing imported moved, changed or went');
  const [entry] = await auditOf(admin, ws, 'acceptInvite');
  assert.deepEqual(entry.detail, { importedAccount: gina, claimed: false });

  // The new account stays separate when the import runs again.
  await load(ws);
  await seesNothingPrivate(client, ws);
  assert.equal(local(ws, 503), gina);
});

test('someone who signs up with that address first gets no private chats from an invite either', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  await load(ws);
  const anon = t.client();
  await anon.post('/signup', { email: 'gina@example.com' });
  const signup = /\/verify\/(\S+)/.exec(t.mails.at(-1)!.text)![1];
  assert.equal((await anon.post('/signup/complete', { token: signup, name: 'G', password: 'a long password', workspaceName: 'Mine' })).status, 201);
  assert.equal((await anon.post(`/invites/${await invite(admin, ws, 'gina@example.com')}/accept`)).status, 200);
  await seesNothingPrivate(anon, ws);
});

test('a current member still claims their account and history, and the audit log says so without the text', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  await load(ws);
  const bob = local(ws, 502);
  const token = await invite(admin, ws, 'bob@example.com');
  assert.equal((await t.client().get('/invites/' + token)).json.claimsImportedAccount, true);
  const { client, res } = await accept(token);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.user.id, bob);
  const chat = local(ws, BOB_DM, 'conversation');
  assert.equal((await client.get('/conversations/' + chat)).status, 200);
  assert.match(JSON.stringify((await client.get(`/conversations/${chat}/messages`)).json), /mango/);
  const [entry] = await auditOf(admin, ws, 'acceptInvite');
  assert.deepEqual(entry.detail, { importedAccount: bob, claimed: true });
  assert.ok(!JSON.stringify(all(t.db, 'SELECT * FROM audit_log')).includes('mango'));
});

test("someone whose Twist status the export doesn't say can't be claimed", async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  const d = dump();
  delete d.users.find((u: any) => u.id === 503)!.removed;
  await load(ws, d);
  const { client, res } = await accept(await invite(admin, ws, 'gina@example.com'));
  assert.equal(res.status, 200);
  assert.notEqual(res.json.user.id, local(ws, 503));
  await seesNothingPrivate(client, ws);
});

// A removal cancels the invites already open; an admin's new one lets them in with a separate account.
for (const [name, oldInvite, change] of [
  ['is removed in Twist', 404, (d: ReturnType<typeof dump>) => void (d.users.find((u: any) => u.id === 503)!.removed = true)],
  ["is missing from Twist's list", 200, (d: ReturnType<typeof dump>) => void (d.users = d.users.filter((u: any) => u.id !== 503))],
] as const) {
  test(`an invite sent before someone ${name} stops claiming once the import runs again`, async () => {
    const { admin, workspace: { id: ws } } = await setupAdmin(t);
    const d = dump();
    d.users.find((u: any) => u.id === 503)!.removed = false;
    await load(ws, d);
    const token = await invite(admin, ws, 'gina@example.com');
    assert.equal((await t.client().get('/invites/' + token)).json.claimsImportedAccount, true, 'control: claimable while current');
    change(d);
    await load(ws, d);
    let { client, res } = await accept(token);
    assert.equal(res.status, oldInvite);
    if (oldInvite === 404) ({ client, res } = await accept(await invite(admin, ws, 'gina@example.com')));
    assert.equal(res.status, 200);
    assert.notEqual(res.json.user.id, local(ws, 503));
    await seesNothingPrivate(client, ws);
  });
}

test('someone an admin removed here before they joined is no longer claimable', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  await load(ws);
  const bob = local(ws, 502);
  assert.equal((await admin.del(`/workspaces/${ws}/users/${bob}`)).status, 200);
  const { client, res } = await accept(await invite(admin, ws, 'bob@example.com'));
  assert.equal(res.status, 200);
  assert.notEqual(res.json.user.id, bob);
  assert.equal((await client.get('/conversations/' + local(ws, BOB_DM, 'conversation'))).status, 404);
});

test("an account made with a former member's address before the import doesn't receive their chats", async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  const { client, user } = await inviteUser(t, admin, ws, 'gina@example.com');
  const { user: bob } = await inviteUser(t, admin, ws, 'bob@example.com');
  await load(ws);
  assert.notEqual(local(ws, 503), user.id);
  await seesNothingPrivate(client, ws);
  assert.equal(local(ws, 502), bob.id, 'a current member who joined first still gets theirs');
});

test('the team link is no way in for a former member', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  await load(ws);
  t.deps.mailer.enabled = true;
  const link = (await admin.get(`/workspaces/${ws}/invite-link`)).json.link.split('/join/')[1];
  assert.equal((await t.client().post(`/join/${link}/request`, { email: 'gina@example.com' })).status, 202);
  await new Promise((r) => setTimeout(r, 10));
  const token = /\/invite\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  const { res } = await accept(token);
  assert.equal(res.status, 403);
  assert.equal(res.json.error.code, 'rejoin_needs_invite');
  assert.equal(one(t.db, "SELECT 1 FROM users WHERE email = 'gina@example.com'"), undefined);
});

// The rows migration 60 moved off the single-tenant install are the ones a reset link claims.
test('neither a reset request nor a link already sent claims a former member; a current one still can', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  await load(ws);
  run(t.db, 'UPDATE users SET claim_legacy = 1 WHERE claim_email IS NOT NULL');
  const [gina, bob] = [local(ws, 503), local(ws, 502)];
  const before = t.mails.length;
  await t.client().post('/auth/password-reset', { email: 'gina@example.com' });
  await t.client().post('/auth/password-reset', { email: userRow(gina).email });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(t.mails.length, before);
  const old = createPasswordReset(t.db, t.config.publicUrl, gina).split('/reset/')[1];
  assert.equal((await t.client().post('/auth/password-reset/confirm', { token: old, password: 'a long password' })).status, 400);
  assert.throws(() => claimPlaceholder(t.db, gina, { name: 'G' }));
  // Without a claim address there is nothing to bind, and still nothing to hand over.
  run(t.db, 'UPDATE users SET claim_email = NULL WHERE id = ?', gina);
  const bare = createPasswordReset(t.db, t.config.publicUrl, gina).split('/reset/')[1];
  assert.equal((await t.client().post('/auth/password-reset/confirm', { token: bare, password: 'a long password' })).status, 400);
  assert.deepEqual(pending(gina), [1, null]);

  await t.client().post('/auth/password-reset', { email: 'bob@example.com' });
  await new Promise((r) => setTimeout(r, 10));
  const token = /\/reset\/(\S+)/.exec(t.mails.at(-1)!.text)![1];
  assert.equal((await t.client().post('/auth/password-reset/confirm', { token, password: 'a long password' })).status, 200);
  assert.equal(userRow(bob).email, 'bob@example.com');
  const [entry] = await auditOf(admin, ws, 'confirmPasswordReset');
  assert.deepEqual([entry.target, entry.detail], [{ type: 'user', id: bob }, { importedAccount: bob, claimed: true }]);
});

// A removal made here is the admin's decision, and Twist still listing the person doesn't undo it.
test('importing again leaves someone an admin removed here removed, waiting or joined', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  const d = dump();
  d.users.find((u: any) => u.id === 503)!.removed = false;
  d.channels.find((c: any) => c.id === PRIVATE_CHANNEL)!.user_ids = [501, 502, 503];
  await load(ws, d);
  const [bob, gina] = [local(ws, 502), local(ws, 503)];
  const joined = await accept(await invite(admin, ws, 'bob@example.com'));
  const chat = '/conversations/' + local(ws, BOB_DM, 'conversation');
  assert.equal(joined.res.json.user.id, bob);
  assert.equal((await joined.client.get(chat)).status, 200, 'control: he reads his chat while he is in');
  for (const id of [bob, gina]) assert.equal((await admin.del(`/workspaces/${ws}/users/${id}`)).status, 200);
  await load(ws, d);
  assert.deepEqual(all<any>(t.db, 'SELECT removed FROM workspace_users WHERE user_id IN (?, ?)', bob, gina).map((r) => r.removed), [1, 1]);
  assert.equal((await joined.client.get(chat)).status, 404);
  const { client, res } = await accept(await invite(admin, ws, 'gina@example.com'));
  assert.equal(res.status, 200);
  assert.notEqual(res.json.user.id, gina);
  await seesNothingPrivate(client, ws);

  // An admin's own invite brings Bob back, into what the invite gives and not the import's channels.
  assert.equal((await joined.client.post(`/invites/${await invite(admin, ws, 'bob@example.com')}/accept`)).status, 200);
  assert.equal((await joined.client.get(chat)).status, 200);
  assert.equal((await joined.client.get('/channels/' + local(ws, PRIVATE_CHANNEL, 'channel'))).status, 404);
});

test('someone Twist listed as removed and now lists as current can claim their account again', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  const d = dump();
  await load(ws, d);
  d.users.find((u: any) => u.id === 503)!.removed = false;
  await load(ws, d);
  const { res } = await accept(await invite(admin, ws, 'gina@example.com'));
  assert.equal(res.json.user.id, local(ws, 503));
});

test("an export that couldn't read the whole member list changes nobody it leaves out", async () => {
  const { workspace: { id: ws } } = await setupAdmin(t);
  const d = dump();
  await load(ws, d);
  d.users = d.users.filter((u: any) => u.id !== 502);
  d.manifest.steps.users = { status: 'partial' };
  await load(ws, d);
  const status = () => one<any>(t.db, 'SELECT twist_status AS s FROM workspace_users WHERE user_id = ?', local(ws, 502)).s;
  assert.equal(status(), 'current');
  d.manifest.steps.users = { status: 'done' };
  await load(ws, d);
  assert.equal(status(), null, 'control: a complete list does');
});

async function signUp(email: string): Promise<Client> {
  const c = t.client();
  await c.post('/signup', { email });
  const token = /\/verify\/(\S+)/.exec(t.mails.at(-1)!.text)![1];
  assert.equal((await c.post('/signup/complete', { token, name: 'G', password: 'a long password', workspaceName: 'Mine' })).status, 201);
  return c;
}
const addExtra = (primary: string, email: string) =>
  run(t.db, 'INSERT INTO user_emails (user_id, email, added_at) SELECT id, ?, 0 FROM users WHERE email = ?', email, primary);

test('signed in, the team link refuses a former member by their primary or an extra address', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  await load(ws);
  const link = (await admin.get(`/workspaces/${ws}/invite-link`)).json.link.split('/join/')[1];
  const primary = await signUp('gina@example.com');
  const extra = await signUp('g@home.example');
  const stranger = await signUp('new@home.example');
  addExtra('g@home.example', 'gina@example.com');
  run(t.db, "UPDATE users SET email = 'gina.old@example.com' WHERE email = 'gina@example.com'");
  const joins = async (c: Client) => {
    const res = await c.post(`/join/${link}/accept`, {});
    return [res.status, res.json.error?.code];
  };
  assert.deepEqual(await joins(extra), [403, 'rejoin_needs_invite']);
  run(t.db, "DELETE FROM user_emails WHERE email = 'gina@example.com'");
  run(t.db, "UPDATE users SET email = 'gina@example.com' WHERE email = 'gina.old@example.com'");
  assert.deepEqual(await joins(primary), [403, 'rejoin_needs_invite']);
  assert.deepEqual(await joins(stranger), [200, undefined], 'control: anyone else joins');
});

test('an invite asked for through the team link at another address refuses a former member too', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  await load(ws);
  t.deps.mailer.enabled = true;
  const client = await signUp('g@home.example');
  const link = (await admin.get(`/workspaces/${ws}/invite-link`)).json.link.split('/join/')[1];
  assert.equal((await t.client().post(`/join/${link}/request`, { email: 'g@home.example' })).status, 202);
  await new Promise((r) => setTimeout(r, 10));
  const token = /\/invite\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  addExtra('g@home.example', 'gina@example.com');
  const res = await client.post(`/invites/${token}/accept`);
  assert.deepEqual([res.status, res.json.error?.code], [403, 'rejoin_needs_invite']);
  // An admin who invites them knowingly still can.
  t.deps.mailer.enabled = false;
  assert.equal((await client.post(`/invites/${await invite(admin, ws, 'g@home.example')}/accept`)).status, 200);
});

test('the invite page and the member list say when the import still has to confirm someone', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  await load(ws);
  const { client: member } = await inviteUser(t, admin, ws, 'member@example.com');
  const flagged = async (c: Client) => (await c.get(`/workspaces/${ws}/users`)).json.users.filter((u: any) => u.importUnconfirmed).map((u: any) => u.id);
  const token = await invite(admin, ws, 'bob@example.com');
  const preview = async () => (await t.client().get('/invites/' + token)).json;
  assert.equal((await preview()).importUnconfirmed, false);
  assert.deepEqual(await flagged(admin), []);
  run(t.db, 'UPDATE workspace_users SET twist_status = NULL WHERE user_id = ?', local(ws, 502));
  assert.deepEqual([(await preview()).importUnconfirmed, (await preview()).claimsImportedAccount], [true, false]);
  assert.deepEqual(await flagged(admin), [local(ws, 502)]);
  assert.deepEqual(await flagged(member), [], 'only admins are told');
  const gina = await invite(admin, ws, 'gina@example.com');
  assert.equal((await t.client().get('/invites/' + gina)).json.importUnconfirmed, false, 'Twist said she left');
  await load(ws);
  assert.deepEqual([(await preview()).importUnconfirmed, (await preview()).claimsImportedAccount], [false, true], 'the import confirms him');
});

test('an invite asked for through the team link leaves a guest a guest, here or imported', async () => {
  const { admin, workspace: { id: ws } } = await setupAdmin(t);
  const d = dump();
  d.users.find((u: any) => u.id === 502)!.user_type = 'GUEST';
  await load(ws, d);
  const { client: guest, user } = await inviteUser(t, admin, ws, 'guest@example.com', 'GUEST');
  t.deps.mailer.enabled = true;
  const link = (await admin.get(`/workspaces/${ws}/invite-link`)).json.link.split('/join/')[1];
  const ask = async (email: string) => {
    assert.equal((await t.client().post(`/join/${link}/request`, { email })).status, 202);
    await new Promise((r) => setTimeout(r, 10));
    return /\/invite\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  };
  const role = (id: number) => one<any>(t.db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws, id).role;
  const token = await ask('second@example.com');
  addExtra('guest@example.com', 'second@example.com');
  const res = await guest.post(`/invites/${token}/accept`);
  assert.deepEqual([res.status, res.json.workspace.role, role(user.id)], [200, 'GUEST', 'GUEST']);
  const bob = await accept(await ask('bob@example.com'));
  assert.deepEqual([bob.res.json.user.id, role(local(ws, 502))], [local(ws, 502), 'GUEST']);
  const stranger = await accept(await ask('new@example.com'));
  assert.equal(role(stranger.res.json.user.id), 'USER', 'control: anyone else joins as a member');
});
