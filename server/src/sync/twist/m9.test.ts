import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run, tx } from '../../db/db.ts';
import { closeSendWindow, syncPair } from './testkit.ts';

const n = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const localOf = (p: any, kind: string, source: number) => one<any>(p.a.db, 'SELECT local_id FROM import_id_map WHERE kind = ? AND source_id = ?', kind, source)?.local_id;
const isPost = (init?: RequestInit) => (init?.method ?? 'GET') === 'POST';
const authOf = (init?: RequestInit) => new Headers(init?.headers).get('authorization') ?? '';
const outbox = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT * FROM twist_outbox WHERE kind = ? AND local_id = ? ORDER BY id DESC', kind, local);
const logs = (p: any) => all<any>(p.a.db, 'SELECT level, message FROM twist_sync_log ORDER BY id').map((r) => r.level + ': ' + r.message);

async function uploadFile(p: any) {
  const form = new FormData();
  form.append('workspaceId', String(p.ws));
  form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
  return (await p.A.admin.req('POST', '/files', form)).json;
}

test('1b. the audience is checked again right before the post goes out, after uploads', async () => {
  let p: any;
  let fired = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (path.endsWith('/attachments/upload') && !fired) {
        fired = true;
        await p.A.admin.put(`/channels/${p.pair.la.id}/members`, { userIds: [p.A.user.id] });
      }
      return send();
    },
  });
  p.pair = await p.pairChannels('pair', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id] });
  const t = (await p.A.admin.post(`/channels/${p.pair.la.id}/threads`, { title: 'Pair', content: 'x' })).json.thread;
  await p.cycle();
  const file = await uploadFile(p);
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'after ben left', attachments: [{ fileId: file.fileId }] });
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'after ben left'"), 0);
  p.cleanup();
});

test('2a. an inbound refresh does not move back a thread that was moved here while the pull was waiting', async () => {
  let p: any;
  let slow = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (slow && path.includes('workspace_users/get')) {
        slow = false;
        await p.A.admin.post(`/threads/${p.threadId}/move`, { channelId: p.priv.la.id });
      }
      return send();
    },
  });
  p.priv = await p.pairChannels('priv', { public: false, userIds: [] }, { public: false, userIds: [] });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Race', content: 'x' })).json.thread;
  p.threadId = t.id;
  await p.cycle();
  const zed = one<any>(p.b.db, "SELECT id FROM users WHERE email = 'zed@example.com'").id;
  const tw = remoteOf(p, 'thread', t.id);
  run(p.b.db, "INSERT INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES ('thread', ?, ?, '🎉', ?)", tw, zed, now());
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
  slow = true;
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT channel_id FROM threads WHERE id = ?', t.id).channel_id, p.priv.la.id);
  p.cleanup();
});

test('2b. a reply waiting on an upload is not sent to the old thread when the thread moves meanwhile', async () => {
  let p: any;
  let fired = false;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (path.endsWith('/attachments/upload') && !fired) {
        fired = true;
        await p.A.admin.post(`/threads/${p.threadId}/move`, { channelId: p.priv.la.id });
      }
      return send();
    },
  });
  p.priv = await p.pairChannels('priv', { public: false, userIds: [] }, { public: true, userIds: [] });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Upload race', content: 'x' })).json.thread;
  p.threadId = t.id;
  await p.cycle();
  const file = await uploadFile(p);
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'private reply with file', attachments: [{ fileId: file.fileId }] });
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'private reply with file'"), 0);
  p.cleanup();
});

