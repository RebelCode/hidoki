import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { hashPassword } from '../auth/crypto.ts';
import { now, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { fileRelPath, newFileId } from '../services/files.ts';
import { addWorkspaceMember, createWorkspace } from '../services/workspaces.ts';
import { ensureSyncRow } from '../sync/twist/store.ts';
import { makeTestApp, type Client } from '../testing.ts';
import { comment, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const PASSWORD = 'correct horse';
const count = (sql: string, ...args: (string | number)[]) => (t.db.prepare(sql).get(...args) as { n: number }).n;

// Everyone invited by world() gets a known password, so the deletion routes can be confirmed.
async function withPasswords() {
  const w = await world(t);
  const hash = await hashPassword(PASSWORD);
  for (const id of Object.values(w.ids)) run(t.db, 'UPDATE users SET password_hash = ? WHERE id = ?', hash, id);
  return w;
}

// A second team, 'Beta', run by Cara with Bob as a member, with content of its own.
async function beta(w: Awaited<ReturnType<typeof world>>) {
  const id = createWorkspace(t.db, 'Beta', w.ids.cara);
  addWorkspaceMember(t.db, id, w.ids.bob, 'USER');
  const channel = (t.db.prepare('SELECT default_channel_id AS c FROM workspaces WHERE id = ?').get(id) as { c: number }).c;
  const thread = await newThread(w.cara, channel, { title: 'Beta plan' });
  await comment(w.cara, thread.id, { content: 'beta comment' });
  await comment(w.bob, thread.id, { content: 'bob in beta' });
  return { id, channel, thread };
}

const TABLES = ['channels', 'threads', 'comments', 'conversations', 'conversation_messages', 'files', 'groups', 'invites', 'mentions',
  'incoming_webhooks', 'outgoing_webhooks', 'webhook_endpoints', 'agents', 'twist_sync', 'shortcuts', 'jobs', 'notification_settings', 'search', 'events'];
// Row counts for one team, to prove another team is the same before and after.
const snapshot = (ws: number): Record<string, number> => ({
  ...Object.fromEntries(TABLES.map((tb) => [tb, count(`SELECT count(*) AS n FROM ${tb} WHERE workspace_id = ?`, ws)])),
  members: count('SELECT count(*) AS n FROM workspace_users WHERE workspace_id = ? AND removed = 0', ws),
  reactions: count("SELECT count(*) AS n FROM reactions WHERE target_type = 'comment' AND target_id IN (SELECT id FROM comments WHERE workspace_id = ?)", ws),
});

function fillWorkspace(w: Awaited<ReturnType<typeof world>>) {
  const ws = w.ws;
  const t0 = now();
  const agent = createAgentRecord(t.db, { workspaceId: ws, ownerId: w.ids.admin, name: 'Helper', channelIds: [] });
  const fileId = newFileId();
  const rel = fileRelPath(ws, fileId);
  mkdirSync(path.dirname(path.join(t.config.dataDir, rel)), { recursive: true });
  writeFileSync(path.join(t.config.dataDir, rel), 'x');
  run(t.db, 'INSERT INTO files (id, workspace_id, uploader, file_name, mime, size, sha256, created_at, path) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)',
    fileId, ws, w.ids.admin, 'a.txt', 'text/plain', 'x', t0, rel);
  run(t.db, "INSERT INTO shortcuts (user_id, workspace_id, keys, kind, target, created_at, updated_at) VALUES (?, ?, 'k', 'place', '{}', 0, 0)", w.ids.admin, ws);
  run(t.db, 'INSERT INTO groups (workspace_id, name, created_at) VALUES (?, ?, 0)', ws, 'Team');
  ensureSyncRow(t.db, ws);
  return { agent, rel };
}

test('deleting a team needs an admin, a session and the right password, and leaves everything in place when refused', async () => {
  const w = await withPasswords();
  const before = snapshot(w.ws);
  assert.equal((await w.bob.post(`/workspaces/${w.ws}/delete`, { password: PASSWORD })).status, 403, 'a member is not an admin');
  const outsider = t.client();
  const other = await outsiderOf(outsider, w.ws);
  assert.equal((await other.post(`/workspaces/${w.ws}/delete`, { password: PASSWORD })).status, 404, 'a stranger learns nothing');
  const wrong = await w.admin.post(`/workspaces/${w.ws}/delete`, { password: 'nope' });
  assert.equal(wrong.status, 401);
  assert.equal((await w.admin.post(`/workspaces/${w.ws}/delete`, {})).status, 422);
  assert.equal(count('SELECT count(*) AS n FROM workspaces WHERE id = ?', w.ws), 1);
  assert.deepEqual(snapshot(w.ws), before);
  const pat = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['members:admin'], workspaceId: w.ws }).token;
  const res = await t.app.request(`/api/v1/workspaces/${w.ws}/delete`, { method: 'POST', headers: { authorization: `Bearer ${pat}`, 'content-type': 'application/json', 'x-requested-with': 'hidoki' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(res.status, 403, 'a personal token cannot delete a team');
  assert.equal(count('SELECT count(*) AS n FROM workspaces WHERE id = ?', w.ws), 1);
});

// A stranger: someone with a team of their own and no place in this one.
async function outsiderOf(client: Client, ws: number) {
  const id = Number(run(t.db, "INSERT INTO users (email, name, created_at, password_hash) VALUES ('zed@example.com', 'Zed', 0, ?)", await hashPassword(PASSWORD)).lastInsertRowid);
  const theirs = createWorkspace(t.db, 'Zed team', id);
  assert.equal(count('SELECT count(*) AS n FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', theirs, id), 1, 'the stranger is in a team');
  assert.equal(count('SELECT count(*) AS n FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws, id), 0, 'and not in this one');
  const login = await client.post('/auth/login', { email: 'zed@example.com', password: PASSWORD });
  assert.equal(login.status, 200, `stranger ${id} logs in`);
  return client;
}

test('deleting a team removes its data, files, search rows and Twist sync, and nothing of another team', async () => {
  const w = await withPasswords();
  const b = await beta(w);
  const thread = await newThread(w.bob, w.pub, { title: 'Alpha launch' });
  const c = await comment(w.cara, thread.id, { content: 'alpha comment' });
  run(t.db, "INSERT INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES ('comment', ?, ?, 'x', 0)", c.id, w.ids.bob);
  const { agent, rel } = fillWorkspace(w);
  const betaBefore = snapshot(b.id);
  assert.ok(betaBefore.threads > 0 && betaBefore.search > 0 && betaBefore.events > 0, 'control: the other team has data to lose');
  const alphaBefore = snapshot(w.ws);
  assert.ok(alphaBefore.threads > 0 && alphaBefore.search > 0 && alphaBefore.files === 1 && alphaBefore.twist_sync === 1 && alphaBefore.agents === 1, 'control: the team has data');
  assert.equal(existsSync(path.join(t.config.dataDir, rel)), true);

  const res = await w.admin.post(`/workspaces/${w.ws}/delete`, { password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.json));

  assert.equal(count('SELECT count(*) AS n FROM workspaces WHERE id = ?', w.ws), 0);
  const after = snapshot(w.ws);
  for (const [key, n] of Object.entries(after)) assert.equal(n, 0, `${key} left in the deleted team`);
  assert.equal(count("SELECT count(*) AS n FROM reactions WHERE target_type = 'comment' AND target_id = ?", c.id), 0);
  assert.equal(count('SELECT count(*) AS n FROM users WHERE id = ?', agent), 0, 'the team agent goes with it');
  assert.equal(count('SELECT count(*) AS n FROM credentials WHERE workspace_id = ?', w.ws), 0);
  assert.equal(existsSync(path.join(t.config.dataDir, rel)), false, 'the file is unlinked after the commit');
  assert.deepEqual(snapshot(b.id), betaBefore, 'the other team is exactly as it was');
  for (const id of [w.ids.admin, w.ids.bob, w.ids.cara]) assert.equal(count('SELECT count(*) AS n FROM users WHERE id = ? AND removed = 0', id), 1, 'people stay');
  assert.equal((await w.bob.get(`/workspaces/${b.id}/users`)).status, 200, 'a member keeps their session and their other team');
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/users`)).status, 404);
  const audit = t.db.prepare("SELECT workspace_id, target_id FROM audit_log WHERE operation_id = 'deleteWorkspace'").all() as { workspace_id: number | null; target_id: number }[];
  assert.deepEqual(audit.map((r) => ({ ...r })), [{ workspace_id: null, target_id: w.ws }], 'the record of the deletion survives, tied to no team');
});

test('a deleted team leaves no history for a team that has its id', async () => {
  const w = await withPasswords();
  const solo = createWorkspace(t.db, 'Solo', w.ids.admin);
  const channel = (t.db.prepare('SELECT default_channel_id AS c FROM workspaces WHERE id = ?').get(solo) as { c: number }).c;
  await newThread(w.admin, channel, { title: 'Secret plan' });
  assert.equal((await w.admin.post(`/workspaces/${solo}/delete`, { password: PASSWORD })).status, 200);
  assert.equal(count('SELECT count(*) AS n FROM audit_log WHERE workspace_id = ?', solo), 0);
  run(t.db, 'UPDATE id_marks SET highest_deleted = 0');
  const again = createWorkspace(t.db, 'Fresh', w.ids.admin);
  assert.equal(again, solo, 'control: with its mark gone, the id is handed out again');
  assert.equal(count('SELECT count(*) AS n FROM events WHERE workspace_id = ? AND thread_id IS NOT NULL', again), 0);
  assert.equal(count('SELECT count(*) AS n FROM search WHERE workspace_id = ?', again), 0);
});

test('the account preview names the teams that block deletion and the ones that would go too', async () => {
  const w = await withPasswords();
  const solo = createWorkspace(t.db, 'Solo', w.ids.bob);
  const first = await w.admin.get('/me/deletion');
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { blockedBy: [{ id: w.ws, name: 'Acme' }], willDelete: [] });
  const second = await w.bob.get('/me/deletion');
  assert.deepEqual(second.json, { blockedBy: [], willDelete: [{ id: solo, name: 'Solo' }] });
  assert.deepEqual((await w.cara.get('/me/deletion')).json, { blockedBy: [], willDelete: [] });
  assert.equal((await t.client().get('/me/deletion')).status, 401);
});

test('the only admin of a team that has other people cannot delete their account until they hand over admin', async () => {
  const w = await withPasswords();
  const res = await w.admin.post('/me/delete', { password: PASSWORD });
  assert.equal(res.status, 409);
  assert.equal(res.json.error?.code ?? res.json.code, 'last_admin');
  assert.equal(count('SELECT count(*) AS n FROM users WHERE id = ? AND removed = 0', w.ids.admin), 1, 'the account is untouched');
  assert.equal((await w.admin.get('/auth/me')).status, 200, 'and still signed in');
  assert.equal((await w.admin.patch(`/workspaces/${w.ws}/users/${w.ids.bob}`, { role: 'ADMIN' })).status, 200);
  const done = await w.admin.post('/me/delete', { password: PASSWORD });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal(count('SELECT count(*) AS n FROM workspaces WHERE id = ?', w.ws), 1, 'the team stays with its other admin');
});

test('a wrong or missing password deletes nothing', async () => {
  const w = await withPasswords();
  assert.equal((await w.bob.post('/me/delete', { password: 'nope' })).status, 401);
  assert.equal((await w.bob.post('/me/delete', {})).status, 422);
  assert.equal((await w.bob.get('/auth/me')).status, 200);
  assert.equal(count('SELECT count(*) AS n FROM users WHERE id = ? AND removed = 0', w.ids.bob), 1);
});

test('deleting an account ends access, keeps the posts under a deleted user and touches no other account', async () => {
  const w = await withPasswords();
  const b = await beta(w);
  const thread = await newThread(w.bob, w.pub, { title: 'Bob wrote this' });
  await comment(w.bob, thread.id, { content: 'and this' });
  const avatar = newFileId();
  const avatarRel = fileRelPath(null, avatar);
  mkdirSync(path.dirname(path.join(t.config.dataDir, avatarRel)), { recursive: true });
  writeFileSync(path.join(t.config.dataDir, avatarRel), 'img');
  run(t.db, 'INSERT INTO files (id, workspace_id, uploader, file_name, mime, size, sha256, created_at, path) VALUES (?, NULL, ?, ?, ?, 1, ?, 0, ?)', avatar, w.ids.bob, 'a.png', 'image/png', 'x', avatarRel);
  run(t.db, 'UPDATE users SET avatar_file_id = ? WHERE id = ?', avatar, w.ids.bob);
  run(t.db, "INSERT INTO user_emails (user_id, email, added_at) VALUES (?, 'bob2@example.com', 0)", w.ids.bob);
  const owned = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.bob, name: 'Bob bot', channelIds: [] });
  t.db.prepare("INSERT INTO conversations (id, workspace_id, title, creator, created_at, last_active_at) VALUES (900, ?, '', ?, 0, 0)").run(w.ws, w.ids.bob);
  for (const uid of [w.ids.bob, w.ids.dan]) t.db.prepare('INSERT INTO conversation_users (conversation_id, user_id) VALUES (900, ?)').run(uid);
  const dan = snapshot(w.ws); // the team before Bob goes
  const betaBefore = snapshot(b.id);
  const others = t.db.prepare('SELECT id, name, email, password_hash FROM users WHERE id != ? AND kind = \'human\' ORDER BY id').all(w.ids.bob);

  const res = await w.bob.post('/me/delete', { password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.deletedWorkspaces, []);
  assert.match(res.res.headers.get('set-cookie') ?? '', /Max-Age=0|expires=/i, 'the session cookie is cleared');

  const row = t.db.prepare('SELECT * FROM users WHERE id = ?').get(w.ids.bob) as any;
  assert.equal(row.removed, 1);
  assert.equal(row.name, 'Deleted user');
  assert.equal(row.password_hash, null);
  assert.equal(row.avatar_file_id, null);
  assert.ok(!row.email.includes('bob'), 'the address is gone');
  assert.equal(count('SELECT count(*) AS n FROM sessions WHERE user_id = ?', w.ids.bob), 0);
  assert.equal(count('SELECT count(*) AS n FROM user_emails WHERE user_id = ?', w.ids.bob), 0);
  assert.equal(count('SELECT count(*) AS n FROM workspace_users WHERE user_id = ? AND removed = 0', w.ids.bob), 0);
  assert.equal(count('SELECT count(*) AS n FROM channel_members WHERE user_id = ?', w.ids.bob), 0);
  assert.equal(existsSync(path.join(t.config.dataDir, avatarRel)), false, 'the avatar file is unlinked');
  assert.equal(count('SELECT count(*) AS n FROM files WHERE id = ?', avatar), 0);
  assert.equal((await w.bob.get('/auth/me')).status, 401, 'the old session is dead');
  assert.equal((await t.client().post('/auth/login', { email: 'bob@example.com', password: PASSWORD })).status, 401, 'and so is the login');

  assert.equal(count('SELECT count(*) AS n FROM threads WHERE id = ? AND creator = ?', thread.id, w.ids.bob), 1, 'the thread stays');
  assert.equal(count('SELECT count(*) AS n FROM comments WHERE creator = ?', w.ids.bob), 2, 'so do both comments, in two teams');
  const seen = await w.cara.get(`/threads/${thread.id}`);
  assert.equal(seen.status, 200);
  assert.ok(JSON.stringify(seen.json).includes('Bob wrote this'), 'readable by the team');

  const agent = t.db.prepare('SELECT owner_id, status FROM agents WHERE user_id = ?').get(owned) as { owner_id: number | null; status: string };
  assert.deepEqual({ ...agent }, { owner_id: null, status: 'paused' }, 'an agent they owned is paused, not deleted');
  assert.equal(count("SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = 900 AND system_message LIKE '%USER_NOT_FOUND%'"), 1, 'the person on the other end of the DM is told');
  // Events are the log of what happened, and leaving is one more thing that happened.
  const stable = (s: Record<string, number>) => ({ ...s, events: 0 });
  assert.deepEqual(stable(snapshot(w.ws)), stable({ ...dan, conversation_messages: dan.conversation_messages + 1, members: dan.members - 1 }));
  assert.deepEqual(stable(snapshot(b.id)), stable({ ...betaBefore, members: betaBefore.members - 1 }), 'the other team keeps its content');
  assert.deepEqual(t.db.prepare('SELECT id, name, email, password_hash FROM users WHERE id != ? AND kind = \'human\' ORDER BY id').all(w.ids.bob), others, 'nobody else changed');
  const reuse = await t.client().post('/auth/login', { email: 'bob@example.com', password: PASSWORD });
  assert.equal(reuse.status, 401);
  const audit = t.db.prepare("SELECT actor_user_id, workspace_id FROM audit_log WHERE operation_id = 'deleteAccount' ORDER BY workspace_id").all() as any[];
  assert.deepEqual(audit.map((r) => r.actor_user_id), [w.ids.bob, w.ids.bob], 'one audit row for each team they left');
});

test('deleting an account also deletes a team where nobody else is left, and only that team', async () => {
  const w = await withPasswords();
  const solo = createWorkspace(t.db, 'Solo', w.ids.bob);
  const channel = (t.db.prepare('SELECT default_channel_id AS c FROM workspaces WHERE id = ?').get(solo) as { c: number }).c;
  await newThread(w.bob, channel, { title: 'Alone' });
  const agent = createAgentRecord(t.db, { workspaceId: solo, ownerId: w.ids.bob, name: 'Solo bot', channelIds: [] });
  const alpha = snapshot(w.ws);
  const res = await w.bob.post('/me/delete', { password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.deletedWorkspaces, [{ id: solo, name: 'Solo' }]);
  assert.equal(count('SELECT count(*) AS n FROM workspaces WHERE id = ?', solo), 0);
  assert.equal(count('SELECT count(*) AS n FROM users WHERE id = ?', agent), 0);
  assert.equal(snapshot(w.ws).threads, alpha.threads, 'the team they only left is intact');
});

test('a team an account deletion rolls back with it keeps every row', async () => {
  const w = await withPasswords();
  const solo = createWorkspace(t.db, 'Solo', w.ids.bob);
  fillWorkspace({ ...w, ws: solo, ids: { ...w.ids, admin: w.ids.bob } } as typeof w);
  const before = snapshot(solo);
  t.deps.boundary.addCommitHook(() => {
    throw new Error('injected');
  });
  const res = await w.bob.post('/me/delete', { password: PASSWORD });
  assert.equal(res.status, 500);
  assert.deepEqual(snapshot(solo), before, 'one transaction: nothing was deleted');
  assert.equal(count('SELECT count(*) AS n FROM users WHERE id = ? AND removed = 0', w.ids.bob), 1);
  assert.equal(count('SELECT count(*) AS n FROM sessions WHERE user_id = ?', w.ids.bob) > 0, true);
});

const addressFor = (ws: number, kind: string, target: number, by: number) =>
  run(t.db, 'INSERT INTO email_in_addresses (workspace_id, kind, target_id, token, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0)',
    ws, kind, target, `${kind}${target}`.padEnd(32, '0'), by);

test('deleting a team removes its email-in addresses and no other team\'s', async () => {
  const w = await withPasswords();
  const b = await beta(w);
  const thread = await newThread(w.bob, w.pub, { title: 'Mail me' });
  addressFor(w.ws, 'thread', thread.id, w.ids.bob);
  addressFor(w.ws, 'channel', w.pub, w.ids.admin);
  addressFor(b.id, 'thread', b.thread.id, w.ids.cara);
  assert.equal(count('SELECT count(*) AS n FROM email_in_addresses WHERE workspace_id = ?', w.ws), 2, 'control: the team has addresses');
  assert.equal((await w.admin.post(`/workspaces/${w.ws}/delete`, { password: PASSWORD })).status, 200);
  assert.equal(count('SELECT count(*) AS n FROM email_in_addresses WHERE workspace_id = ?', w.ws), 0, 'the deleted team\'s addresses stop working');
  assert.equal(count('SELECT count(*) AS n FROM email_in_addresses WHERE workspace_id = ?', b.id), 1, 'the other team keeps its address');
});

test('deleting an account removes its Google and Apple logins and sign-ins in flight, and email-in addresses go only with a team that goes', async () => {
  const w = await withPasswords();
  for (const [uid, provider, sub] of [[w.ids.bob, 'google', 'bob-g'], [w.ids.bob, 'apple', 'bob-a'], [w.ids.cara, 'google', 'cara-g']] as const) {
    run(t.db, "INSERT INTO user_logins (user_id, provider, subject, email, created_at) VALUES (?, ?, ?, 'x@example.com', 0)", uid, provider, sub);
    run(t.db, "INSERT INTO sign_in_attempts (state_hash, provider, browser_hash, nonce, code_verifier, user_id, from_path, created_at) VALUES (?, ?, 'b', 'n', 'v', ?, '/settings', 0)", `state-${sub}`, provider, uid);
  }
  const solo = createWorkspace(t.db, 'Solo', w.ids.bob);
  const soloChannel = (t.db.prepare('SELECT default_channel_id AS c FROM workspaces WHERE id = ?').get(solo) as { c: number }).c;
  addressFor(solo, 'channel', soloChannel, w.ids.bob);
  const bobs = await newThread(w.bob, w.pub, { title: 'Bob mails' });
  const caras = await newThread(w.cara, w.pub, { title: 'Cara mails' });
  addressFor(w.ws, 'thread', bobs.id, w.ids.bob);
  addressFor(w.ws, 'thread', caras.id, w.ids.cara);
  const before = { logins: count('SELECT count(*) AS n FROM user_logins WHERE user_id = ?', w.ids.bob), attempts: count('SELECT count(*) AS n FROM sign_in_attempts WHERE user_id = ?', w.ids.bob), addresses: count('SELECT count(*) AS n FROM email_in_addresses WHERE created_by = ?', w.ids.bob) };
  assert.deepEqual(before, { logins: 2, attempts: 2, addresses: 2 }, 'control: Bob has two logins, two attempts and two addresses');

  assert.equal((await w.bob.post('/me/delete', { password: PASSWORD })).status, 200);
  assert.equal(count("SELECT count(*) AS n FROM user_logins WHERE subject IN ('bob-g', 'bob-a')"), 0, 'neither Google nor Apple can reach the account');
  assert.equal(count("SELECT count(*) AS n FROM sign_in_attempts WHERE state_hash IN ('state-bob-g', 'state-bob-a')"), 0, 'an attempt in flight is gone, not just unlinked');
  assert.equal(count("SELECT count(*) AS n FROM user_logins WHERE subject = 'cara-g' AND user_id = ?", w.ids.cara), 1, 'Cara keeps their login');
  assert.equal(count("SELECT count(*) AS n FROM sign_in_attempts WHERE state_hash = 'state-cara-g'"), 1);
  assert.equal(count('SELECT count(*) AS n FROM email_in_addresses WHERE workspace_id = ?', solo), 0, 'the address of the team that went with the account goes too');
  assert.equal(count('SELECT count(*) AS n FROM email_in_addresses WHERE target_id IN (?, ?)', bobs.id, caras.id), 2, 'a team that stays keeps its addresses, including the one Bob opened');
});

test('a team that has a deleted team\'s id starts with what any new team starts with', async () => {
  const w = await withPasswords();
  const solo = createWorkspace(t.db, 'Solo', w.ids.admin);
  const channel = (t.db.prepare('SELECT default_channel_id AS c FROM workspaces WHERE id = ?').get(solo) as { c: number }).c;
  const thread = await newThread(w.admin, channel, { title: 'Secret plan' });
  const c = await comment(w.admin, thread.id, { content: 'secret comment' });
  run(t.db, "INSERT INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES ('comment', ?, ?, 'x', 0)", c.id, w.ids.admin);
  assert.ok(snapshot(solo).threads > 0 && snapshot(solo).reactions > 0, 'control: the team has content');
  assert.ok(count("SELECT count(*) AS n FROM search WHERE workspace_id = ? AND (title LIKE '%secret%' OR body LIKE '%secret%')", solo) > 0, 'control: and it is searchable');
  assert.equal((await w.admin.post(`/workspaces/${solo}/delete`, { password: PASSWORD })).status, 200);
  run(t.db, 'UPDATE id_marks SET highest_deleted = 0');
  const again = createWorkspace(t.db, 'Fresh', w.ids.admin);
  assert.equal(again, solo, 'control: with its mark gone, the id is handed out again');
  const control = createWorkspace(t.db, 'Control', w.ids.admin);
  assert.deepEqual(snapshot(again), snapshot(control));
  assert.equal(count("SELECT count(*) AS n FROM threads WHERE title = 'Secret plan'"), 0);
  assert.equal(count("SELECT count(*) AS n FROM search WHERE workspace_id = ? AND (title LIKE '%secret%' OR body LIKE '%secret%')", again), 0);
});

test("deleting a team or the account that solely runs one leaves none of its words in the spelling list", async () => {
  const w = await withPasswords();
  const terms = (workspaceId: number) => count('SELECT count(*) AS n FROM search_terms WHERE workspace_id = ?', workspaceId);
  const team = createWorkspace(t.db, 'Solo', w.ids.admin);
  const teamChannel = (t.db.prepare('SELECT default_channel_id AS c FROM workspaces WHERE id = ?').get(team) as { c: number }).c;
  await newThread(w.admin, teamChannel, { title: 'Pangolin plan', content: 'pangolin budget' });
  assert.ok(terms(team) > 0, 'control: the team has words listed');
  assert.equal((await w.admin.post(`/workspaces/${team}/delete`, { password: PASSWORD })).status, 200);
  assert.equal(terms(team), 0);

  const dans = createWorkspace(t.db, 'Dan alone', w.ids.dan);
  const dansChannel = (t.db.prepare('SELECT default_channel_id AS c FROM workspaces WHERE id = ?').get(dans) as { c: number }).c;
  await newThread(w.dan, dansChannel, { title: 'Axolotl notes', content: 'axolotl tank' });
  assert.ok(terms(dans) > 0, "control: Dan's team has words listed");
  assert.equal((await w.dan.post('/me/delete', { password: PASSWORD })).status, 200);
  assert.equal(terms(dans), 0);
});

