import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, openDb, run, tx, type DB, type Param } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { canSeeChannel } from '../../permissions.ts';
import { insertUser } from '../../services/users.ts';
import { exportConversations } from './export-conversations.ts';
import { exportWorkspace } from './export.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, type Dump } from './testdump.ts';
import { fakeTwist, noDownloads } from './testtwist.ts';

const WS = 900;
const [ADA, BOB, GINA, BOT] = [501, 502, 503, 504];
const SECRET = 710;

let db: DB;
let root: string;
beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-private-'));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const get = (sql: string, ...params: Param[]) => one<any>(db, sql, ...params);
const n = (sql: string, ...params: Param[]) => get(sql, ...params).n as number;
const rows = (sql: string, ...params: Param[]) => all<any>(db, sql, ...params).map((r) => ({ ...r }));
const members = (channel: number) => rows('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id', channel).map((r) => r.user_id);
const roles = () => rows('SELECT user_id, role, removed FROM workspace_users WHERE workspace_id = ? ORDER BY user_id', WS);
const COUNTED = ['workspace_users', 'users', 'channels', 'channel_members', 'threads', 'comments', 'reactions', 'mentions', 'thread_participants', 'thread_user_state', 'conversations', 'conversation_users', 'conversation_messages', 'import_id_map'];
const totals = () => Object.fromEntries(COUNTED.map((t) => [t, n('SELECT count(*) AS n FROM ' + t)]));

// Bob, Gina (a guest) and nobody else are in "Secret" (710), which Ada, the importing admin, can't see.
function dumpWithSecret(): Dump {
  const d = sampleDump();
  d.users[2]!.removed = false;
  d.channels.push({ ...d.channels[1]!, id: SECRET, name: 'Secret', creator: BOB, public: false, archived: false, user_ids: [BOB, GINA] });
  const thread = { ...d.threads[700]![1]!, channel_id: SECRET, creator: BOB, system_message: null, recipients: [], direct_mentions: [] };
  const comment = { ...d.comments[1000]![0]!, thread_id: 1200, channel_id: SECRET, reactions: {} };
  d.threads[SECRET] = [
    { ...thread, id: 1200, title: 'Payroll', content: 'For [Gina Guest](twist-mention://503)', reactions: { '👍': [GINA] }, direct_mentions: [GINA, ADA], comment_count: 3, last_obj_index: 2, last_updated_ts: 1_700_000_900 },
    { ...thread, id: 1201, title: 'Old plan', is_archived: true, comment_count: 0, last_obj_index: -1 },
  ];
  d.comments[1200] = [0, 1, 2].map((i) => ({ ...comment, id: 2200 + i, creator: i === 1 ? GINA : BOB, obj_index: i, posted_ts: 1_700_000_700 + i * 100, content: 'reply ' + i, reactions: i === 0 ? { '🎉': [GINA] } : {} }));
  d.comments[1201] = [];
  return d;
}