test('3. a create Twist accepted whose response could not be read, or had no id, is held, never posted twice', async () => {
  let mode: 'broken-body' | 'no-id' | null = null;
  const p = await syncPair({
    hook: async (path, init, send) => {
      const res = await send();
      if (isPost(init) && path.endsWith('/comments/add') && mode) {
        const m = mode;
        mode = null;
        if (m === 'no-id') return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        const body = new ReadableStream({ pull(c) { c.error(new Error('connection reset')); } });
        return new Response(body, { status: 201, headers: { 'content-type': 'application/json' } });
      }
      return res;
    },
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Body', content: 'x' })).json.thread;
  await p.cycle();
  mode = 'broken-body';
  const c1 = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'body lost' })).json.comment;
  for (let i = 0; i < 3; i++) {
    run(p.a.db, 'UPDATE twist_outbox SET next_at = 0');
    await p.cycle();
  }
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'body lost'"), 1);
  assert.equal(outbox(p, 'comment', c1.id).status, 'quarantined');
  mode = 'no-id';
  const c2 = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'no id' })).json.comment;
  for (let i = 0; i < 3; i++) {
    run(p.a.db, 'UPDATE twist_outbox SET next_at = 0');
    await p.cycle();
  }
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'no id'"), 1);
  assert.equal(outbox(p, 'comment', c2.id).status, 'quarantined');
  p.cleanup();
});

async function heldComment() {
  let drop = false;
  const p = await syncPair({
    hook: async (path, init, send) => {
      const res = await send();
      if (drop && path.endsWith('/comments/add')) {
        drop = false;
        throw new DOMException('timed out', 'TimeoutError');
      }
      return res;
    },
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Review', content: 'x' })).json.thread;
  await p.cycle();
  drop = true;
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'held text' });
  await p.cycle();
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, remoteOf(p, 'thread', t.id));
  await p.cycle();
  const items = (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/quarantine`)).json.items;
  return { p, items };
}

test('4a. held sends show each candidate with its author, time and text', async () => {
  const { p, items } = await heldComment();
  const cand = items[0].candidates[0];
  assert.equal(typeof cand, 'object', JSON.stringify(items));
  assert.equal(cand.content, 'held text');
  assert.equal(cand.creator, p.B.user.id);
  assert.ok(cand.postedAt > 0);
  p.cleanup();
});

test('4b. one review decision at a time: a resend racing a link is refused', async () => {
  const { p, items } = await heldComment();
  const id = items[0].id;
  const twistId = typeof items[0].candidates[0] === 'object' ? items[0].candidates[0].id : items[0].candidates[0];
  closeSendWindow(p.a.db, p.b.db);
  const [a, b] = await Promise.all([
    p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${id}`, { action: 'bind', twistId }),
    p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${id}`, { action: 'resend' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  p.cleanup();
});

test('5. a reaction removed while its add was failing stays removed', async () => {
  let failAdd = true;
  const p = await syncPair({
    hook: async (path, init, send) => {
      if (failAdd && path.endsWith('/reactions/add')) {
        failAdd = false;
        await p.benA.client.del('/reactions', { targetType: 'thread', targetId: p.threadId, emoji: '👍' });
        return new Response('{"error":"busy"}', { status: 503 });
      }
      return send();
    },
  }) as any;
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'React', content: 'x' })).json.thread;
  p.threadId = t.id;
  await p.cycle();
  await p.benA.client.post('/reactions', { targetType: 'thread', targetId: t.id, emoji: '👍' });
  await p.cycle();
  await p.cycle();
  run(p.a.db, 'UPDATE twist_outbox SET next_at = 0');
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM reactions WHERE emoji = '👍'"), 0);
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM reactions WHERE emoji = '👍'"), 0);
  p.cleanup();
});

test('6. a create claimed but never dispatched before a crash is requeued, not held', async () => {
  const p = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Never left', content: 'x' })).json.thread;
  run(p.a.db, "UPDATE twist_outbox SET status = 'sending', lease_until = ? WHERE kind = 'thread' AND local_id = ?", now() - 5, t.id);
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Never left'"), 1);
  assert.equal(outbox(p, 'thread', t.id).status, 'done');
  p.cleanup();
});

test('7a. one account failing to read its DMs does not stop everyone else’s writes', async () => {
  let p: any;
  p = await syncPair({
    hook: async (path, init, send) => (path.endsWith('/conversations/get') && authOf(init).includes(p.benToken) ? new Response('{"error":"x"}', { status: 400 }) : send()),
  });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Keep going', content: 'x' });
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Keep going'"), 1);
  p.cleanup();
});

test('7b. an expired connection is reported for reconnect, not used', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  run(p.a.db, 'UPDATE twist_user_tokens SET expires_at = ? WHERE user_id = ?', now() - 10, p.benA.user.id);
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT status FROM twist_user_tokens WHERE user_id = ?', p.benA.user.id).status, 'needs_reauth');
  p.cleanup();
});

test('8. the linked Twist workspace cannot change while sync is on or once it has synced; before that, relinking clears the old link', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const other = (await p.B.admin.post('/workspaces', { name: 'Second' })).json.workspace;
  const on = await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { twistWorkspaceId: other.id });
  assert.equal(on.status, 409);
  await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/disable`);
  const gen = one<any>(p.a.db, 'SELECT generation FROM twist_sync').generation;
  assert.equal((await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { twistWorkspaceId: other.id })).status, 200);
  const row = one<any>(p.a.db, 'SELECT * FROM twist_sync');
  assert.equal(row.threads_cursor, null);
  assert.ok(row.generation > gen);
  assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM twist_user_tokens'), 0);
  assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM twist_sync_channels'), 0);

  const q = await syncPair();
  await q.A.admin.post(`/channels/${q.chA.id}/threads`, { title: 'Old link', content: 'x' });
  await q.A.admin.post(`/workspaces/${q.ws}/sync/twist/disable`);
  const second = (await q.B.admin.post('/workspaces', { name: 'Second' })).json.workspace;
  const after = await q.A.admin.put(`/workspaces/${q.ws}/sync/twist`, { twistWorkspaceId: second.id });
  assert.equal(after.status, 409);
  assert.equal(after.json.error.code, 'relink_after_sync');
  p.cleanup();
  q.cleanup();
});

