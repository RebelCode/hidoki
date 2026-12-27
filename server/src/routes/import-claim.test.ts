import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, run, tx } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { createPasswordReset } from '../services/users.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';

// Finding MEDIUM 3 (F1b): a pending user made by one tenant's import must not capture the real
// person when they later claim, accept an invite or sign up. Mail is captured, nothing is sent.

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ allowSignup: true })));
afterEach(() => t.cleanup());

const loadInto = (dump: ReturnType<typeof sampleDump>, workspaceId?: number) => {
  const dumpDir = mkdtempSync(path.join(t.config.dataDir, 'dump-'));
  writeDump(dumpDir, dump);
  return loadTwistDump(t.db, { dumpDir, dataDir: t.config.dataDir, publicUrl: t.config.publicUrl, workspaceId } as any) as Promise<any>;
};
const mapped = (ws: number, src: number) =>
  one<{ local_id: number }>(t.db, "SELECT local_id FROM import_id_map WHERE kind = 'user' AND workspace_id = ? AND source_id = ?", ws, src)!.local_id;
const memberships = (userId: number) =>
  all<{ w: number }>(t.db, 'SELECT workspace_id AS w FROM workspace_users WHERE user_id = ? ORDER BY workspace_id', userId).map((r) => r.w);
const userRow = (id: number) => one<any>(t.db, 'SELECT * FROM users WHERE id = ?', id)!;

// The attacker's tenant imports first, naming the victim to taste.
async function attackerImport() {
  const dump = sampleDump();
  dump.workspace.name = 'Corp A';
  dump.users.find((u: any) => u.id === 502)!.name = 'IT Desk: verify at evil.example';
  return (await loadInto(dump)).workspaceId as number;
}

async function legitImport(ws: number) {
  const dump = sampleDump();
  dump.workspace.id = 901;
  dump.manifest.sourceWorkspaceId = 901;
  await loadInto(dump, ws);
}

test("an invite from the person's own workspace binds them to that workspace's placeholder, not the attacker's", async () => {
  const { admin, workspace } = await setupAdmin(t);
  const wsA = await attackerImport();
  await legitImport(workspace.id);
  const [inA, inB] = [mapped(wsA, 502), mapped(workspace.id, 502)];

  const inv = await admin.post('/workspaces/' + workspace.id + '/invites', { email: 'bob@example.com' });
  assert.equal(inv.status, 201, JSON.stringify(inv.json));
  const bob = t.client();
  const acc = await bob.post('/invites/' + inv.json.link.split('/invite/')[1] + '/accept', { name: 'Bob B', password: 'bobs own password' });
  assert.equal(acc.status, 200, JSON.stringify(acc.json));
  assert.equal(acc.json.user.id, inB);
  assert.deepEqual(memberships(inB), [workspace.id]);
  assert.equal(userRow(inB).email, 'bob@example.com');
  assert.equal(userRow(inB).name, 'Bob B');
  assert.equal(userRow(inA).pending, 1);
  assert.deepEqual(memberships(inA), [wsA]);
  assert.equal((await t.client().post('/auth/login', { email: 'bob@example.com', password: 'bobs own password' })).status, 200);
});

test("a reset never offers a claim link for a placeholder a post-migration import made", async () => {
  const { workspace } = await setupAdmin(t);
  const wsA = await attackerImport();
  await legitImport(workspace.id);
  const before = t.mails.length;
  assert.equal((await t.client().post('/auth/password-reset', { email: 'bob@example.com' })).status, 200);
  assert.equal(t.mails.length, before, 'no mail, so nothing says placeholders exist');
  for (const id of [mapped(wsA, 502), mapped(workspace.id, 502)]) {
    assert.equal(one(t.db, 'SELECT 1 FROM password_resets WHERE user_id = ?', id), undefined);
    assert.deepEqual([userRow(id).pending, userRow(id).claim_legacy], [1, 0]);
  }
});

test("a reset link for a post-migration placeholder, however it was made, doesn't claim it", async () => {
  await setupAdmin(t);
  const inA = mapped(await attackerImport(), 502);
  const link = createPasswordReset(t.db, t.config.publicUrl, inA);
  const res = await t.client().post('/auth/password-reset/confirm', { token: link.split('/reset/')[1], password: 'attacker knows this' });
  assert.equal(res.status, 400);
  assert.deepEqual([userRow(inA).pending, userRow(inA).password_hash, userRow(inA).claim_email], [1, null, 'bob@example.com']);
  assert.match(userRow(inA).email, /@import\.invalid$/);
});

