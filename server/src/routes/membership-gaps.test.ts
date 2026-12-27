import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { createPasswordReset } from '../services/users.ts';
import { inviteUser, makeTestApp, setupAdmin, type Client } from '../testing.ts';

// Who may bring someone back or change a role, and what an import run again leaves alone.
// Bob (502) is in a private channel (701) and a private chat (3000) with Ada (501).

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ allowSignup: true })));
afterEach(() => t.cleanup());

const sample = () => {
  const d = sampleDump();
  const priv = d.channels.find((c) => c.id === 701)!;
  priv.archived = false;
  priv.user_ids = [501, 502];
  return d;
};
const bobIn = (d: ReturnType<typeof sample>) => d.users.find((u) => u.id === 502)!;
async function load(ws: number, d = sample(), opts: { memberId?: number } = {}) {
  const dumpDir = mkdtempSync(path.join(t.config.dataDir, 'dump-'));
  writeDump(dumpDir, d);
  await loadTwistDump(t.db, { dumpDir, dataDir: t.config.dataDir, publicUrl: t.config.publicUrl, workspaceId: ws, ...opts });
}
const local = (src: number, kind = 'user') => one<{ id: number }>(t.db, 'SELECT local_id AS id FROM import_id_map WHERE kind = ? AND source_id = ?', kind, src)!.id;
const member = (id: number) => ({ ...one<{ role: string; removed: number }>(t.db, 'SELECT role, removed FROM workspace_users WHERE user_id = ?', id)! });
const idOf = (email: string) => one<{ id: number }>(t.db, 'SELECT id FROM users WHERE email = ?', email)!.id;
async function invite(c: Client, ws: number, email: string, role = 'USER') {
  const r = await c.post(`/workspaces/${ws}/invites`, { email, role });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.link.split('/invite/')[1] as string;
}
const accept = async (token: string, c = t.client()) => {
  const res = await c.post(`/invites/${token}/accept`, { name: 'N', password: 'a long password' });
  return { c, status: res.status, code: res.json.error?.code, user: res.json.user };
};
const dm = async (c: Client) => (await c.get('/conversations/' + local(3000, 'conversation'))).status;
const priv = async (c: Client) => (await c.get('/channels/' + local(701, 'channel'))).status;
const start = async (d = sample()) => {
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  await load(ws, d);
  run(t.db, 'UPDATE workspaces SET prevent_invites = 0 WHERE id = ?', ws);
  return { admin, ws };
};
const extraEmail = (id: number, email: string) => run(t.db, 'INSERT INTO user_emails (user_id, email, added_at) VALUES (?, ?, 0)', id, email);

test("a member's invite doesn't return a removed person to their private chats; an admin's does", async () => {
  const { admin, ws } = await start();
  const bob = local(502);
  await accept(await invite(admin, ws, 'bob@example.com'));
  const mem = await inviteUser(t, admin, ws, 'mem@example.com');
  assert.equal((await admin.del(`/workspaces/${ws}/users/${bob}`)).status, 200);
  // Whoever holds the old mailbox can reset the password.
  const reset = createPasswordReset(t.db, t.config.publicUrl, bob).split('/reset/')[1];
  assert.equal((await t.client().post('/auth/password-reset/confirm', { token: reset, password: 'other password' })).status, 200);
  const c = t.client();
  assert.equal((await c.post('/auth/login', { email: 'bob@example.com', password: 'other password' })).status, 200);
  const refused = await accept(await invite(mem.client, ws, 'bob@example.com'), c);
  assert.deepEqual([refused.status, refused.code], [403, 'rejoin_needs_invite']);
  assert.equal(await dm(c), 404);
  assert.equal(member(bob).removed, 1);

  assert.equal((await accept(await invite(admin, ws, 'bob@example.com'), c)).status, 200);
  assert.equal(await dm(c), 200);
});

test('an invite from an admin who was demoted or removed since brings nobody back', async () => {
  const { admin, ws } = await start();
  const bob = local(502);
  const { c } = await accept(await invite(admin, ws, 'bob@example.com'));
  const other = await inviteUser(t, admin, ws, 'other@example.com', 'ADMIN');
  assert.equal((await admin.del(`/workspaces/${ws}/users/${bob}`)).status, 200);
  const token = await invite(other.client, ws, 'bob@example.com');
  assert.equal((await admin.patch(`/workspaces/${ws}/users/${other.user.id}`, { role: 'USER' })).status, 200);
  assert.equal((await accept(token, c)).code, 'rejoin_needs_invite', 'demoted');
  assert.equal((await admin.del(`/workspaces/${ws}/users/${other.user.id}`)).status, 200);
  assert.equal((await accept(token, c)).status, 404, 'removed');
  assert.equal(member(bob).removed, 1);
});

