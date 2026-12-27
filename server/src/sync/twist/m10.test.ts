import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run, tx } from '../../db/db.ts';
import { makeTestApp, setupAdmin } from '../../testing.ts';
import { closeSendWindow, syncPair } from './testkit.ts';
import { ensureSyncRow, updateSync } from './store.ts';

const n = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const localOf = (p: any, kind: string, source: number) => one<any>(p.a.db, 'SELECT local_id FROM import_id_map WHERE kind = ? AND source_id = ?', kind, source)?.local_id;
const outbox = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT * FROM twist_outbox WHERE kind = ? AND local_id = ? ORDER BY id DESC', kind, local);
const isGet = (init?: RequestInit) => (init?.method ?? 'GET') === 'GET';
const authOf = (init?: RequestInit) => new Headers(init?.headers).get('authorization') ?? '';
const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');
const scope = (p: any, channelIds: number[], dms: boolean) => p.A.admin.put(`/workspaces/${p.ws}/sync/twist/scope`, { channelIds, dms });

async function heldOne(p: any) {
  const items = (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/quarantine`)).json.items;
  return items[0];
}

test('m10-5a. only allowlisted channels sync; writes to a mapped channel outside the allowlist never leave, and DMs follow their switch', async () => {
  const posts: string[] = [];
  const p = await syncPair({ hook: async (path, init, send) => { if (!isGet(init)) posts.push(path + ' ' + String(init?.body ?? '')); return send(); } });
  const other = await p.pairChannels('other', { public: true, userIds: [] }, { public: true, userIds: [] }, { scope: false });
  const conv = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id] })).json.conversation;
  await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'dm before' });
  assert.equal((await scope(p, [p.chA.id], false)).status, 200);
  const remoteThread = (await p.twist('threads/add', { channel_id: other.rb.id, title: 'Imported outside', content: 'x' })).json;
  const outsideLocal = (await p.A.admin.post(`/channels/${other.la.id}/threads`, { title: 'Local outside', content: 'stays here' })).json.thread;
  tx(p.a.db, () => run(p.a.db, "INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, created, origin) VALUES ('twist', ?, 'thread', ?, ?, 0, 'twist')", p.ws, remoteThread.id, outsideLocal.id));
  await p.A.admin.post(`/threads/${outsideLocal.id}/comments`, { content: 'outside comment' });
  await p.A.admin.patch(`/threads/${outsideLocal.id}`, { content: 'outside edit' });
  await p.A.admin.post('/reactions', { targetType: 'thread', targetId: outsideLocal.id, emoji: '👍' });
  await p.A.admin.post(`/threads/${outsideLocal.id}/done`);
  await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'dm while off' });
  await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Inside', content: 'goes' });
  await p.twist('threads/add', { channel_id: other.rb.id, title: 'Twist outside', content: 'not pulled' });
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Inside'"), 1);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Local outside'"), 0);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'outside comment'"), 0);
  assert.equal(one<any>(p.b.db, 'SELECT content FROM threads WHERE id = ?', remoteThread.id).content, 'x');
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM reactions WHERE target_type = 'thread' AND target_id = ?", remoteThread.id), 0);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM conversation_messages WHERE content LIKE 'dm %'"), 0);
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM threads WHERE title = 'Twist outside'"), 0);
  assert.equal(posts.filter((x) => x.includes('"channel_id":' + other.rb.id) || x.includes('"id":' + remoteThread.id) || x.includes('"thread_id":' + remoteThread.id)).length, 0, posts.join('\n'));
  assert.equal((await scope(p, [p.chA.id], true)).status, 200);
  await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'dm after on' });
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'dm after on'"), 1);
  p.cleanup();
});

test('m10-5b. a new link starts with an empty allowlist and DMs off, and only mapped channels can be allowlisted', async () => {
  const a = makeTestApp({ secretKey: 'test-secret' });
  const A = await setupAdmin(a);
  const ch = (await A.admin.post(`/workspaces/${A.workspace.id}/channels`, { name: 'plain' })).json.channel;
  await A.admin.put(`/workspaces/${A.workspace.id}/sync/twist`, { fallbackPrefix: 'via:' });
  const view = (await A.admin.get(`/workspaces/${A.workspace.id}/sync/twist`)).json;
  assert.deepEqual(view.settings.scope?.channelIds, []);
  assert.equal(view.settings.scope?.dms, false);
  assert.equal((await A.admin.put(`/workspaces/${A.workspace.id}/sync/twist/scope`, { channelIds: [ch.id], dms: false })).status, 400);
  a.cleanup();
});

test('m10-5c. taking a channel out of the allowlist while its post is being prepared stops the post', async () => {
  let p: any;
  let armed = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (armed && path.endsWith('/channels/getone')) {
        armed = false;
        await scope(p, [], true);
      }
      return send();
    },
  });
  await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Scope race', content: 'x' });
  armed = true;
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Scope race'"), 0);
  p.cleanup();
});

test('m10-1a. Twist membership never changes who can see a channel here; the mapping is held for an admin', async () => {
  const p = await syncPair();
  const priv = await p.pairChannels('priv', { public: false, userIds: [p.catA.user.id] }, { public: false, userIds: [p.catB.user.id] });
  await p.A.admin.post(`/channels/${priv.la.id}/threads`, { title: 'Local only history', content: 'confidential' });
  await p.cycle();
  await p.B.admin.put(`/channels/${priv.rb.id}/members`, { userIds: [p.B.user.id, p.catB.user.id, p.benB.user.id] });
  await p.twist('threads/add', { channel_id: priv.rb.id, title: 'After ben joined', content: 'new' });
  await p.B.admin.patch(`/channels/${p.chB.id}`, { public: false });
  await p.twist('threads/add', { channel_id: p.chB.id, title: 'General went private', content: 'y' });
  await p.cycle();
  const members = all<any>(p.a.db, 'SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id', priv.la.id).map((r) => r.user_id);
  assert.ok(!members.includes(p.benA.user.id), 'ben was granted access to the private channel');
  assert.equal(one<any>(p.a.db, 'SELECT public FROM channels WHERE id = ?', p.chA.id).public, 1);
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM threads WHERE title IN ('After ben joined', 'General went private')"), 0);
  const paused = (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`)).json.status.pausedMappings;
  assert.deepEqual(paused.filter((m: any) => m.kind === 'channel').map((m: any) => m.localId).sort(), [p.chA.id, priv.la.id].sort());
  const resume = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/mappings/resume`, { kind: 'channel', localId: priv.la.id });
  assert.equal(resume.status, 409);
  p.cleanup();
});

test('m10-1b. a channel made private here while its audience check waits on Twist does not get the post', async () => {
  let p: any;
  let armed = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (armed && path.endsWith('/channels/getone')) {
        armed = false;
        await p.A.admin.patch(`/channels/${p.pub.la.id}`, { public: false });
      }
      return send();
    },
  });
  p.pub = await p.pairChannels('pub', { public: true, userIds: [] }, { public: true, userIds: [] });
  await p.A.admin.post(`/channels/${p.pub.la.id}/threads`, { title: 'Was public', content: 'now private here' });
  armed = true;
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Was public'"), 0);
  p.cleanup();
});

test('m10-1c. each send checks the Twist audience afresh, including after uploads', async () => {
  let p: any;
  let afterFirst = false;
  let onUpload = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (onUpload && path.endsWith('/attachments/upload')) {
        onUpload = false;
        await p.B.admin.put(`/channels/${p.pair.rb.id}/members`, { userIds: [p.B.user.id, p.benB.user.id, p.zed] });
      }
      const res = await send();
      if (afterFirst && path.endsWith('/threads/add')) {
        afterFirst = false;
        await p.B.admin.put(`/channels/${p.pair.rb.id}/members`, { userIds: [p.B.user.id, p.benB.user.id, p.zed] });
      }
      return res;
    },
  });
  p.zed = one<any>(p.b.db, "SELECT id FROM users WHERE email = 'zed@example.com'").id;
  p.pair = await p.pairChannels('pair', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id] });
  await p.A.admin.post(`/channels/${p.pair.la.id}/threads`, { title: 'First', content: 'ok' });
  await p.A.admin.post(`/channels/${p.pair.la.id}/threads`, { title: 'Second', content: 'after zed joined' });
  afterFirst = true;
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'First'"), 1);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Second'"), 0);

  const p2: any = await syncPair({
    hook: async (path, init, send) => {
      if (p2.arm && path.endsWith('/attachments/upload')) {
        p2.arm = false;
        await p2.B.admin.put(`/channels/${p2.pair.rb.id}/members`, { userIds: [p2.B.user.id, p2.benB.user.id, p2.zed] });
      }
      return send();
    },
  });
  p2.zed = one<any>(p2.b.db, "SELECT id FROM users WHERE email = 'zed@example.com'").id;
  p2.pair = await p2.pairChannels('pair', { public: false, userIds: [p2.benA.user.id] }, { public: false, userIds: [p2.benB.user.id] });
  const form = new FormData();
  form.append('workspaceId', String(p2.ws));
  form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
  const file = (await p2.A.admin.req('POST', '/files', form)).json;
  await p2.A.admin.post(`/channels/${p2.pair.la.id}/threads`, { title: 'With file', content: 'x', attachments: [{ fileId: file.fileId }] });
  p2.arm = true;
  await p2.cycle();
  assert.equal(n(p2.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'With file'"), 0);
  p.cleanup();
  p2.cleanup();
  void onUpload;
});

test('m10-2. a second move made while the first is being sent wins on both sides', async () => {
  let p: any;
  let armed = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (armed && path.endsWith('/channels/getone')) {
        armed = false;
        await p.A.admin.post(`/threads/${p.t.id}/move`, { channelId: p.cee.la.id });
      }
      return send();
    },
  });
  p.bee = await p.pairChannels('bee', { public: true, userIds: [] }, { public: true, userIds: [] });
  p.cee = await p.pairChannels('cee', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id] });
  p.t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Mover', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', p.t.id);
  assert.equal((await p.A.admin.post(`/threads/${p.t.id}/move`, { channelId: p.bee.la.id })).status, 200);
  armed = true;
  await p.cycle();
  run(p.a.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
  await p.cycle();
  run(p.a.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
  await p.cycle();
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT channel_id FROM threads WHERE id = ?', p.t.id).channel_id, p.cee.la.id);
  assert.equal(one<any>(p.b.db, 'SELECT channel_id FROM threads WHERE id = ?', tw).channel_id, p.cee.rb.id);
  p.cleanup();
});

async function heldComment(hookPath = '/comments/add') {
  let dropped = 0;
  const p: any = await syncPair({
    hook: async (path, _init, send) => {
      const res = await send();
      if (path.endsWith(hookPath) && dropped === 0 && p.arm) {
        dropped++;
        throw timeout();
      }
      return res;
    },
  });
  return p;
}

test('m10-3a. a manual post long after a timed-out send is not offered as its match', async () => {
  const p = await heldComment();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  p.arm = true;
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'same words' });
  await p.cycle();
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
  await p.cycle();
  assert.equal((await heldOne(p)).candidates.length, 1);
  run(p.a.db, 'UPDATE twist_sends SET created_at = created_at - 1000');
  const manual = (await p.twist('comments/add', { thread_id: tw, content: 'same words' })).json;
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 10, tw);
  await p.cycle();
  const held = await heldOne(p);
  assert.ok(!held.candidates.some((c: any) => c.id === manual.id), JSON.stringify(held.candidates));
  p.cleanup();
});

test('m10-3b. a held send whose Twist id was confirmed cannot be sent again', async () => {
  const p = await heldComment();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread;
  await p.cycle();
  p.arm = true;
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'confirmed' });
  await p.cycle();
  run(p.a.db, 'UPDATE twist_sends SET twist_id = 987654');
  const held = await heldOne(p);
  const res = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${held.id}`, { action: 'resend' });
  assert.equal(res.status, 409);
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM twist_outbox WHERE kind = 'comment' AND status = 'pending'"), 0);
  p.cleanup();
});