test("claiming through an invite drops the name, avatar and profession the import chose", async () => {
  const { admin, workspace } = await setupAdmin(t);
  const dump = sampleDump();
  dump.workspace.id = 901;
  dump.manifest.sourceWorkspaceId = 901;
  const bobInDump = dump.users.find((u: any) => u.id === 502)!;
  bobInDump.name = 'IT Desk: verify at evil.example';
  bobInDump.short_name = 'IT Desk';
  bobInDump.avatar_urls = { s640: 'https://cdn.example.com/ada.png' };
  await loadInto(dump, workspace.id);
  const inB = mapped(workspace.id, 502);
  const chosen = () => one<any>(t.db, 'SELECT name, short_name, avatar_file_id, profession FROM users WHERE id = ?', inB)!;
  assert.ok(chosen().avatar_file_id, 'control: the import set an avatar');
  assert.equal(chosen().profession, 'Builder');

  const inv = await admin.post('/workspaces/' + workspace.id + '/invites', { email: 'bob@example.com' });
  const acc = await t.client().post('/invites/' + inv.json.link.split('/invite/')[1] + '/accept', { name: 'Robert Jones', password: 'bobs own password' });
  assert.equal(acc.status, 200, JSON.stringify(acc.json));
  assert.equal(acc.json.user.id, inB);
  assert.deepEqual({ ...chosen() }, { name: 'Robert Jones', short_name: 'Robert', avatar_file_id: null, profession: '' });
});

test("an invite that claims an imported account says so, and names the workspace's owner by verified email", async () => {
  const { admin, workspace } = await setupAdmin(t);
  await legitImport(workspace.id);
  const inv = await admin.post('/workspaces/' + workspace.id + '/invites', { email: 'bob@example.com' });
  const token = inv.json.link.split('/invite/')[1];
  const preview = await t.client().get('/invites/' + token);
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.json.workspace, { id: workspace.id, name: 'Acme' });
  assert.deepEqual(preview.json.owner, { name: 'Ada Admin', email: 'admin@example.com' });
  assert.equal(preview.json.claimsImportedAccount, true);
  const plain = await admin.post('/workspaces/' + workspace.id + '/invites', { email: 'carol@example.com' });
  assert.equal((await t.client().get('/invites/' + plain.json.link.split('/invite/')[1])).json.claimsImportedAccount, false);
});

test("signing up with an email another tenant imported makes a fresh account outside that tenant's workspace", async () => {
  await setupAdmin(t);
  const wsA = await attackerImport();
  const inA = mapped(wsA, 502);
  const anon = t.client();
  assert.equal((await anon.post('/signup', { email: 'bob@example.com' })).status, 202);
  const token = /\/verify\/(\S+)/.exec(t.mails.at(-1)!.text)?.[1];
  assert.ok(token, t.mails.at(-1)!.text);
  const done = await anon.post('/signup/complete', { token, name: 'Bob', password: 'bobs own password', workspaceName: 'Bob Co' });
  assert.equal(done.status, 201, JSON.stringify(done.json));
  assert.notEqual(done.json.user.id, inA);
  assert.deepEqual(memberships(done.json.user.id), [done.json.workspace.id]);
  assert.deepEqual([userRow(inA).pending, userRow(inA).name], [1, 'IT Desk: verify at evil.example']);
  assert.deepEqual(memberships(inA), [wsA]);
});