test("a member's invite is no way in for someone Twist lists as removed, and still works for anyone new", async () => {
  const { admin, ws } = await start();
  const mem = await inviteUser(t, admin, ws, 'mem@example.com');
  assert.equal((await accept(await invite(mem.client, ws, 'gina@example.com'))).code, 'rejoin_needs_invite');
  assert.equal(one(t.db, "SELECT 1 FROM users WHERE email = 'gina@example.com'"), undefined);

  const kept = await invite(mem.client, ws, 'late@example.com', 'GUEST');
  const fresh = await accept(await invite(mem.client, ws, 'new@example.com'));
  assert.equal(fresh.status, 200);
  assert.deepEqual(member(fresh.user.id), { role: 'USER', removed: 0 });
  await admin.del(`/workspaces/${ws}/users/${mem.user.id}`);
  const late = await accept(kept);
  assert.equal(late.status, 404, "a removed member's open invites go with them");
  assert.equal((await accept(await invite(admin, ws, 'late@example.com', 'GUEST'))).status, 200, 'an admin can ask them again');
});

test("a member's invite changes nobody's role; an admin's does", async () => {
  const { admin, ws } = await start();
  const mem = await inviteUser(t, admin, ws, 'mem@example.com');
  const boss = await inviteUser(t, admin, ws, 'boss@example.com', 'ADMIN');
  const ada = idOf('admin@example.com');
  const byMember = await invite(mem.client, ws, 'ada2@example.com', 'GUEST');
  const byAdmin = await invite(boss.client, ws, 'ada2@example.com', 'USER');
  extraEmail(ada, 'ada2@example.com');
  assert.equal((await accept(byMember, admin)).status, 200);
  assert.equal(member(ada).role, 'ADMIN');
  assert.equal((await accept(byAdmin, admin)).status, 200);
  assert.equal(member(ada).role, 'USER');
});

test("a member's invite claims an imported account with its own role, never as an admin", async () => {
  const d = sample();
  d.users.push({ ...bobIn(d), id: 505, email: 'cal@example.com', name: 'Cal', user_type: 'ADMIN' });
  d.users.push({ ...bobIn(d), id: 506, email: 'gus@example.com', name: 'Gus', user_type: 'GUEST' });
  const { admin, ws } = await start(d);
  const mem = await inviteUser(t, admin, ws, 'mem@example.com');
  const claim = async (email: string, role: string) => {
    const r = await accept(await invite(mem.client, ws, email, role));
    assert.equal(r.status, 200);
    return [r.user.id, member(r.user.id).role];
  };
  assert.deepEqual(await claim('bob@example.com', 'GUEST'), [local(502), 'USER']);
  assert.deepEqual(await claim('cal@example.com', 'USER'), [local(505), 'USER']);
  assert.deepEqual(await claim('gus@example.com', 'USER'), [local(506), 'GUEST']);
});

test('the only admin keeps the role whichever way it would go, and an admin who never joined is no replacement', async () => {
  const d = sample();
  bobIn(d).user_type = 'ADMIN';
  const { admin, ws } = await start(d);
  const ada = idOf('admin@example.com');
  assert.deepEqual(member(local(502)), { role: 'ADMIN', removed: 0 }, 'control: an imported admin is waiting');
  const own = await invite(admin, ws, 'ada2@example.com', 'USER');
  extraEmail(ada, 'ada2@example.com');
  assert.equal((await accept(own, admin)).status, 200);
  assert.deepEqual(member(ada), { role: 'ADMIN', removed: 0 });
  assert.equal((await admin.patch(`/workspaces/${ws}/users/${ada}`, { role: 'USER' })).json.error?.code, 'last_admin');
  assert.equal((await admin.del(`/workspaces/${ws}/users/${ada}`)).json.error?.code, 'last_admin');
  assert.deepEqual(member(ada), { role: 'ADMIN', removed: 0 });
  await accept(await invite(admin, ws, 'bob@example.com', 'ADMIN'));
  assert.equal((await admin.del(`/workspaces/${ws}/users/${ada}`)).status, 200, 'control: with another admin in, she can go');
});