test('9. a conversation that would share a Twist conversation is paused and reported as an error', async () => {
  const p = await syncPair();
  const c1 = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id], title: 'One' })).json.conversation;
  const c2 = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id], title: 'Two' })).json.conversation;
  await p.A.admin.post(`/conversations/${c1.id}/messages`, { content: 'to one' });
  const m2 = (await p.A.admin.post(`/conversations/${c2.id}/messages`, { content: 'to two' })).json.message;
  await p.cycle();
  assert.equal(outbox(p, 'message', m2.id).status, 'paused');
  assert.ok(logs(p).some((l) => l.startsWith('error') && /same people/.test(l)), logs(p).join('\n'));
  p.cleanup();
});

test('10. a post whose attachment file is missing is not sent without it', async () => {
  const p = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'F', content: 'x' })).json.thread;
  await p.cycle();
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'file gone' })).json.comment;
  run(p.a.db, 'UPDATE comments SET attachments = ? WHERE id = ?', JSON.stringify([{ fileId: 'gone', fileName: 'x.txt', url: '/api/v1/files/gone/x.txt', mime: 'text/plain', size: 1 }]), c.id);
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'file gone'"), 0);
  assert.equal(outbox(p, 'comment', c.id).status, 'failed');
  p.cleanup();
});

test('11. an old thread gone from Twist with no webhook is found by the rotating check and held until an admin removes it here', async () => {
  const p = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Ancient', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  run(p.a.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() - 400 * 86400, t.id);
  run(p.b.db, 'UPDATE threads SET deleted = 1, last_updated_at = ? WHERE id = ?', now() - 400 * 86400, tw);
  p.engine.options.sweepEvery = 1;
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM threads WHERE id = ?', t.id).deleted, 0);
  const paused = (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`)).json.status.pausedMappings;
  assert.deepEqual(paused.map((m: any) => [m.kind, m.localId, m.missing]), [['thread', t.id, true]]);
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/mappings/remove-here`, { localId: t.id })).status, 200);
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM threads WHERE id = ?', t.id).deleted, 1);
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM twist_outbox WHERE kind = 'thread' AND local_id = ? AND op = 'delete'", t.id), 0);
  p.cleanup();
});

