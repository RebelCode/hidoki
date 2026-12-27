import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run, tx } from '../../db/db.ts';
import { TwistApi } from './api.ts';
import { drainOutbox } from './push.ts';
import { syncRow } from './store.ts';
import { syncPair } from './testkit.ts';

const n = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const logs = (p: any) => all<any>(p.a.db, 'SELECT level, message FROM twist_sync_log ORDER BY id').map((r) => r.level + ': ' + r.message);
const isPost = (init?: RequestInit) => (init?.method ?? 'GET') === 'POST';
const authOf = (init?: RequestInit) => new Headers(init?.headers).get('authorization') ?? '';

function manualCtx(p: any) {
  const row = syncRow(p.a.db, p.ws)!;
  const api = new TwistApi({ token: p.B.token, baseUrl: row.api_base, fetch: p.engine.options.fetch });
  return {
    deps: p.a.deps, db: p.a.db, wsId: p.ws, twistWs: row.twist_workspace_id!, row, api,
    link: { db: p.a.db, workspaceId: p.ws, twistWorkspaceId: row.twist_workspace_id!, publicUrl: p.a.deps.config.publicUrl },
    connected: [], stats: { created: 0, updated: 0, deleted: 0, conflicts: 0, pushed: 0, failed: 0, lag: [] }, sweep: false, sweepWindow: 60,
    dirty: { threads: new Set<number>(), conversations: new Set<number>(), comments: new Set<number>(), messages: new Set<number>() },
    reauth: new Set<number>(), fence: () => {},
  } as any;
}

test('G-claim: two drains running at once send each row once', async () => {
  let gate: (() => void) | null = null;
  const p = await syncPair({
    hook: async (path, init, send) => {
      if (isPost(init) && path.endsWith('/threads/add') && !gate) await new Promise<void>((r) => { gate = r; setTimeout(r, 50); });
      return send();
    },
  });
  await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Once only', content: 'x' });
  await Promise.all([drainOutbox(manualCtx(p)), drainOutbox(manualCtx(p))]);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Once only'"), 1);
  p.cleanup();
});

test('G-edit-during-send: an edit made while the previous edit is being sent still reaches Twist', async () => {
  let p: any;
  let fired = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (isPost(init) && path.endsWith('/comments/update') && !fired) {
        fired = true;
        await p.A.admin.patch('/comments/' + p.commentId, { content: 'B' });
      }
      return send();
    },
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'E', content: 'x' })).json.thread;
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'v0' })).json.comment;
  p.commentId = c.id;
  await p.cycle();
  await p.A.admin.patch('/comments/' + c.id, { content: 'A' });
  await p.cycle();
  await p.cycle();
  assert.equal(one<any>(p.b.db, 'SELECT content FROM comments WHERE id = ?', remoteOf(p, 'comment', c.id)).content, 'B');
  p.cleanup();
});

test('G-state-during-send: undone pressed while done is being sent is not lost', async () => {
  let p: any;
  let fired = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (isPost(init) && path.endsWith('/inbox/archive') && !fired) {
        fired = true;
        await p.benA.client.post('/threads/' + p.threadId + '/undone');
      }
      return send();
    },
  });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'S', content: 'x', recipients: [p.benA.user.id] })).json.thread;
  p.threadId = t.id;
  await p.cycle();
  await p.benA.client.post('/threads/' + t.id + '/done');
  await p.cycle();
  await p.cycle();
  assert.equal(one<any>(p.b.db, 'SELECT done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', remoteOf(p, 'thread', t.id), p.benB.user.id)?.done ?? 0, 0);
  p.cleanup();
});

test('G-dm-fallback: an unconnected author can start a DM through the sync account when it is a member', async () => {
  const p = await syncPair();
  const conv = (await p.catA.client.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.A.user.id] })).json.conversation;
  await p.catA.client.post(`/conversations/${conv.id}/messages`, { content: 'hi from cat' });
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM conversation_messages WHERE content LIKE '%hi from cat'"), 1, logs(p).join('\n'));
  p.cleanup();
});