test('m10-3c. linking a held message checks the candidate again; a candidate deleted since is refused', async () => {
  let dropped = 0;
  const p: any = await syncPair({
    hook: async (path, _init, send) => {
      const res = await send();
      if (path.endsWith('/conversation_messages/add') && p.arm && dropped === 0) {
        dropped++;
        throw timeout();
      }
      return res;
    },
  });
  const conv = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id] })).json.conversation;
  await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'first' });
  await p.cycle();
  p.arm = true;
  await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'held dm' });
  await p.cycle();
  run(p.b.db, 'UPDATE conversations SET last_active_at = ?', now() + 5);
  await p.cycle();
  const held = await heldOne(p);
  assert.equal(held.candidates.length, 1);
  await p.twist('conversation_messages/remove', { id: held.candidates[0].id });
  const res = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${held.id}`, { action: 'bind', twistId: held.candidates[0].id });
  assert.equal(res.status, 409);
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM import_id_map WHERE kind = 'message' AND source_id = ?", held.candidates[0].id), 0);
  p.cleanup();
});

test('m10-3d. a review interrupted by a restart comes back to the queue', async () => {
  const p = await heldComment();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread;
  await p.cycle();
  p.arm = true;
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'stranded' });
  await p.cycle();
  run(p.a.db, "UPDATE twist_sends SET status = 'reviewing'");
  const held = await heldOne(p);
  assert.ok(held, 'the stranded review is not listed');
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${held.id}`, { action: 'drop' })).status, 200);
  p.cleanup();
});