test('12. a full page of inbox changes sharing one second is not cut short', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const ids: number[] = [];
  for (let i = 0; i < 105; i++) ids.push((await p.twist('threads/add', { channel_id: p.chB.id, title: 'Same ' + i, content: 'x', recipients: [p.benB.user.id] })).json.id);
  for (const id of ids) await p.twist('inbox/archive', { id }, p.benToken);
  const ts = now() - 100;
  run(p.b.db, "UPDATE threads SET last_updated_at = ? WHERE title LIKE 'Same %'", ts);
  run(p.a.db, 'UPDATE twist_sync SET threads_cursor = ?', ts - 10);
  await p.cycle();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM thread_user_state s JOIN threads t ON t.id = s.thread_id WHERE t.title LIKE 'Same %' AND s.user_id = ? AND s.done = 1", p.benA.user.id), 105);
  p.cleanup();
});

test('13a. a read queued without a recorded position does not mark later comments read', async () => {
  const bodies: any[] = [];
  const p = await syncPair({ hook: async (path, init, send) => { if (path.endsWith('/threads/mark_read')) bodies.push(JSON.parse(String(init!.body))); return send(); } });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Legacy', content: 'x' })).json.thread;
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'c1' });
  await p.cycle();
  tx(p.a.db, () => run(p.a.db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, user_id, payload, status, next_at, created_at) VALUES (?, 'thread_state', ?, 'set', ?, '{\"read\":true}', 'pending', 0, 0)", p.ws, t.id, p.benA.user.id));
  await p.twist('comments/add', { thread_id: remoteOf(p, 'thread', t.id), content: 'c2 later' });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, remoteOf(p, 'thread', t.id));
  await p.cycle();
  assert.equal(bodies.length, 0);
  p.cleanup();
});

test('13c. a read in Twist does not mark an unsent local reply read', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = await p.twist('threads/add', { channel_id: p.chB.id, title: 'Tip', content: 'x', recipients: [p.benB.user.id] });
  await p.cycle();
  const local = localOf(p, 'thread', t.json.id);
  const unsent = (await p.catA.client.post(`/threads/${local}/comments`, { content: 'not in Twist yet' })).json.comment;
  await p.twist('threads/mark_read', { id: t.json.id }, p.benToken);
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, t.json.id);
  await p.cycle();
  const read = one<any>(p.a.db, 'SELECT last_read_obj_index AS r FROM thread_user_state WHERE thread_id = ? AND user_id = ?', local, p.benA.user.id)?.r ?? -1;
  assert.ok(read < unsent.objIndex, JSON.stringify({ read, unsent: unsent.objIndex }));
  p.cleanup();
});

test('14. an OAuth sign-in started before the Twist app or the sync generation changed is refused', async () => {
  const p = await syncPair();
  await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { clientId: 'app-a', clientSecret: 'secret-a' });
  const base = p.engine.options.fetch!;
  p.engine.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/oauth/access_token') return new Response(JSON.stringify({ access_token: p.benToken }), { headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/oauth/revoke') return new Response('{}');
    return base(input, init);
  }) as typeof fetch;
  const state = new URL((await p.benA.client.post(`/workspaces/${p.ws}/sync/twist/connect`)).json.url).searchParams.get('state')!;
  await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { clientId: 'app-b', clientSecret: 'secret-b' });
  const res = await p.benA.client.get('/sync/twist/oauth/callback?code=x&state=' + state);
  assert.match(res.res.headers.get('location') ?? '', /error=/);
  assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM twist_user_tokens'), 0);
  p.cleanup();
});