test("an import doesn't take out the last admin when Twist lists them as removed", async () => {
  const { admin, ws } = await start();
  await accept(await invite(admin, ws, 'bob@example.com', 'ADMIN'));
  const bob = local(502);
  const gone = sample();
  bobIn(gone).removed = true;
  assert.equal((await admin.del(`/workspaces/${ws}/users/${idOf('admin@example.com')}`)).status, 200);
  await load(ws, gone);
  assert.deepEqual(member(bob), { role: 'ADMIN', removed: 0 });
});

for (const where of ['Twist', 'Hidoki']) {
  test(`someone removed in ${where} and invited back starts without their old channels and groups`, async () => {
    const { admin, ws } = await start();
    const { c } = await accept(await invite(admin, ws, 'bob@example.com'));
    const bob = local(502);
    assert.equal(await priv(c), 200, 'control: in the channel to begin with');
    const d = sample();
    if (where === 'Twist') bobIn(d).removed = true;
    else assert.equal((await admin.del(`/workspaces/${ws}/users/${bob}`)).status, 200);
    await load(ws, d);
    assert.equal(member(bob).removed, 1);
    const people = () => all(t.db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ? ORDER BY 1', local(3000, 'conversation'));
    const before = people();
    assert.equal(before.length, 2);
    assert.equal((await accept(await invite(admin, ws, 'bob@example.com'), c)).status, 200);
    assert.equal(await priv(c), 404);
    assert.equal(one(t.db, 'SELECT 1 FROM group_members WHERE user_id = ?', bob), undefined);
    assert.deepEqual(people(), before, 'the conversation keeps everyone in it');
    assert.equal(await dm(c), 200);
  });
}

test('a role set here on someone who has not joined outlasts an import; otherwise it follows Twist', async () => {
  const d = sample();
  bobIn(d).user_type = 'ADMIN';
  d.users.push({ ...bobIn(d), id: 505, email: 'cal@example.com', name: 'Cal', user_type: 'USER' });
  const { admin, ws } = await start(d);
  assert.equal((await admin.patch(`/workspaces/${ws}/users/${local(502)}`, { role: 'USER' })).status, 200);
  d.users.find((u) => u.id === 505)!.user_type = 'GUEST';
  await load(ws, d);
  assert.deepEqual([member(local(502)).role, member(local(505)).role], ['USER', 'GUEST']);
});

test("an import doesn't put someone an admin brought back into their old channels and groups, or take them out of new ones", async () => {
  const { admin, ws } = await start();
  const bob = local(502);
  const { c } = await accept(await invite(admin, ws, 'bob@example.com'));
  assert.equal(await priv(c), 200, 'control: there before the removal');
  const groups = () => all<{ g: number }>(t.db, 'SELECT group_id AS g FROM group_members WHERE user_id = ?', bob).map((r) => r.g);
  assert.ok(groups().length, 'control: in a group too');
  assert.equal((await admin.del(`/workspaces/${ws}/users/${bob}`)).status, 200);
  assert.equal((await accept(await invite(admin, ws, 'bob@example.com', 'GUEST'), c)).status, 200);
  assert.equal(await priv(c), 404);
  await load(ws);
  assert.equal(await priv(c), 404);
  assert.deepEqual(groups(), []);

  run(t.db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', local(701, 'channel'), bob);
  const without = sample();
  without.channels.find((x) => x.id === 701)!.user_ids = [501];
  await load(ws, without);
  assert.equal(await priv(c), 200, 'added here since, so they stay');
});

test('someone an admin brought back leaves a public channel that turned private in Twist without them', async () => {
  for (const listed of [false, true]) {
    if (listed) { t.cleanup(); t = makeTestApp({ allowSignup: true }); }
    const open = sample();
    open.channels.find((x) => x.id === 701)!.public = true;
    const { admin, ws } = await start(open);
    const bob = local(502);
    const { c } = await accept(await invite(admin, ws, 'bob@example.com'));
    assert.equal((await admin.del(`/workspaces/${ws}/users/${bob}`)).status, 200);
    assert.equal((await accept(await invite(admin, ws, 'bob@example.com'), c)).status, 200);
    run(t.db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', local(701, 'channel'), bob);
    assert.equal(await priv(c), 200, 'control: in it while public');
    const closed = sample();
    closed.channels.find((x) => x.id === 701)!.user_ids = listed ? [501, 502] : [501];
    await load(ws, closed);
    assert.equal(await priv(c), listed ? 200 : 404);
  }
});

test('importing again keeps the roles people have here', async () => {
  const d = sample();
  bobIn(d).user_type = 'ADMIN';
  const { admin, ws } = await start(d);
  await accept(await invite(admin, ws, 'bob@example.com', 'ADMIN'));
  const bob = local(502);
  assert.equal((await admin.patch(`/workspaces/${ws}/users/${bob}`, { role: 'USER' })).status, 200);
  await load(ws, d);
  assert.equal(member(bob).role, 'USER');
});

test('someone missing from a partial member list is unknown only when all current members were read', async () => {
  const { admin, ws } = await start();
  const claims = async () => (await t.client().get('/invites/' + await invite(admin, ws, 'bob@example.com'))).json.claimsImportedAccount;
  for (const [users, claimable] of [
    [{ status: 'partial' }, true],
    [{ status: 'partial', currentComplete: false }, true],
    [{ status: 'partial', currentComplete: true }, false],
    [{ status: 'done' }, false],
  ] as const) {
    await load(ws);
    assert.equal(await claims(), true, 'control: listed again');
    // Made here, because an export older than the last import doesn't change who's a member.
    const d = sample();
    d.users = d.users.filter((u) => u.id !== 502);
    d.manifest.steps.users = users;
    await load(ws, d);
    assert.equal(await claims(), claimable, JSON.stringify(users));
  }
});

test('someone brought back who stayed in a channel Twist made private leaves once Twist takes them out', async () => {
  const at701 = (isPublic: boolean, users: number[]) => {
    const d = sample();
    Object.assign(d.channels.find((x) => x.id === 701)!, { public: isPublic, user_ids: users });
    return d;
  };
  const { admin, ws } = await start(at701(true, [501, 502]));
  const bob = local(502);
  const channel = local(701, 'channel');
  const { c } = await accept(await invite(admin, ws, 'bob@example.com'));
  assert.equal((await admin.del(`/workspaces/${ws}/users/${bob}`)).status, 200);
  assert.equal((await accept(await invite(admin, ws, 'bob@example.com'), c)).status, 200);
  assert.equal((await c.post(`/channels/${channel}/join`)).status, 200);
  await load(ws, at701(false, [501, 502]));
  await load(ws, at701(false, [501, 502]));
  assert.equal(await priv(c), 200, 'control: Twist lists them');
  await load(ws, at701(false, [501]));
  assert.equal(await priv(c), 404);

  // Added here since, by someone in it: that isn't Twist's to undo.
  const ada = idOf('admin@example.com');
  assert.equal((await admin.put(`/channels/${channel}/members`, { userIds: [ada, bob] })).status, 200);
  await load(ws, at701(false, [501]));
  assert.equal(await priv(c), 200);
});

test("another member's own import doesn't put someone an admin brought back in a private channel; their own does", async () => {
  const { admin, ws } = await start();
  const bob = local(502);
  const { c } = await accept(await invite(admin, ws, 'bob@example.com'));
  assert.equal((await admin.del(`/workspaces/${ws}/users/${bob}`)).status, 200);
  assert.equal((await accept(await invite(admin, ws, 'bob@example.com'), c)).status, 200);
  const own = (me: number, channel: number) => {
    const d = sample();
    const thread = { ...d.threads[700]![0]!, id: channel * 10, channel_id: channel, title: 'Pay', comment_count: 0, last_obj_index: -1, direct_mentions: [501, 502], attachments: [], reactions: {} };
    d.channels = [{ ...d.channels.find((x) => x.id === 701)!, id: channel, name: 'Secret', user_ids: [501, 502] }];
    d.threads = { [channel]: [thread] };
    d.comments = { [thread.id]: [] };
    d.conversations = [];
    d.messages = {};
    d.inbox.userId = me;
    Object.assign(d.manifest, { scope: 'conversations', exportedByUserId: me });
    return d;
  };
  const inside = (channel: number) => all<{ u: number }>(t.db, 'SELECT user_id AS u FROM channel_members WHERE channel_id = ? ORDER BY 1', local(channel, 'channel')).map((r) => r.u);
  const told = (channel: number) => all<{ u: number }>(t.db, "SELECT user_id AS u FROM mentions WHERE target_type = 'thread' AND target_id = ? ORDER BY 1", local(channel * 10, 'thread')).map((r) => r.u);
  const ada = idOf('admin@example.com');
  await load(ws, own(501, 710), { memberId: ada });
  assert.deepEqual([inside(710), told(710)], [[ada], [ada]]);
  assert.equal((await c.get('/channels/' + local(710, 'channel'))).status, 404);
  await load(ws, own(502, 711), { memberId: bob });
  assert.deepEqual(inside(711), [ada, bob].sort((a, b) => a - b));

  const full = (users: number[]) => {
    const d = sample();
    d.channels.push({ ...d.channels.find((x) => x.id === 701)!, id: 711, name: 'Secret', user_ids: users });
    return d;
  };
  await load(ws, full([501, 502]));
  assert.ok(inside(711).includes(bob), 'control: Twist lists them');
  await load(ws, full([501]));
  assert.deepEqual(inside(711), [ada]);

  // Added here, they belong in it whatever Twist says.
  assert.equal((await admin.put(`/channels/${local(711, 'channel')}/members`, { userIds: [ada, bob] })).status, 200);
  await load(ws, full([501]));
  assert.ok(inside(711).includes(bob));
});

test('agents of someone an import removes stop as they do when an admin removes the person', async () => {
  const { admin, ws } = await start();
  const run1 = async (email: string, source: number, takeOut: (id: number) => Promise<unknown>) => {
    await accept(await invite(admin, ws, email));
    const id = local(source);
    const made = await admin.post(`/workspaces/${ws}/agents`, { name: 'Bot of ' + source, ownerId: id });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const agent = () => ({ ...one<{ owner_id: number | null; status: string }>(t.db, 'SELECT owner_id, status FROM agents WHERE user_id = ?', made.json.agent.id)! });
    assert.deepEqual(agent(), { owner_id: id, status: 'active' }, 'control');
    await takeOut(id);
    assert.equal(member(id).removed, 1);
    return agent();
  };
  const d = sample();
  d.users.push({ ...bobIn(d), id: 505, email: 'cal@example.com', name: 'Cal' });
  await load(ws, d);
  const byAdmin = await run1('cal@example.com', 505, (id) => admin.del(`/workspaces/${ws}/users/${id}`));
  bobIn(d).removed = true;
  const byImport = await run1('bob@example.com', 502, () => load(ws, d));
  assert.deepEqual(byImport, { owner_id: null, status: 'paused' });
  assert.deepEqual(byImport, byAdmin);
});

test('the team link stays when an imported person joins as a guest, and changes when a member is made one', async () => {
  const { admin, ws } = await start();
  const link = () => one<{ l: string }>(t.db, 'SELECT invite_link_token AS l FROM workspaces WHERE id = ?', ws)!.l;
  const before = link();
  assert.ok(before);
  const old = await invite(admin, ws, 'bob@example.com');
  const { c, status } = await accept(await invite(admin, ws, 'bob@example.com', 'GUEST'));
  assert.equal(status, 200);
  assert.deepEqual(member(local(502)), { role: 'GUEST', removed: 0 });
  assert.equal(link(), before);
  assert.equal((await accept(old, c)).status, 404, 'the other invites to them still go');
  const mem = await inviteUser(t, admin, ws, 'mem@example.com');
  run(t.db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0) ON CONFLICT DO NOTHING', local(700, 'channel'), mem.user.id);
  assert.equal((await admin.patch(`/workspaces/${ws}/users/${mem.user.id}`, { role: 'GUEST' })).status, 200);
  assert.notEqual(link(), before, 'control');
});

test("removing an imported placeholder with an admin's extra address leaves the admin invites that admin sent", async () => {
  const { admin, ws } = await start();
  const boss = await inviteUser(t, admin, ws, 'boss@example.com', 'ADMIN');
  extraEmail(boss.user.id, 'bob@example.com');
  const token = await invite(boss.client, ws, 'new@example.com', 'ADMIN');
  const second = await invite(boss.client, ws, 'second@example.com', 'ADMIN');
  assert.equal((await admin.del(`/workspaces/${ws}/users/${local(502)}`)).status, 200);
  const joined = await accept(token);
  assert.equal(joined.status, 200);
  assert.equal(member(joined.user.id).role, 'ADMIN');
  // Losing the role, even for a moment, still ends them.
  for (const role of ['USER', 'ADMIN']) assert.equal((await admin.patch(`/workspaces/${ws}/users/${boss.user.id}`, { role })).status, 200);
  assert.equal((await accept(second)).code, 'invite_revoked');
});