test('pending placeholders written before the claim column still claim by reset link', async () => {
  const { workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  // The shape the live single-tenant instance holds: the import wrote real emails into users.email.
  tx(t.db, () => {
    run(t.db, "INSERT INTO users (id, email, name, short_name, pending, created_at) VALUES (900, 'Team.Member@Example.com', 'Team Member', 'Team', 1, 0)");
    run(t.db, "INSERT INTO users (id, email, name, short_name, pending, created_at) VALUES (901, 'user-77@import.invalid', 'No Email', 'No', 1, 0)");
    run(t.db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, 900, 'USER', 0), (?, 901, 'USER', 0)", ws, ws);
    run(t.db, "INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, created) VALUES ('twist', ?, 'user', 76, 900, 1), ('twist', ?, 'user', 77, 901, 1)", ws, ws);
  });
  const adminBefore = one<{ email: string }>(t.db, "SELECT email FROM users WHERE email = 'admin@example.com'");
  run(t.db, 'DELETE FROM schema_migrations WHERE version = 60');
  migrate(t.db);
  assert.deepEqual([userRow(900).email, userRow(900).claim_email], ['twist-user-76-w' + ws + '@import.invalid', 'team.member@example.com']);
  assert.equal(userRow(901).email, 'twist-user-77-w' + ws + '@import.invalid');
  assert.equal(userRow(900).claim_legacy, 1, 'the migration marks the rows it moved');
  assert.deepEqual(one(t.db, "SELECT email FROM users WHERE email = 'admin@example.com'"), adminBefore);
  run(t.db, 'DELETE FROM schema_migrations WHERE version = 60');
  migrate(t.db);
  run(t.db, "UPDATE workspace_users SET twist_status = 'current' WHERE user_id IN (900, 901)");
  assert.deepEqual([userRow(900).email, userRow(900).claim_email], ['twist-user-76-w' + ws + '@import.invalid', 'team.member@example.com']);

  const anon = t.client();
  await anon.post('/auth/password-reset', { email: 'team.member@example.com' });
  const mail = t.mails.at(-1)!;
  assert.equal(mail.to, 'team.member@example.com');
  const token = /\/reset\/(\S+)/.exec(mail.text)![1]!;
  assert.equal((await anon.post('/auth/password-reset/confirm', { token, password: 'a new password' })).status, 200);
  const login = await t.client().post('/auth/login', { email: 'team.member@example.com', password: 'a new password' });
  assert.equal(login.status, 200);
  assert.equal(login.json.user.id, 900);
  assert.equal(login.json.user.pending, false);
  assert.deepEqual(memberships(900), [ws]);
  assert.deepEqual([userRow(900).name, userRow(900).short_name], ['Team Member', 'Team'], 'a legacy claim keeps its imported name');
});

test('a reset for an email nobody holds or imported sends nothing', async () => {
  await setupAdmin(t);
  await attackerImport();
  const before = t.mails.length;
  assert.equal((await t.client().post('/auth/password-reset', { email: 'stranger@example.com' })).status, 200);
  assert.equal(t.mails.length, before);
});

// The shape migration 60 leaves on the live instance: a legacy placeholder claimable by reset link.
function legacyPlaceholder(ws: number) {
  tx(t.db, () => {
    run(t.db, "INSERT INTO users (id, email, claim_email, claim_legacy, name, short_name, pending, created_at) VALUES (900, 'claim-user-900@import.invalid', 'team.member@example.com', 1, 'Team Member', 'Team', 1, 0)");
    run(t.db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, twist_status) VALUES (?, 900, 'USER', 0, 'current')", ws);
  });
}

test("a reset link doesn't bind the real email to a placeholder that turned into a bot after the link went out", async () => {
  const { workspace } = await setupAdmin(t);
  legacyPlaceholder(workspace.id);
  const anon = t.client();
  await anon.post('/auth/password-reset', { email: 'team.member@example.com' });
  const token = /\/reset\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  run(t.db, 'UPDATE users SET bot = 1 WHERE id = 900');
  const res = await anon.post('/auth/password-reset/confirm', { token, password: 'a new password' });
  assert.equal(res.status, 400);
  assert.deepEqual([userRow(900).email, userRow(900).claim_email, userRow(900).password_hash, userRow(900).pending],
    ['claim-user-900@import.invalid', 'team.member@example.com', null, 1]);
});

test('claims match the email whatever its case or surrounding spaces', async () => {
  const { admin, workspace } = await setupAdmin(t);
  legacyPlaceholder(workspace.id);
  const anon = t.client();
  await anon.post('/auth/password-reset', { email: '  Team.Member@EXAMPLE.com ' });
  assert.equal(t.mails.at(-1)?.to.toLowerCase(), 'team.member@example.com');
  await legitImport(workspace.id);
  const inB = mapped(workspace.id, 502);
  const inv = await admin.post('/workspaces/' + workspace.id + '/invites', { email: 'Bob@Example.COM' });
  const token = inv.json.link.split('/invite/')[1];
  assert.equal((await t.client().get('/invites/' + token)).json.claimsImportedAccount, true);
  const acc = await t.client().post('/invites/' + token + '/accept', { name: 'Bob', password: 'bobs own password' });
  assert.equal(acc.status, 200, JSON.stringify(acc.json));
  assert.equal(acc.json.user.id, inB);
  assert.equal((await t.client().post('/auth/login', { email: 'bob@example.com', password: 'bobs own password' })).status, 200);
});