const common = () => ({ dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com' });

async function adminImport(d: Dump) {
  const outDir = mkdtempSync(path.join(root, 'all-'));
  await exportWorkspace({ token: 't', outDir, fetch: fakeTwist(d, { me: ADA }).fetch, baseDelayMs: 1, downloadOptions: noDownloads });
  return loadTwistDump(db, { ...common(), dumpDir: outDir });
}

async function memberImport(d: Dump, me = BOB, opts: { since?: number; memberId?: number } = {}) {
  const outDir = mkdtempSync(path.join(root, 'own-'));
  await exportConversations({ token: 't', outDir, privateChannels: true, fetch: fakeTwist(d, { me, since: opts.since }).fetch });
  return loadTwistDump(db, { ...common(), dumpDir: outDir, workspaceId: WS, memberId: opts.memberId ?? me });
}

test("a member brings over a private channel the admin isn't in, for its Twist members only", async () => {
  await adminImport(dumpWithSecret());
  assert.equal(get('SELECT 1 FROM channels WHERE id = ?', SECRET), undefined, 'control: the admin import never sees it');
  const before = { roles: roles(), users: n('SELECT count(*) AS n FROM users'), general: { ...get('SELECT * FROM channels WHERE id = 700') } };

  const r = await memberImport(dumpWithSecret());
  assert.deepEqual([r.complete, r.incomplete], [true, []]);
  assert.deepEqual([r.counts.channels.applied, r.counts.threads.applied, r.counts.comments.applied], [1, 2, 3]);
  assert.deepEqual({ ...get('SELECT name, public, creator, archived FROM channels WHERE id = ?', SECRET) }, { name: 'Secret', public: 0, creator: BOB, archived: 0 });
  assert.deepEqual(members(SECRET), [BOB, GINA]);
  assert.deepEqual([ADA, BOB, GINA, BOT].map((u) => canSeeChannel(db, u, SECRET)), [false, true, true, false]);
  assert.deepEqual(rows('SELECT id, title, comment_count, last_obj_index, last_updated_at FROM threads WHERE channel_id = ? ORDER BY id', SECRET), [
    { id: 1200, title: 'Payroll', comment_count: 3, last_obj_index: 3, last_updated_at: 1_700_000_900 },
    { id: 1201, title: 'Old plan', comment_count: 0, last_obj_index: 0, last_updated_at: 1_700_000_050 },
  ]);
  assert.equal(get('SELECT content FROM threads WHERE id = 1200').content, 'For [Gina Guest](mention://user/503)');
  assert.deepEqual(rows('SELECT content, creator, obj_index FROM comments WHERE thread_id = 1200 ORDER BY obj_index'), [
    { content: 'reply 0', creator: BOB, obj_index: 1 }, { content: 'reply 1', creator: GINA, obj_index: 2 }, { content: 'reply 2', creator: BOB, obj_index: 3 },
  ]);
  assert.deepEqual(rows("SELECT target_type, target_id, user_id FROM reactions WHERE target_id IN (1200, 2200) ORDER BY target_id"), [
    { target_type: 'thread', target_id: 1200, user_id: GINA }, { target_type: 'comment', target_id: 2200, user_id: GINA },
  ]);
  assert.deepEqual(rows("SELECT user_id FROM mentions WHERE target_type = 'thread' AND target_id = 1200"), [{ user_id: GINA }], 'nobody outside the channel is told about it');
  assert.equal(n('SELECT count(*) AS n FROM thread_user_state WHERE thread_id = 1200 AND user_id = ?', ADA), 0);

  assert.deepEqual(roles(), before.roles, 'no role changes; the guest stays a guest');
  assert.equal(n('SELECT count(*) AS n FROM users'), before.users);
  assert.deepEqual({ ...get('SELECT * FROM channels WHERE id = 700') }, before.general);
});

test('running it again, or a second member running theirs, adds nothing twice and overwrites nothing', async () => {
  await adminImport(dumpWithSecret());
  await memberImport(dumpWithSecret());
  run(db, "UPDATE comments SET content = 'edited here' WHERE id = 2200");
  run(db, "UPDATE threads SET title = 'Renamed here' WHERE id = 1200");
  run(db, "UPDATE channels SET name = 'Our secret' WHERE id = ?", SECRET);
  run(db, 'UPDATE comments SET deleted = 1 WHERE id = 2201');
  run(db, 'UPDATE threads SET deleted = 1 WHERE id = 1201');
  run(db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', SECRET, GINA);
  const before = totals();
  const again = await memberImport(dumpWithSecret());
  assert.deepEqual([again.counts.channels.applied, again.counts.threads.applied, again.counts.comments.applied, again.complete], [0, 0, 0, true]);
  assert.deepEqual(totals(), before);
  run(db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', SECRET, GINA);
  await memberImport(dumpWithSecret(), GINA);
  assert.deepEqual(totals(), { ...before, channel_members: before.channel_members! + 1 });
  assert.equal(get('SELECT content FROM comments WHERE id = 2200').content, 'edited here');
  assert.equal(get('SELECT title FROM threads WHERE id = 1200').title, 'Renamed here');
  assert.equal(get('SELECT name FROM channels WHERE id = ?', SECRET).name, 'Our secret');
  assert.deepEqual([get('SELECT deleted FROM comments WHERE id = 2201').deleted, get('SELECT deleted FROM threads WHERE id = 1201').deleted], [1, 1]);
});

test('a partly imported channel gets the missing comments, in place, around replies posted here', async () => {
  await adminImport(dumpWithSecret());
  const cut = await memberImport(dumpWithSecret(), BOB, { since: 1_700_000_800 });
  assert.equal(cut.complete, false);
  assert.match(cut.incomplete.join('; '), /1 comment/);
  assert.deepEqual(rows('SELECT id, obj_index FROM comments WHERE thread_id = 1200 ORDER BY obj_index'), [{ id: 2201, obj_index: 2 }, { id: 2202, obj_index: 3 }]);
  tx(db, () => {
    run(db, "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (9000, 1200, ?, ?, ?, 'posted here', 1700005000, 4)", SECRET, WS, GINA);
    run(db, 'UPDATE threads SET comment_count = 3, last_obj_index = 4, last_updated_at = 1700005000 WHERE id = 1200');
  });
  const d = dumpWithSecret();
  d.comments[1200]!.push({ ...d.comments[1200]![2]!, id: 2203, obj_index: 3, content: 'reply 3', posted_ts: 1_700_001_000 });
  Object.assign(d.threads[SECRET]![0]!, { comment_count: 4, last_obj_index: 3 });
  const full = await memberImport(d);
  assert.deepEqual([full.complete, full.counts.comments.applied], [true, 2]);
  assert.deepEqual(rows('SELECT id, obj_index FROM comments WHERE thread_id = 1200 ORDER BY obj_index'), [
    { id: 2200, obj_index: 1 }, { id: 2201, obj_index: 2 }, { id: 2202, obj_index: 3 }, { id: 9000, obj_index: 4 }, { id: 2203, obj_index: 5 },
  ]);
  assert.deepEqual({ ...get('SELECT comment_count, last_obj_index, last_updated_at FROM threads WHERE id = 1200') }, { comment_count: 5, last_obj_index: 5, last_updated_at: 1_700_005_000 });
  assert.equal(get('SELECT content FROM comments WHERE id = 9000').content, 'posted here');
});

// Each of these would otherwise put Twist's private posts, or changes, where they don't belong.
const CONFLICTS: [string, () => void, RegExp][] = [
  ['open to the whole workspace here', () => run(db, 'UPDATE channels SET public = 1 WHERE id = ?', SECRET), /can be read here by people Twist doesn't list/],
  ["readable here by someone Twist doesn't list", () => run(db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', SECRET, ADA), /can be read here by people Twist doesn't list/],
  ['one the member has been removed from here', () => run(db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', SECRET, BOB), /you aren't a member here of 1 private channel/],
];
for (const [name, change, why] of CONFLICTS) {
  test('nothing is added to a channel that is ' + name, async () => {
    await adminImport(dumpWithSecret());
    await memberImport(dumpWithSecret(), BOB, { since: 1_700_000_800 });
    change();
    const before = { totals: totals(), members: members(SECRET), channel: { ...get('SELECT * FROM channels WHERE id = ?', SECRET) } };
    const r = await memberImport(dumpWithSecret());
    assert.deepEqual({ totals: totals(), members: members(SECRET), channel: { ...get('SELECT * FROM channels WHERE id = ?', SECRET) } }, before);
    assert.equal(r.complete, false);
    assert.match(r.incomplete.join('; '), why);
    assert.ok(!r.incomplete.join().includes('Secret'), 'an admin can read the job, so it never names the channel');
  });
}

test("a channel member who joined Twist after the admin's import is reported, not left out silently", async () => {
  await adminImport(dumpWithSecret());
  const d = dumpWithSecret();
  d.channels.at(-1)!.user_ids = [BOB, GINA, 599];
  const r = await memberImport(d);
  assert.deepEqual(members(SECRET), [BOB, GINA]);
  assert.equal(r.complete, false);
  assert.match(r.incomplete.join('; '), /^1 member Twist lists in private channels isn't in this workspace yet/);
});

test('a thread moved to another channel here gets no private replies', async () => {
  await adminImport(dumpWithSecret());
  await memberImport(dumpWithSecret(), BOB, { since: 1_700_000_800 });
  run(db, 'UPDATE threads SET channel_id = 700 WHERE id = 1200');
  run(db, 'UPDATE comments SET channel_id = 700 WHERE thread_id = 1200');
  const r = await memberImport(dumpWithSecret());
  assert.equal(n('SELECT count(*) AS n FROM comments WHERE thread_id = 1200'), 2);
  assert.match(r.incomplete.join('; '), /1 thread was moved to another channel here/);
});

test("public channels, and private ones that don't list the member, are ignored even if the export holds them", async () => {
  await adminImport(dumpWithSecret());
  const outDir = mkdtempSync(path.join(root, 'odd-'));
  const d = dumpWithSecret();
  d.channels.push({ ...d.channels[2]!, id: 711, name: 'Not mine', user_ids: [ADA, GINA] }, { ...d.channels[2]!, id: 712, name: 'Open', public: true });
  d.threads[711] = [{ ...d.threads[SECRET]![1]!, id: 1301, channel_id: 711 }];
  d.threads[712] = [{ ...d.threads[SECRET]![1]!, id: 1302, channel_id: 712 }];
  const { fetch } = fakeTwist(d, { me: BOB });
  await exportConversations({ token: 't', outDir, privateChannels: true, fetch });
  const { writeFileSync, readFileSync } = await import('node:fs');
  const file = path.join(outDir, 'channels.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map((c: any) => c.id), [SECRET]);
  writeFileSync(file, JSON.stringify(d.channels));
  for (const id of [711, 712]) writeFileSync(path.join(outDir, 'threads', id + '.json'), JSON.stringify(d.threads[id]));
  await loadTwistDump(db, { ...common(), dumpDir: outDir, workspaceId: WS, memberId: BOB });
  assert.deepEqual(rows('SELECT id FROM channels WHERE id >= 700 ORDER BY id').map((r) => r.id), [700, 701, SECRET]);
  assert.equal(n('SELECT count(*) AS n FROM threads WHERE id IN (1301, 1302)'), 0);
});

test("an export that isn't the member's own, or a member who has left, is refused before anything is written", async () => {
  await adminImport(dumpWithSecret());
  const before = totals();
  await assert.rejects(memberImport(dumpWithSecret(), GINA, { memberId: BOB }), /belongs to a different person/);
  run(db, 'UPDATE workspace_users SET removed = 1 WHERE workspace_id = ? AND user_id = ?', WS, BOB);
  await assert.rejects(memberImport(dumpWithSecret()), /belongs to a different person/);
  assert.deepEqual(totals(), before);
});

test("people stay this workspace's own: no other tenant's account is added, and placeholders keep their claims", async () => {
  await adminImport(dumpWithSecret());
  const other = tx(db, () => insertUser(db, { email: 'gina@example.com', name: 'Other Gina', passwordHash: 'x' }));
  const claims = rows('SELECT id, email, claim_email, pending FROM users ORDER BY id');
  await memberImport(dumpWithSecret());
  assert.deepEqual(rows('SELECT id, email, claim_email, pending FROM users ORDER BY id'), claims);
  assert.equal(n('SELECT count(*) AS n FROM channel_members WHERE user_id = ?', other), 0);
  assert.equal(n('SELECT count(*) AS n FROM workspace_users WHERE user_id = ?', other), 0);
});

test("a later admin import leaves the member's private channel alone", async () => {
  await adminImport(dumpWithSecret());
  await memberImport(dumpWithSecret());
  const before = totals();
  const r = await adminImport(dumpWithSecret());
  assert.equal(r.complete, true);
  assert.deepEqual(totals(), before);
  assert.deepEqual(members(SECRET), [BOB, GINA]);
  assert.equal(n('SELECT count(*) AS n FROM threads WHERE channel_id = ? AND deleted = 0', SECRET), 2);
});