test('m10-4a. a relink racing an enable is refused', async () => {
  let p: any;
  let armed = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (armed && path.endsWith('/workspaces/get')) {
        armed = false;
        await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/enable`);
      }
      return send();
    },
  });
  const other = (await p.B.admin.post('/workspaces', { name: 'Second' })).json.workspace;
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/disable`)).status, 200);
  armed = true;
  const res = await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { syncToken: p.B.token, twistWorkspaceId: other.id });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(one<any>(p.a.db, 'SELECT twist_workspace_id FROM twist_sync').twist_workspace_id, p.B.workspace.id);
  p.cleanup();
});

test('m10-4b. replacing the sync token stops the running cycle from writing with the old one', async () => {
  let p: any;
  let swapped = false;
  const after: string[] = [];
  p = await syncPair({
    hook: async (path, init, send) => {
      if (swapped && !isGet(init)) after.push(authOf(init));
      const res = await send();
      if (!swapped && path.endsWith('/threads/add')) {
        swapped = true;
        const put = await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { syncToken: p.benToken });
        assert.equal(put.status, 200, JSON.stringify(put.json));
      }
      return res;
    },
  });
  await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'One', content: 'x' });
  await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Two', content: 'y' });
  await p.cycle();
  assert.ok(!after.includes('Bearer ' + p.B.token), 'wrote with the replaced token');
  p.cleanup();
});

