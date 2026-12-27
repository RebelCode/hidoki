import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run, tx, type DB } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

// Who can see a conversation or thread here can change while Twist is answering. Nothing read from Twist
// may be written where someone new would read it.

const n = (db: DB, sql: string, ...p: (string | number)[]) => one<{ n: number }>(db, sql, ...p)!.n;

async function setup() {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  // A private channel with the same people on both sides.
  const { la, rb } = await p.pairChannels('secret', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id] });
  const state = { during: null as (() => void) | null };
  const inner = p.engine.options.fetch!;
  p.engine.options.fetch = (async (input: any, init?: RequestInit) => {
    const res = await inner(input, init);
    // After Twist answered a read of old posts and before they're written here.
    if (new URL(String(input)).searchParams.has('from_obj_index') && state.during) {
      // Left in place if it throws, which the client would take for a failed request.
      state.during();
      state.during = null;
    }
    return res;
  }) as typeof fetch;
  await p.cycle();
  const { db } = p.a;

  const post = (table: 'comments' | 'conversation_messages', parent: number, from: number, to: number, text: (i: number) => string = (i) => 'p' + i) => tx(p.b.db, () => {
    let id = n(p.b.db, `SELECT coalesce(max(id), 0) AS n FROM ${table}`);
    const at = (i: number) => now() - 90 * 86400 + i;
    for (let i = from; i <= to; i++) {
      if (table === 'comments') {
        run(p.b.db, 'INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ++id, parent, rb.id, p.B.workspace.id, p.benB.user.id, text(i), at(i), i);
      } else {
        run(p.b.db, 'INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, ?)', ++id, parent, p.B.workspace.id, p.benB.user.id, text(i), at(i), i);
      }
    }
    if (table === 'comments') run(p.b.db, 'UPDATE threads SET last_obj_index = max(last_obj_index, ?), comment_count = (SELECT count(*) FROM comments WHERE thread_id = ?), last_updated_at = ? WHERE id = ?', to, parent, now(), parent);
    else run(p.b.db, 'UPDATE conversations SET last_obj_index = max(last_obj_index, ?), last_active_at = ? WHERE id = ?', to, now(), parent);
  });
  const local = (kind: string, id: number) => one<{ id: number }>(db, 'SELECT local_id AS id FROM import_id_map WHERE kind = ? AND source_id = ?', kind, id)!.id;
  const again = () => {
    run(db, 'UPDATE twist_history SET next_at = 0');
    run(db, 'UPDATE twist_sync SET history_checked_at = NULL');
  };

  // A chat and a thread that hold the last 20 of 320 posts here.
  const chat = (await p.benB.client.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: [p.catB.user.id] })).json.conversation.id as number;
  const thread = (await p.benB.client.post(`/channels/${rb.id}/threads`, { title: 'T', content: 'x' })).json.thread.id as number;
  const short = async (text?: (i: number) => string) => {
    post('conversation_messages', chat, 300, 319);
    post('comments', thread, 300, 319);
    await p.cycle();
    await p.cycle();
    assert.equal(messages(), 20);
    assert.equal(comments(), 20);
    post('conversation_messages', chat, 0, 299, text);
    post('comments', thread, 1, 299, text);
    again();
  };
  const messages = () => n(db, 'SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = ?', local('conversation', chat));
  const comments = () => n(db, 'SELECT count(*) AS n FROM comments WHERE thread_id = ?', local('thread', thread));
  return { p, db, la, rb, state, post, local, again, chat, thread, short, messages, comments };
}

test("old messages don't land in a conversation someone joined while Twist answered", async () => {
  const s = await setup();
  await s.short();
  run(s.db, "DELETE FROM twist_history WHERE kind = 'comment'");
  const conv = s.local('conversation', s.chat);
  run(s.db, 'DELETE FROM twist_sync_channels');
  s.state.during = () => void run(s.db, 'INSERT INTO conversation_users (conversation_id, user_id) VALUES (?, ?)', conv, s.p.A.user.id);
  await s.p.cycle();
  assert.equal(s.state.during, null, 'control: Twist was asked for them');
  assert.equal(s.messages(), 20);
  assert.notEqual(one<any>(s.db, "SELECT error FROM twist_history WHERE kind = 'message'")!.error, null);
  run(s.db, 'DELETE FROM conversation_users WHERE conversation_id = ? AND user_id = ?', conv, s.p.A.user.id);
  s.again();
  await s.p.cycle();
  assert.equal(s.messages(), 320, 'and they come over once the people match again');
  s.p.cleanup();
});