test('15a. a webhook hint for another workspace does not move the poll cursor', async () => {
  const p = await syncPair();
  const otherWs = (await p.B.admin.post('/workspaces', { name: 'Elsewhere' })).json.workspace;
  const otherCh = (await p.B.admin.post(`/workspaces/${otherWs.id}/channels`, { name: 'outside' })).json.channel;
  const foreign = (await p.B.admin.post(`/channels/${otherCh.id}/threads`, { title: 'Foreign', content: 'x' })).json.thread;
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 100000, foreign.id);
  const before = one<any>(p.a.db, 'SELECT threads_cursor FROM twist_sync').threads_cursor;
  await p.a.app.request('/api/v1/sync/twist/hook/' + 'h'.repeat(32), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: foreign.id, channel_id: otherCh.id, title: 'Foreign' }) });
  await p.cycle();
  assert.ok(one<any>(p.a.db, 'SELECT threads_cursor FROM twist_sync').threads_cursor < now() + 1000, String(before));
  p.cleanup();
});

test('15b. a failed rollback of webhook subscriptions is retried later', async () => {
  const calls: string[] = [];
  let subs = 0;
  let failUnsub = true;
  const p = await syncPair({
    publicUrl: 'https://chat.example.com',
    hook: async (path, init, send) => {
      if (path.endsWith('/hooks/subscribe')) {
        calls.push('subscribe');
        if (++subs === 3) return new Response('{"error":"no"}', { status: 403 });
      }
      if (path.endsWith('/hooks/unsubscribe')) {
        calls.push('unsubscribe');
        if (failUnsub) {
          failUnsub = false;
          return new Response('{"error":"down"}', { status: 400 });
        }
      }
      return send();
    },
  });
  tx(p.a.db, () => run(p.a.db, 'UPDATE twist_sync SET enabled = 0'));
  await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/enable`);
  await p.cycle();
  assert.equal(calls.filter((c) => c === 'unsubscribe').length, 2, calls.join(','));
  p.cleanup();
});

test('16a. a Retry-After given as a date is honored', async () => {
  let limited = false;
  const p = await syncPair({
    hook: async (path, init, send) => {
      if (isPost(init) && path.endsWith('/threads/add') && !limited) {
        limited = true;
        return new Response('{}', { status: 429, headers: { 'retry-after': new Date(Date.now() + 600_000).toUTCString() } });
      }
      return send();
    },
  });
  await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Later', content: 'x' });
  await p.cycle();
  assert.ok(one<any>(p.a.db, 'SELECT max(until) AS u FROM twist_cooldowns').u >= now() + 500);
  p.cleanup();
});

test('16b. the same Twist account shares one cooldown across the sync slot and a personal connection', async () => {
  let posts = 0;
  let limited = false;
  const p = await syncPair({
    hook: async (path, init, send) => {
      if (isPost(init) && path.endsWith('/threads/add')) {
        posts++;
        if (!limited) {
          limited = true;
          return new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
        }
      }
      return send();
    },
  });
  p.connect(p.A.user.id, p.B.user.id, p.B.token);
  await p.catA.client.post(`/channels/${p.chA.id}/threads`, { title: 'Cat first', content: 'x' });
  await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Admin second', content: 'x' });
  await p.cycle();
  assert.equal(posts, 1);
  p.cleanup();
});

test('17. an import without post history seeds the cursor from the import time, not now', async () => {
  const p = await syncPair();
  run(p.a.db, "INSERT INTO import_jobs (workspace_id, source, status, created_at, finished_at) VALUES (?, 'twist', 'done', ?, ?)", p.ws, now() - 7200, now() - 7000);
  tx(p.a.db, () => run(p.a.db, 'UPDATE twist_sync SET enabled = 0, threads_cursor = NULL, conversations_cursor = NULL'));
  await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/enable`);
  const row = one<any>(p.a.db, 'SELECT threads_cursor, conversations_cursor FROM twist_sync');
  assert.ok(row.conversations_cursor <= now() - 7000, JSON.stringify(row));
  p.cleanup();
});