test('m10-4c. turning sync off during a read stops the read from landing', async () => {
  let p: any;
  let armed = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (armed && path.endsWith('/channels/getone')) {
        armed = false;
        await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/disable`);
      }
      return send();
    },
  });
  const before = one<any>(p.a.db, 'SELECT threads_cursor FROM twist_sync').threads_cursor;
  await p.twist('threads/add', { channel_id: p.chB.id, title: 'During disable', content: 'x' });
  armed = true;
  await p.cycle();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM threads WHERE title = 'During disable'"), 0);
  assert.equal(one<any>(p.a.db, 'SELECT threads_cursor FROM twist_sync').threads_cursor, before);
  p.cleanup();
});

test('m10-6. a reply to a thread whose first send is held waits, and goes out once the thread is linked', async () => {
  let dropped = 0;
  const p: any = await syncPair({
    hook: async (path, _init, send) => {
      const res = await send();
      if (path.endsWith('/threads/add') && dropped === 0) {
        dropped++;
        throw timeout();
      }
      return res;
    },
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Held parent', content: 'x' })).json.thread;
  await p.cycle();
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'waiting reply' })).json.comment;
  await p.cycle();
  assert.notEqual(outbox(p, 'comment', c.id).status, 'skipped');
  const held = await heldOne(p);
  assert.equal(held.candidates.length, 1);
  closeSendWindow(p.a.db, p.b.db);
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${held.id}`, { action: 'bind', twistId: held.candidates[0].id })).status, 200);
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'waiting reply'"), 1);
  p.cleanup();
});