test('G-deleted-during-send: a post deleted locally while its create is in flight is linked and then deleted in Twist', async () => {
  let p: any;
  p = await syncPair({
    hook: async (path, init, send) => {
      const res = await send();
      if (isPost(init) && path.endsWith('/threads/add') && p.deleteMe) {
        const id = p.deleteMe;
        p.deleteMe = null;
        await p.A.admin.del('/threads/' + id);
      }
      return res;
    },
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Short lived', content: 'x' })).json.thread;
  p.deleteMe = t.id;
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM twist_outbox WHERE status IN ('quarantined', 'sending')"), 0);
  assert.equal(one<any>(p.b.db, "SELECT deleted FROM threads WHERE title = 'Short lived'").deleted, 1);
  p.cleanup();
});

test('G-read-index: mark_read sends the position the user actually read, not a later one', async () => {
  const bodies: any[] = [];
  const p = await syncPair({
    hook: async (path, init, send) => {
      if (isPost(init) && path.endsWith('/threads/mark_read')) bodies.push(JSON.parse(String(init!.body)));
      return send();
    },
  });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'R', content: 'x' })).json.thread;
  const c1 = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'first' })).json.comment;
  await p.cycle();
  await p.benA.client.post('/threads/' + t.id + '/read');
  const tw = remoteOf(p, 'thread', t.id);
  await p.twist('comments/add', { thread_id: tw, content: 'second, unread' });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
  await p.cycle();
  const c1Remote = one<any>(p.b.db, 'SELECT obj_index FROM comments WHERE id = ?', remoteOf(p, 'comment', c1.id)).obj_index;
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].obj_index, c1Remote);
  p.cleanup();
});

test('G-upload-5xx: a 503 from the upload endpoint is retried, not dropped', async () => {
  const p = await syncPair({
    hook: async (path, init, send) => (path.endsWith('/attachments/upload') ? new Response('busy', { status: 503 }) : send()),
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'U', content: 'x' })).json.thread;
  await p.cycle();
  const form = new FormData();
  form.append('workspaceId', String(p.ws));
  form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
  const file = (await p.A.admin.req('POST', '/files', form)).json;
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'with file', attachments: [{ fileId: file.fileId }] })).json.comment;
  await p.cycle();
  assert.equal(one<any>(p.a.db, "SELECT status FROM twist_outbox WHERE kind = 'comment' AND local_id = ?", c.id).status, 'pending');
  p.cleanup();
});

test('G-run-follow-up: a caller that asks for a cycle while one runs gets the next cycle, not the old one', async () => {
  let slow = true;
  const p = await syncPair({
    hook: async (path, init, send) => {
      if (slow && path.endsWith('/threads/get')) {
        slow = false;
        await new Promise((r) => setTimeout(r, 80));
      }
      return send();
    },
  });
  const before = one<any>(p.a.db, 'SELECT cycles FROM twist_sync').cycles;
  const first = p.cycle();
  const second = p.cycle();
  await second;
  assert.equal(one<any>(p.a.db, 'SELECT cycles FROM twist_sync').cycles, before + 2);
  await first;
  p.cleanup();
});

test('G-stop: stop waits for a queued follow-up cycle and nothing runs afterwards', async () => {
  let slow = true;
  const p = await syncPair({
    hook: async (path, init, send) => {
      if (slow && path.endsWith('/threads/get')) {
        slow = false;
        await new Promise((r) => setTimeout(r, 80));
      }
      return send();
    },
  });
  void p.cycle();
  void p.cycle();
  await p.engine.stop();
  const after = one<any>(p.a.db, 'SELECT cycles FROM twist_sync').cycles;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(one<any>(p.a.db, 'SELECT cycles FROM twist_sync').cycles, after);
  p.cleanup();
});

