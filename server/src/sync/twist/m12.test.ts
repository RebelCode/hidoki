import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

const n = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const localOf = (p: any, kind: string, source: number) => one<any>(p.a.db, 'SELECT local_id FROM import_id_map WHERE kind = ? AND source_id = ?', kind, source)?.local_id;
const suspended = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT suspended FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.suspended ?? null;
const isGet = (init?: RequestInit) => (init?.method ?? 'GET') === 'GET';
const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');
const hidden = async (p: any, name = 'hidden') =>
  (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/channels`, { name, public: false, userIds: [] })).json.channel;
const zedOf = (p: any) => one<any>(p.b.db, "SELECT id FROM users WHERE email = 'zed@example.com'").id as number;
const held = async (p: any) => (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/quarantine`)).json.items[0];
const review = (p: any, id: number, action: string, twistId?: number) =>
  p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${id}`, { action, ...(twistId ? { twistId } : {}), ...(action === 'resend' ? { confirmNone: true } : {}) });
const outbox = (p: any, kind: string, local: number, op: string) =>
  one<any>(p.a.db, 'SELECT status, error FROM twist_outbox WHERE kind = ? AND local_id = ? AND op = ? ORDER BY id DESC', kind, local, op);

async function upload(p: any, name: string) {
  const form = new FormData();
  form.append('workspaceId', String(p.ws));
  form.append('file', new Blob(['hello ' + name], { type: 'text/plain' }), name);
  return (await p.A.admin.req('POST', '/files', form)).json.fileId as string;
}

async function heldComment() {
  let dropped = 0;
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (p?.failReads && isGet(init) && (path.endsWith('/comments/get') || path.endsWith('/comments/getone'))) return new Response('{}', { status: 403 });
      const res = await send();
      if (path.endsWith('/comments/add') && dropped === 0 && p.arm) {
        dropped++;
        throw timeout();
      }
      return res;
    },
  });
  p.t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread;
  await p.cycle();
  p.tw = remoteOf(p, 'thread', p.t.id);
  p.arm = true;
  await p.A.admin.post(`/threads/${p.t.id}/comments`, { content: 'held text' });
  await p.cycle();
  p.arm = false;
  p.original = one<any>(p.b.db, "SELECT id FROM comments WHERE content = 'held text'").id;
  p.local = one<any>(p.a.db, "SELECT id, obj_index FROM comments WHERE content = 'held text'");
  p.age = (seconds: number) => {
    run(p.a.db, 'UPDATE twist_sends SET created_at = created_at - ?', seconds);
    run(p.b.db, 'UPDATE comments SET posted_at = posted_at - ?', seconds);
  };
  let bump = 0;
  p.rescan = async () => {
    bump += 5;
    run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + bump, p.tw);
    await p.cycle();
  };
  return p;
}

test('m12-p1. a thread moved in Twist while its channel is being checked does not get the reply', async () => {
  let p: any;
  p = await syncPair({
    hook: async (path, _init, send) => {
      if (p?.arm === 1 && path.endsWith('/threads/getone')) p.arm = 2;
      else if (p?.arm === 2 && path.endsWith('/channels/getone')) {
        p.arm = 0;
        await p.twist('threads/move_to_channel', { id: p.tw, to_channel: p.away.id });
      }
      return send();
    },
  });
  p.away = await hidden(p);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Racing', content: 'x' })).json.thread;
  await p.cycle();
  p.tw = remoteOf(p, 'thread', t.id);
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'racing reply' });
  p.arm = 1;
  await p.cycle();
  await p.cycle();
  assert.equal(p.arm, 0, 'the move fired during the channel check');
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'racing reply'"), 0);
  assert.ok(suspended(p, 'thread', t.id));
  p.cleanup();
});

test('m12-3a. resend waits until the send window has passed', async () => {
  const p = await heldComment();
  const item = await held(p);
  const res = await review(p, item.id, 'resend');
  assert.equal(res.status, 409);
  assert.equal(res.json.error.code, 'send_in_window');
  p.cleanup();
});

test('m12-3b. resend before any pull recorded the post: a fresh read of the thread finds it, so it is not sent twice', async () => {
  const p = await heldComment();
  p.age(300);
  const item = await held(p);
  assert.equal(item.candidates.length, 0, 'nothing recorded yet');
  const res = await review(p, item.id, 'resend');
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.error.code, 'candidate_exists');
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'held text'"), 1);
  assert.deepEqual((await held(p)).candidates.map((c: any) => c.id), [p.original]);
  p.cleanup();
});

test('m12-3c. a failed Twist lookup keeps the send held; it never counts as no match', async () => {
  const p = await heldComment();
  await p.rescan();
  p.age(300);
  const item = await held(p);
  assert.deepEqual(item.candidates.map((c: any) => c.id), [p.original]);
  p.failReads = true;
  const res = await review(p, item.id, 'resend');
  p.failReads = false;
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.error.code, 'unresolved');
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'held text'"), 1);
  p.cleanup();
});

test('m12-3d. with a second identical post in Twist, the post the admin picks is the one linked', async () => {
  const p = await heldComment();
  const dup = (await p.twist('comments/add', { thread_id: p.tw, content: 'held text' })).json.id;
  p.age(300);
  run(p.a.db, 'UPDATE twist_sends SET candidates = ?, candidate_info = ?', JSON.stringify([dup]), JSON.stringify({ [dup]: { id: dup } }));
  const item = await held(p);
  const res = await review(p, item.id, 'bind', p.original);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(remoteOf(p, 'comment', p.local.id), p.original);
  p.cleanup();
});

test('m12-3e. control: with one match, binding links it', async () => {
  const p = await heldComment();
  p.age(300);
  const item = await held(p);
  const res = await review(p, item.id, 'bind', p.original);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(remoteOf(p, 'comment', p.local.id), p.original);
  p.cleanup();
});

test('m12-4a. a file removed from a synced comment is held as unsent, while the text edit goes out', async () => {
  const p: any = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Files', content: 'x' })).json.thread;
  const fileId = await upload(p, 'note.txt');
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'with file', attachments: [{ fileId }] })).json.comment;
  await p.cycle();
  const tw = remoteOf(p, 'comment', c.id);
  assert.ok(tw);
  assert.equal(JSON.parse(one<any>(p.b.db, 'SELECT attachments FROM comments WHERE id = ?', tw).attachments).length, 1);
  assert.equal((await p.A.admin.patch(`/comments/${c.id}`, { content: 'edited, file gone', attachments: [] })).status, 200);
  await p.cycle();
  const row = outbox(p, 'comment', c.id, 'update');
  assert.equal(row.status, 'failed', JSON.stringify(row));
  assert.match(row.error, /file/);
  assert.equal(one<any>(p.b.db, 'SELECT content FROM comments WHERE id = ?', tw).content, 'edited, file gone');
  assert.ok(n(p.a.db, "SELECT count(*) AS n FROM twist_sync_log WHERE level = 'error' AND kind = 'comment' AND local_id = ? AND message LIKE '%file%'", c.id) >= 1);
  p.cleanup();
});

test('m12-4b. a file change on a synced message goes out with the Twist update', async () => {
  const updates: any[] = [];
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (path.endsWith('/conversation_messages/update')) updates.push(JSON.parse(String(init?.body)));
      return send();
    },
  });
  const conv = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id] })).json.conversation;
  const first = await upload(p, 'one.txt');
  const m = (await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'with file', attachments: [{ fileId: first }] })).json.message;
  await p.cycle();
  assert.ok(remoteOf(p, 'message', m.id));
  const second = await upload(p, 'two.txt');
  assert.equal((await p.A.admin.patch(`/messages/${m.id}`, { attachments: [{ fileId: second }] })).status, 200);
  await p.cycle();
  assert.equal(outbox(p, 'message', m.id, 'update').status, 'done');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].attachments?.length, 1, JSON.stringify(updates[0]));
  assert.equal(updates[0].attachments[0].file_name, 'two.txt');
  p.cleanup();
});

test('m12-5. a read up to a reply whose send is held waits for that reply, then reaches Twist', async () => {
  const p = await heldComment();
  await p.A.admin.post(`/threads/${p.t.id}/read`, { objIndex: p.local.obj_index });
  await p.cycle();
  assert.notEqual(outbox(p, 'thread_state', p.t.id, 'set').status, 'done');
  p.age(300);
  const item = await held(p);
  assert.equal((await review(p, item.id, 'bind', p.original)).status, 200);
  for (let i = 0; i < 3; i++) {
    run(p.a.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
    await p.rescan();
  }
  assert.equal(outbox(p, 'thread_state', p.t.id, 'set').status, 'done');
  const state = one<any>(p.b.db, 'SELECT last_read_obj_index FROM thread_user_state WHERE thread_id = ? AND user_id = ?', p.tw, p.B.user.id);
  const index = one<any>(p.b.db, 'SELECT obj_index FROM comments WHERE id = ?', p.original).obj_index;
  assert.ok(state && state.last_read_obj_index >= index, JSON.stringify({ state, index }));
  p.cleanup();
});

test('m12-r1. a move checks who can see the source channel too, and holds when it differs', async () => {
  const moves: any[] = [];
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (path.endsWith('/threads/move_to_channel')) moves.push(JSON.parse(String(init?.body)));
      return send();
    },
  });
  const aa = await p.pairChannels('aa', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id] });
  const bb = await p.pairChannels('bb', { public: true, userIds: [] }, { public: true, userIds: [] });
  const t = (await p.A.admin.post(`/channels/${aa.la.id}/threads`, { title: 'Moving', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  assert.ok(tw);
  await p.B.admin.put(`/channels/${aa.rb.id}/members`, { userIds: [p.B.user.id, p.benB.user.id, zedOf(p)] });
  assert.equal((await p.A.admin.post(`/threads/${t.id}/move`, { channelId: bb.la.id })).status, 200);
  await p.cycle();
  await p.cycle();
  assert.deepEqual(moves, []);
  assert.equal(one<any>(p.b.db, 'SELECT channel_id FROM threads WHERE id = ?', tw).channel_id, aa.rb.id);
  assert.notEqual(outbox(p, 'thread', t.id, 'move').status, 'done');
  p.cleanup();
});

test('m12-r2. an edit in Twist to an older conversation message comes over when the conversation shows new activity', async () => {
  const p: any = await syncPair();
  const dm = (await p.twist('conversations/get_or_create', { workspace_id: p.B.workspace.id, user_ids: [p.benB.user.id] })).json.id;
  const msg = (await p.twist('conversation_messages/add', { conversation_id: dm, content: 'original' })).json.id;
  await p.cycle();
  const local = localOf(p, 'message', msg);
  assert.ok(local);
  run(p.b.db, 'UPDATE conversation_messages SET posted_at = posted_at - 300 WHERE id = ?', msg);
  await p.cycle();
  assert.equal((await p.twist('conversation_messages/update', { id: msg, content: 'edited in Twist' })).status, 200);
  run(p.b.db, 'UPDATE conversations SET last_active_at = ? WHERE id = ?', now() + 5, dm);
  await p.cycle();
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT content FROM conversation_messages WHERE id = ?', local).content, 'edited in Twist');
  p.cleanup();
});