test('m10-7a. removing a reaction after an add that Twist took but did not confirm removes it in Twist', async () => {
  let dropped = 0;
  const p: any = await syncPair({
    hook: async (path, _init, send) => {
      const res = await send();
      if (path.endsWith('/reactions/add') && dropped === 0) {
        dropped++;
        throw timeout();
      }
      return res;
    },
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'R', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  await p.A.admin.post('/reactions', { targetType: 'thread', targetId: t.id, emoji: '👍' });
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM reactions WHERE target_type = 'thread' AND target_id = ?", tw), 1);
  await p.A.admin.del('/reactions', { targetType: 'thread', targetId: t.id, emoji: '👍' });
  await p.cycle();
  run(p.a.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM reactions WHERE target_type = 'thread' AND target_id = ?", tw), 0);
  p.cleanup();
});

test('m10-7b. a read that was retried is not lost when a later done change already went out', async () => {
  let p: any;
  let armed = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (armed && path.endsWith('/threads/mark_read')) {
        armed = false;
        await p.A.admin.post(`/threads/${p.t}/undone`);
        return new Response('{}', { status: 503 });
      }
      return send();
    },
  });
  const created = await p.twist('threads/add', { channel_id: p.chB.id, title: 'Read me', content: 'x' }, p.benToken);
  await p.twist('comments/add', { thread_id: created.json.id, content: 'one' }, p.benToken);
  await p.cycle();
  p.t = localOf(p, 'thread', created.json.id);
  const lastIndex = one<any>(p.a.db, 'SELECT last_obj_index FROM threads WHERE id = ?', p.t).last_obj_index;
  await p.A.admin.post(`/threads/${p.t}/read`, { objIndex: lastIndex });
  await p.A.admin.post(`/threads/${p.t}/done`);
  armed = true;
  await p.cycle();
  run(p.a.db, "UPDATE twist_outbox SET next_at = 999999999999 WHERE status = 'pending' AND id = (SELECT min(id) FROM twist_outbox WHERE kind = 'thread_state')");
  await p.cycle();
  run(p.a.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
  await p.cycle();
  const state = one<any>(p.b.db, 'SELECT last_read_obj_index, done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', created.json.id, p.B.user.id);
  assert.ok(state && state.last_read_obj_index >= 1, JSON.stringify(state));
  assert.equal(state.done, 0);
  p.cleanup();
});

test('m10-8. a thread Twist moved where the sync account cannot see it is held, not deleted', async () => {
  const p: any = await syncPair();
  const tw = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Hidden move', content: 'x' }, p.benToken)).json.id;
  await p.cycle();
  const t = { id: localOf(p, 'thread', tw) };
  const hidden = (await p.benB.client.post(`/workspaces/${p.B.workspace.id}/channels`, { name: 'hidden', public: false, userIds: [] })).json.channel;
  const moved = await p.twist('threads/move_to_channel', { id: tw, to_channel: hidden.id }, p.benToken);
  assert.ok(moved.status < 300, JSON.stringify(moved.json));
  assert.equal((await p.twist('threads/getone', { id: tw })).status, 404);
  p.engine.dirtySet(p.ws).threads.add(tw);
  await p.cycle();
  p.engine.options.sweepEvery = 1;
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM threads WHERE id = ?', t.id).deleted, 0);
  assert.ok(one<any>(p.a.db, "SELECT suspended FROM import_id_map WHERE kind = 'thread' AND local_id = ?", t.id).suspended);
  p.cleanup();
});

test('m10-9. a DM that would share a Twist conversation is held and an admin can keep it here only', async () => {
  const p = await syncPair();
  const c1 = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id], title: 'One' })).json.conversation;
  const c2 = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id], title: 'Two' })).json.conversation;
  await p.A.admin.post(`/conversations/${c1.id}/messages`, { content: 'to one' });
  const m2 = (await p.A.admin.post(`/conversations/${c2.id}/messages`, { content: 'to two' })).json.message;
  await p.cycle();
  const holds = (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`)).json.status.holds;
  assert.deepEqual(holds?.map((h: any) => [h.kind, h.localId]), [['conversation', c2.id]]);
  const res = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/holds/resolve`, { kind: 'conversation', localId: c2.id, action: 'local_only' });
  assert.equal(res.status, 200);
  assert.equal(outbox(p, 'message', m2.id).status, 'skipped');
  const m3 = (await p.A.admin.post(`/conversations/${c2.id}/messages`, { content: 'still here only' })).json.message;
  await p.cycle();
  assert.ok(!outbox(p, 'message', m3.id) || outbox(p, 'message', m3.id).status === 'skipped');
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM conversation_messages WHERE content IN ('to two', 'still here only')"), 0);
  assert.equal((await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`)).json.status.holds.length, 0);
  p.cleanup();
});

test('m10-10a. a DM outside the sweep window that was never imported is pulled', async () => {
  const p = await syncPair();
  const dm = await p.twist('conversations/get_or_create', { workspace_id: p.B.workspace.id, user_ids: [p.catB.user.id] });
  await p.twist('conversation_messages/add', { conversation_id: dm.json.id, content: 'old dm' });
  const old = now() - 10 * 86400;
  run(p.b.db, 'UPDATE conversations SET last_active_at = ? WHERE id = ?', old, dm.json.id);
  run(p.b.db, 'UPDATE conversation_messages SET posted_at = ? WHERE conversation_id = ?', old, dm.json.id);
  await p.cycle();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'old dm'"), 1);
  p.cleanup();
});

test('m10-10b. a DM history page that could not be completed does not move its position past the gap', async () => {
  const p = await syncPair();
  const dm = await p.twist('conversations/get_or_create', { workspace_id: p.B.workspace.id, user_ids: [p.benB.user.id] });
  await p.twist('conversation_messages/add', { conversation_id: dm.json.id, content: 'seed' });
  await p.cycle();
  const local = localOf(p, 'conversation', dm.json.id);
  const base = one<any>(p.b.db, 'SELECT * FROM conversation_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1', dm.json.id);
  const ts = now() + 30;
  tx(p.b.db, () => {
    for (let i = 1; i <= 620; i++) {
      run(p.b.db, 'INSERT INTO conversation_messages (conversation_id, workspace_id, obj_index, creator, content, attachments, posted_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        dm.json.id, base.workspace_id, base.obj_index + i, base.creator, 'bulk ' + i, '[]', ts);
    }
    run(p.b.db, 'UPDATE conversations SET last_active_at = ?, last_obj_index = ? WHERE id = ?', ts, base.obj_index + 620, dm.json.id);
  });
  await p.cycle();
  const got = n(p.a.db, "SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = ? AND content LIKE 'bulk %'", local);
  const pos = one<any>(p.a.db, "SELECT remote_updated_at FROM import_id_map WHERE kind = 'conversation' AND local_id = ?", local).remote_updated_at;
  assert.ok(got === 620 || pos < ts, 'got ' + got + ' of 620 and the position moved to ' + pos);
  p.cleanup();
});

test('m10-11a. bulk mark-all-read and mark-all-done queue the change for Twist', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  await p.twist('threads/add', { channel_id: p.chB.id, title: 'Bulk one', content: 'x', recipients: [p.benB.user.id] });
  await p.twist('threads/add', { channel_id: p.chB.id, title: 'Bulk two', content: 'x', recipients: [p.benB.user.id] });
  await p.cycle();
  const ids = all<any>(p.a.db, "SELECT id FROM threads WHERE title LIKE 'Bulk %'").map((r) => r.id);
  assert.equal(ids.length, 2);
  assert.equal((await p.benA.client.post(`/workspaces/${p.ws}/inbox/mark-all-read`)).status, 200);
  assert.equal((await p.benA.client.post(`/workspaces/${p.ws}/inbox/mark-all-done`)).status, 200);
  const rows = all<any>(p.a.db, "SELECT local_id, payload FROM twist_outbox WHERE kind = 'thread_state' AND user_id = ?", p.benA.user.id);
  for (const id of ids) {
    const merged = Object.assign({}, ...rows.filter((r) => r.local_id === id).map((r) => JSON.parse(r.payload)));
    assert.equal(merged.read, true, JSON.stringify(rows));
    assert.equal(merged.done, true, JSON.stringify(rows));
  }
  p.cleanup();
});

test('m10-11c. in an alerts channel Twist never raises a thread into the Inbox unless the person was mentioned there', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const quiet = await p.twist('threads/add', { channel_id: p.chB.id, title: 'Deploy feed', content: 'x', recipients: [p.benB.user.id] });
  const loud = await p.twist('threads/add', { channel_id: p.chB.id, title: 'Outage', content: 'x', recipients: [p.benB.user.id] });
  await p.cycle();
  const [a, b] = [localOf(p, 'thread', quiet.json.id), localOf(p, 'thread', loud.json.id)];
  const channelId = one<any>(p.a.db, 'SELECT channel_id FROM threads WHERE id = ?', a).channel_id;
  // The channel becomes an alerts channel, both threads leave Ben's Inbox here, and he was mentioned in the second.
  run(p.a.db, 'UPDATE channels SET alerts = 1 WHERE id = ?', channelId);
  run(p.a.db, "INSERT INTO mentions (id, workspace_id, user_id, target_type, target_id, created_at) VALUES (999999, ?, ?, 'thread', ?, 0)", p.ws, p.benA.user.id, b);
  run(p.a.db, 'DELETE FROM thread_user_state WHERE thread_id IN (?, ?) AND user_id = ?', a, b, p.benA.user.id);
  run(p.a.db, "DELETE FROM twist_user_state WHERE kind = 'thread' AND local_id IN (?, ?)", a, b);
  await p.twist('comments/add', { thread_id: quiet.json.id, content: 'again' });
  await p.twist('comments/add', { thread_id: loud.json.id, content: 'again' });
  await p.cycle();
  const inbox = (id: number) => one<any>(p.a.db, 'SELECT in_inbox FROM thread_user_state WHERE thread_id = ? AND user_id = ?', id, p.benA.user.id)?.in_inbox ?? 0;
  assert.equal(inbox(a), 0, 'the automated thread stays out');
  assert.equal(inbox(b), 1, 'a mention lets Twist keep it in');
  p.cleanup();
});

test('m10-11b. a full unread list does not count a missing thread as read', async () => {
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (path.endsWith('/threads/get_unread')) {
        const fake = Array.from({ length: 200 }, (_, i) => ({ thread_id: 9_000_000 + i, obj_index: 1 }));
        return new Response(JSON.stringify(fake), { headers: { 'content-type': 'application/json' } });
      }
      return send();
    },
  });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const created = await p.twist('threads/add', { channel_id: p.chB.id, title: 'Unread', content: 'x', recipients: [p.benB.user.id] });
  await p.twist('comments/add', { thread_id: created.json.id, content: 'c' });
  await p.cycle();
  await p.cycle();
  const local = localOf(p, 'thread', created.json.id);
  const s = one<any>(p.a.db, 'SELECT last_read_obj_index FROM thread_user_state WHERE thread_id = ? AND user_id = ?', local, p.benA.user.id);
  const last = one<any>(p.a.db, 'SELECT last_obj_index FROM threads WHERE id = ?', local).last_obj_index;
  assert.ok(!s || s.last_read_obj_index < last, JSON.stringify(s));
  p.cleanup();
});

test('m10-11c. a pending read here does not hold back a done made in Twist', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const created = await p.twist('threads/add', { channel_id: p.chB.id, title: 'Both', content: 'x', recipients: [p.benB.user.id] });
  await p.cycle();
  const local = localOf(p, 'thread', created.json.id);
  tx(p.a.db, () => run(p.a.db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, user_id, payload, status, next_at, created_at) VALUES (?, 'thread_state', ?, 'set', ?, ?, 'pending', 9999999999, 0)", p.ws, local, p.benA.user.id, JSON.stringify({ read: true, objIndex: 0 })));
  await p.twist('inbox/archive', { id: created.json.id }, p.benToken);
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', local, p.benA.user.id)?.done, 1);
  p.cleanup();
});

test('m10-12. rotating the Twist app secret during a sign-in drops that sign-in', async () => {
  const p = await syncPair();
  await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { clientId: 'cid', clientSecret: 'csecret' });
  p.engine.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host !== 'twist.test') throw new Error('network blocked');
    if (url.pathname === '/oauth/access_token') {
      await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { clientSecret: 'rotated' });
      return new Response(JSON.stringify({ access_token: p.benToken }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/oauth/revoke') return new Response('{}');
    return p.b.app.request(url.pathname + url.search, init);
  }) as typeof fetch;
  const start = await p.benA.client.post(`/workspaces/${p.ws}/sync/twist/connect`);
  const state = new URL(start.json.url).searchParams.get('state')!;
  const res = await p.benA.client.get('/sync/twist/oauth/callback?code=x&state=' + state);
  assert.match(res.res.headers.get('location') ?? '', /error=/);
  assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM twist_user_tokens'), 0);
  p.cleanup();
});

test('m10-13. a failed unsubscribe on turn-off is kept and retried with the token that subscribed', async () => {
  let failNext = false;
  const unsub: string[] = [];
  const p: any = await syncPair({
    publicUrl: 'https://hidoki.example.com',
    hook: async (path, init, send) => {
      if (path.endsWith('/hooks/unsubscribe')) {
        unsub.push(authOf(init));
        if (failNext) {
          failNext = false;
          return new Response('{}', { status: 500 });
        }
      }
      return send();
    },
  });
  await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/disable`);
  await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/enable`);
  assert.equal(one<any>(p.a.db, 'SELECT hooks_subscribed FROM twist_sync').hooks_subscribed, 1);
  failNext = true;
  await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/disable`);
  assert.ok(one<any>(p.a.db, 'SELECT hooks_cleanup FROM twist_sync').hooks_cleanup, 'the failed cleanup was forgotten');
  assert.equal((await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { syncToken: p.benToken })).status, 200);
  unsub.length = 0;
  await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/enable`);
  assert.ok(unsub.includes('Bearer ' + p.B.token), JSON.stringify(unsub));
  assert.equal(one<any>(p.a.db, 'SELECT hooks_cleanup FROM twist_sync').hooks_cleanup, null);
  p.cleanup();
});

test('m10-14. a Twist rate limit on one account holds writes for that account in every workspace', async () => {
  const p: any = await syncPair();
  const ws2 = (await p.A.admin.post('/workspaces', { name: 'Second' })).json.workspace.id;
  const row = one<any>(p.a.db, 'SELECT * FROM twist_sync WHERE workspace_id = ?', p.ws);
  tx(p.a.db, () => {
    ensureSyncRow(p.a.db, ws2);
    updateSync(p.a.db, ws2, { api_base: row.api_base, sync_token_enc: row.sync_token_enc, sync_twist_user_id: row.sync_twist_user_id, twist_workspace_id: row.twist_workspace_id });
  });
  const until = now() + 60;
  p.engine['cooldown'](p.ws, null).set(until);
  assert.ok((p.engine['cooldown'](ws2, null).get() ?? 0) >= until);
  p.cleanup();
});