test('G-archived-unread: archiving an unread thread in Twist does not mark it read here', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = await p.twist('threads/add', { channel_id: p.chB.id, title: 'Unread', content: 'x', recipients: [p.benB.user.id] });
  await p.twist('comments/add', { thread_id: t.json.id, content: 'more', recipients: [p.benB.user.id] });
  await p.twist('inbox/archive', { id: t.json.id }, p.benToken);
  await p.cycle();
  const local = one<any>(p.a.db, 'SELECT local_id FROM import_id_map WHERE kind = ? AND source_id = ?', 'thread', t.json.id).local_id;
  const st = one<any>(p.a.db, 'SELECT last_read_obj_index, done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', local, p.benA.user.id);
  const last = one<any>(p.a.db, 'SELECT last_obj_index FROM threads WHERE id = ?', local).last_obj_index;
  assert.equal(st.done, 1);
  assert.ok(st.last_read_obj_index < last, JSON.stringify({ st, last }));
  p.cleanup();
});

test('G-state-paging: more than one page of inbox changes all arrive', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const ids: number[] = [];
  for (let i = 0; i < 105; i++) ids.push((await p.twist('threads/add', { channel_id: p.chB.id, title: 'Bulk ' + i, content: 'x', recipients: [p.benB.user.id] })).json.id);
  for (const id of ids) await p.twist('inbox/archive', { id }, p.benToken);
  ids.forEach((id, i) => run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() - 200 + i, id));
  run(p.a.db, 'UPDATE twist_sync SET threads_cursor = ?', now() - 1000);
  await p.cycle();
  const done = n(p.a.db, "SELECT count(*) AS n FROM thread_user_state s JOIN threads t ON t.id = s.thread_id WHERE t.title LIKE 'Bulk %' AND s.user_id = ? AND s.done = 1", p.benA.user.id);
  assert.equal(done, 105);
  p.cleanup();
});

test('G-user-failure: one connected user failing does not stop outbound sends', async () => {
  let p: any;
  p = await syncPair({
    hook: async (path, init, send) => (path.endsWith('/inbox/get') && authOf(init).includes(p.benToken) ? new Response('{"error":"bad"}', { status: 400 }) : send()),
  });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Still sent', content: 'x' });
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Still sent'"), 1);
  p.cleanup();
});

test('G-hooks-rollback: a failed webhook subscription removes the ones already made', async () => {
  const calls: string[] = [];
  let subs = 0;
  const p = await syncPair({
    publicUrl: 'https://chat.example.com',
    hook: async (path, init, send) => {
      if (path.endsWith('/hooks/subscribe')) {
        calls.push('subscribe');
        if (++subs === 3) return new Response('{"error":"no"}', { status: 403 });
      }
      if (path.endsWith('/hooks/unsubscribe')) calls.push('unsubscribe');
      return send();
    },
  });
  tx(p.a.db, () => run(p.a.db, 'UPDATE twist_sync SET enabled = 0'));
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/enable`)).status, 200);
  assert.deepEqual(calls, ['subscribe', 'subscribe', 'subscribe', 'unsubscribe']);
  assert.equal(one<any>(p.a.db, 'SELECT hooks_subscribed FROM twist_sync').hooks_subscribed, 0);
  p.cleanup();
});

test('G-import-first: sync refuses to start on a workspace that was never imported from that Twist workspace', async () => {
  const p = await syncPair();
  tx(p.a.db, () => {
    run(p.a.db, "DELETE FROM import_id_map WHERE kind = 'workspace'");
    run(p.a.db, 'UPDATE twist_sync SET enabled = 0, threads_cursor = NULL, conversations_cursor = NULL');
  });
  const res = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/enable`);
  assert.equal(res.json.error?.code, 'import_first');
  p.cleanup();
});

test('G-missing-file: an attachment whose file is gone is reported, not silently dropped', async () => {
  const p = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'F', content: 'x' })).json.thread;
  await p.cycle();
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'file gone' })).json.comment;
  run(p.a.db, 'UPDATE comments SET attachments = ? WHERE id = ?', JSON.stringify([{ fileId: 'gone', fileName: 'x.txt', url: '/api/v1/files/gone/x.txt', mime: 'text/plain', size: 1 }]), c.id);
  await p.cycle();
  assert.ok(logs(p).some((l) => /x\.txt/.test(l)), logs(p).join('\n'));
  p.cleanup();
});