const changes: Record<string, (s: Awaited<ReturnType<typeof setup>>) => void> = {
  'someone joined its channel': (s) => run(s.db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', s.la.id, s.p.catA.user.id),
  'its channel became public': (s) => run(s.db, 'UPDATE channels SET public = 1 WHERE id = ?', s.la.id),
  'it moved to another channel': (s) => tx(s.db, () => {
    run(s.db, 'UPDATE threads SET channel_id = ? WHERE id = ?', s.p.chA.id, s.local('thread', s.thread));
    run(s.db, 'UPDATE comments SET channel_id = ? WHERE thread_id = ?', s.p.chA.id, s.local('thread', s.thread));
  }),
  'its channel stopped syncing': (s) => run(s.db, 'DELETE FROM twist_sync_channels WHERE channel_id = ?', s.la.id),
  'its channel was paused': (s) => run(s.db, "UPDATE import_id_map SET suspended = 'paused', suspended_at = ? WHERE kind = 'channel' AND local_id = ?", now(), s.la.id),
  'it was paused': (s) => run(s.db, "UPDATE import_id_map SET suspended = 'paused', suspended_at = ? WHERE kind = 'thread' AND source_id = ?", now(), s.thread),
  'it was deleted': (s) => run(s.db, 'UPDATE threads SET deleted = 1 WHERE id = ?', s.local('thread', s.thread)),
};

for (const [what, change] of Object.entries(changes)) {
  test(`old replies don't land in a thread when ${what} while Twist answered`, async () => {
    const s = await setup();
    await s.short();
    run(s.db, 'UPDATE twist_sync SET sync_dms = 0');
    s.state.during = () => change(s);
    const r = await s.p.cycle();
    assert.equal(r.ok, true, r.error ?? '');
    assert.equal(s.state.during, null, 'control: Twist was asked for them');
    assert.equal(s.comments(), 20);
    s.p.cleanup();
  });
}

test("old replies aren't read for a channel whose sync is paused", async () => {
  const s = await setup();
  await s.short();
  run(s.db, 'UPDATE twist_sync SET sync_dms = 0');
  changes['its channel was paused']!(s);
  s.state.during = () => {};
  await s.p.cycle();
  assert.notEqual(s.state.during, null, 'nothing was asked for');
  assert.equal(s.comments(), 20);
  s.p.cleanup();
});

test('an edit to an old reply is not written once someone new can read the thread', async () => {
  const s = await setup();
  s.post('comments', s.thread, 1, 2100);
  for (let i = 0; i < 5; i++) await s.p.cycle();
  assert.equal(s.comments(), 2100);
  const content = () => one<{ c: string }>(s.db, 'SELECT content AS c FROM comments WHERE thread_id = ? ORDER BY obj_index LIMIT 1 OFFSET 11', s.local('thread', s.thread))!.c;
  assert.equal(content(), 'p12');
  run(s.p.b.db, "UPDATE comments SET content = 'private edit', last_edited_at = ? WHERE thread_id = ? AND obj_index = 12", now(), s.thread);
  s.p.engine.options.sweepEvery = 1;
  s.state.during = () => changes['someone joined its channel']!(s);
  await s.p.cycle();
  assert.equal(s.state.during, null, 'control: the older replies were read again');
  assert.equal(content(), 'p12');
  s.p.cleanup();
});

test('an old post records mentions only for people who can see it, had read past it and have not blocked its author', async () => {
  const s = await setup();
  const { p, db } = s;
  const at = (u: { user: { id: number } } | number) => `[x](mention://user/${typeof u === 'number' ? u : u.user.id})`;
  // The channel holds the admin and Ben. Cat can't see it.
  const text = (i: number) => (i === 5 ? [at(p.B.user.id), at(p.benB), at(p.catB)].join(' ') : 'p' + i);
  await s.short(text);
  const thread = s.local('thread', s.thread);
  const conv = s.local('conversation', s.chat);
  const readAll = (user: number) => {
    run(db, 'INSERT INTO thread_user_state (thread_id, user_id, last_read_obj_index, updated_at) SELECT id, ?, last_obj_index, 0 FROM threads WHERE id = ? ON CONFLICT DO UPDATE SET last_read_obj_index = excluded.last_read_obj_index', user, thread);
    run(db, 'UPDATE conversation_users SET last_read_obj_index = (SELECT last_obj_index FROM conversations WHERE id = conversation_id) WHERE conversation_id = ? AND user_id = ?', conv, user);
  };
  const recorded = () => all<{ t: string; u: number }>(db, 'SELECT target_type AS t, user_id AS u FROM mentions ORDER BY 1, 2').map((m) => [m.t, m.u]);
  readAll(p.A.user.id);
  readAll(p.benA.user.id);
  readAll(p.catA.user.id);
  await p.cycle();
  assert.equal(s.comments(), 319);
  assert.equal(s.messages(), 320);
  assert.deepEqual(recorded(), [['comment', p.A.user.id], ['message', p.catA.user.id]], 'not the author, nor anyone who is not in there');
  p.cleanup();

  const b = await setup();
  await b.short((i) => (i === 5 ? [at(b.p.B.user.id), at(b.p.catB)].join(' ') : 'p' + i));
  run(b.db, 'INSERT INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, 0)', b.p.catA.user.id, b.p.benA.user.id);
  run(b.db, 'UPDATE conversation_users SET last_read_obj_index = 19 WHERE conversation_id = ?', b.local('conversation', b.chat));
  run(b.db, 'DELETE FROM thread_user_state');
  await b.p.cycle();
  assert.equal(b.comments(), 319);
  assert.equal(b.messages(), 320);
  assert.equal(n(b.db, 'SELECT count(*) AS n FROM mentions'), 0, 'Cat blocked the author, and the admin never read the thread');
  b.p.cleanup();
});
