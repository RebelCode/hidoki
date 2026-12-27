import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run, tx } from '../../db/db.ts';
import { seal } from './secrets.ts';
import { updateSync } from './store.ts';
import { closeSendWindow, syncPair } from './testkit.ts';

const n = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const localOf = (p: any, kind: string, source: number) => one<any>(p.a.db, 'SELECT local_id FROM import_id_map WHERE kind = ? AND source_id = ?', kind, source)?.local_id;
const suspended = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT suspended FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.suspended ?? null;
const isGet = (init?: RequestInit) => (init?.method ?? 'GET') === 'GET';
const authOf = (init?: RequestInit) => new Headers(init?.headers).get('authorization') ?? '';
const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');
const hidden = async (p: any, name = 'hidden') =>
  (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/channels`, { name, public: false, userIds: [] })).json.channel;
const zedOf = (p: any) => one<any>(p.b.db, "SELECT id FROM users WHERE email = 'zed@example.com'").id as number;
const held = async (p: any) => (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/quarantine`)).json.items[0];

async function heldComment() {
  let dropped = 0;
  const p: any = await syncPair({
    hook: async (path, _init, send) => {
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
  let bump = 0;
  p.rescan = async () => {
    bump += 5;
    run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + bump, p.tw);
    await p.cycle();
  };
  return p;
}

test('m11-1a. replies read while the Twist thread moves to another channel are dropped, and the thread is held', async () => {
  let p: any;
  p = await syncPair({
    hook: async (path, _init, send) => {
      if (p?.arm && path.endsWith('/comments/get')) {
        p.arm = false;
        await p.twist('threads/move_to_channel', { id: p.tw, to_channel: p.secret.id });
        await p.twist('comments/add', { thread_id: p.tw, content: 'secret reply' });
      }
      return send();
    },
  });
  p.secret = await hidden(p, 'secret');
  p.tw = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Will move', content: 'x' })).json.id;
  await p.cycle();
  const local = localOf(p, 'thread', p.tw);
  assert.ok(local);
  await p.twist('comments/add', { thread_id: p.tw, content: 'normal reply' });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, p.tw);
  p.arm = true;
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM comments WHERE content = 'secret reply'"), 0);
  assert.ok(suspended(p, 'thread', local), 'the moved thread is held for an admin');
  p.cleanup();
});

test('m11-1b. messages read while someone leaves the Twist conversation are dropped', async () => {
  let p: any;
  p = await syncPair({
    hook: async (path, _init, send) => {
      if (p?.arm && path.endsWith('/conversation_messages/get')) {
        p.arm = false;
        await p.B.admin.req('DELETE', `/conversations/${p.dm}/users/${p.benB.user.id}`);
        await p.twist('conversation_messages/add', { conversation_id: p.dm, content: 'not for ben' });
      }
      return send();
    },
  });
  p.dm = (await p.twist('conversations/get_or_create', { workspace_id: p.B.workspace.id, user_ids: [p.benB.user.id, p.catB.user.id] })).json.id;
  await p.twist('conversation_messages/add', { conversation_id: p.dm, content: 'hello all' });
  await p.cycle();
  const local = localOf(p, 'conversation', p.dm);
  assert.ok(local);
  await p.twist('conversation_messages/add', { conversation_id: p.dm, content: 'second' });
  run(p.b.db, 'UPDATE conversations SET last_active_at = ? WHERE id = ?', now() + 5, p.dm);
  p.arm = true;
  await p.cycle();
  await p.cycle();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'not for ben'"), 0);
  p.cleanup();
});

test('m11-2a. a delete queued here does not reach a thread that Twist moved to a channel outside the allowlist', async () => {
  const p: any = await syncPair();
  const away = await hidden(p);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Delete me', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  await p.twist('threads/move_to_channel', { id: tw, to_channel: away.id });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() - 1000, tw);
  assert.equal((await p.A.admin.req('DELETE', `/threads/${t.id}`)).status, 200);
  await p.cycle();
  await p.cycle();
  assert.equal(one<any>(p.b.db, 'SELECT deleted FROM threads WHERE id = ?', tw).deleted, 0);
  assert.ok(suspended(p, 'thread', t.id));
  p.cleanup();
});

test('m11-2b. read and done queued here do not reach a thread that Twist moved outside the allowlist', async () => {
  const p: any = await syncPair();
  const away = await hidden(p);
  const tw = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Read away', content: 'x' }, p.benToken)).json.id;
  await p.twist('comments/add', { thread_id: tw, content: 'one' }, p.benToken);
  await p.cycle();
  const t = localOf(p, 'thread', tw);
  await p.twist('threads/move_to_channel', { id: tw, to_channel: away.id });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() - 1000, tw);
  const last = one<any>(p.a.db, 'SELECT last_obj_index FROM threads WHERE id = ?', t).last_obj_index;
  await p.A.admin.post(`/threads/${t}/read`, { objIndex: last });
  await p.A.admin.post(`/threads/${t}/done`);
  await p.cycle();
  await p.cycle();
  const state = one<any>(p.b.db, 'SELECT last_read_obj_index, done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', tw, p.B.user.id);
  assert.ok(!state || (state.done === 0 && state.last_read_obj_index < 1), JSON.stringify(state));
  p.cleanup();
});

test('m11-2c. a move whose Twist source cannot be read is held, not sent', async () => {
  let p: any;
  p = await syncPair({
    hook: async (path, _init, send) => {
      if (p?.arm && path.endsWith('/threads/getone')) {
        p.arm = false;
        return new Response(JSON.stringify({ error_string: 'forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      return send();
    },
  });
  const bee = await p.pairChannels('bee', { public: true, userIds: [] }, { public: true, userIds: [] });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Mover', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  await p.A.admin.post(`/threads/${t.id}/move`, { channelId: bee.la.id });
  p.arm = true;
  await p.cycle();
  assert.equal(one<any>(p.b.db, 'SELECT channel_id FROM threads WHERE id = ?', tw).channel_id, p.chB.id);
  assert.equal(one<any>(p.a.db, "SELECT status FROM twist_outbox WHERE kind = 'thread' AND op = 'move' ORDER BY id DESC").status, 'paused');
  p.cleanup();
});

test('m11-3a. the Twist audience is read last, right before a reply goes out', async () => {
  let p: any;
  p = await syncPair({
    hook: async (path, _init, send) => {
      if (p?.arm && path.endsWith('/threads/getone')) {
        p.arm = false;
        await p.B.admin.put(`/channels/${p.pair.rb.id}/members`, { userIds: [p.B.user.id, p.benB.user.id, zedOf(p)] });
      }
      return send();
    },
  });
  p.pair = await p.pairChannels('pair', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id] });
  const t = (await p.A.admin.post(`/channels/${p.pair.la.id}/threads`, { title: 'Board', content: 'x' })).json.thread;
  await p.cycle();
  assert.ok(remoteOf(p, 'thread', t.id));
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'board only' });
  p.arm = true;
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'board only'"), 0);
  p.cleanup();
});

test('m11-3b. each attachment upload is preceded by a fresh audience check', async () => {
  let uploads = 0;
  let p: any;
  p = await syncPair({
    hook: async (path, _init, send) => {
      if (path.endsWith('/attachments/upload')) {
        uploads++;
        if (uploads === 1) await p.B.admin.put(`/channels/${p.pair.rb.id}/members`, { userIds: [p.B.user.id, p.benB.user.id, zedOf(p)] });
      }
      return send();
    },
  });
  p.pair = await p.pairChannels('pair', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id] });
  const files = [];
  for (const name of ['one.txt', 'two.txt']) {
    const form = new FormData();
    form.append('workspaceId', String(p.ws));
    form.append('file', new Blob(['hello ' + name], { type: 'text/plain' }), name);
    files.push({ fileId: (await p.A.admin.req('POST', '/files', form)).json.fileId });
  }
  await p.A.admin.post(`/channels/${p.pair.la.id}/threads`, { title: 'Two files', content: 'x', attachments: files });
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Two files'"), 0);
  assert.equal(uploads, 1);
  p.cleanup();
});

test('m11-4a. a held send whose Twist id was confirmed links only to that post', async () => {
  const p = await heldComment();
  const dup = (await p.twist('comments/add', { thread_id: p.tw, content: 'held text' })).json.id;
  await p.rescan();
  const item = await held(p);
  assert.deepEqual(item.candidates.map((c: any) => c.id).sort(), [p.original, dup].sort());
  run(p.a.db, 'UPDATE twist_sends SET twist_id = ?', p.original);
  const wrong = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${item.id}`, { action: 'bind', twistId: dup });
  assert.equal(wrong.status, 409);
  const right = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${item.id}`, { action: 'bind', twistId: p.original });
  assert.equal(right.status, 200, JSON.stringify(right.json));
  p.cleanup();
});

test('m11-4b. a held send is not sent again while a matching Twist post exists; with two, the admin picks one', async () => {
  const p = await heldComment();
  await p.rescan();
  let item = await held(p);
  assert.equal(item.candidates.length, 1);
  const dup = (await p.twist('comments/add', { thread_id: p.tw, content: 'held text' })).json.id;
  await p.rescan();
  item = await held(p);
  assert.equal(item.candidates.length, 2);
  closeSendWindow(p.a.db, p.b.db);
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${item.id}`, { action: 'resend', confirmNone: true, ruledOut: [p.original, dup] })).status, 409);
  await p.twist('comments/remove', { id: dup });
  const bound = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${item.id}`, { action: 'bind', twistId: p.original });
  assert.equal(bound.status, 200, JSON.stringify(bound.json));
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'held text' AND deleted = 0"), 1);
  p.cleanup();
});

test('m11-5. two people moving a thread before the drain: each move goes out as its own author, and only the latest one', async () => {
  const moves: { body: any; auth: string }[] = [];
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (path.endsWith('/threads/move_to_channel')) moves.push({ body: JSON.parse(String(init?.body)), auth: authOf(init) });
      return send();
    },
  });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const bee = await p.pairChannels('bee', { public: true, userIds: [] }, { public: true, userIds: [] });
  const cee = await p.pairChannels('cee', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id] });
  const t = (await p.benA.client.post(`/channels/${p.chA.id}/threads`, { title: 'Bens', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  assert.equal((await p.A.admin.post(`/threads/${t.id}/move`, { channelId: bee.la.id })).status, 200);
  assert.equal((await p.benA.client.post(`/threads/${t.id}/move`, { channelId: cee.la.id })).status, 200);
  await p.cycle();
  await p.cycle();
  const who = (auth: string) => (auth === 'Bearer ' + p.benToken ? 'ben' : auth === 'Bearer ' + p.B.token ? 'sync' : 'other');
  assert.deepEqual(moves.map((m) => [m.body.to_channel, who(m.auth)]), [[cee.rb.id, 'ben']]);
  assert.equal(one<any>(p.b.db, 'SELECT channel_id FROM threads WHERE id = ?', tw).channel_id, cee.rb.id);
  p.cleanup();
});

test('m11-6a. a personal Twist connection removed during a cycle stops writing at once', async () => {
  const writes: string[] = [];
  let p: any;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (p?.arm && path.endsWith('/channels/getone')) {
        p.arm = false;
        assert.equal((await p.benA.client.req('DELETE', `/workspaces/${p.ws}/sync/twist/me`)).status, 200);
      }
      if (!isGet(init)) writes.push(path + (authOf(init) === 'Bearer ' + p?.benToken ? ' as ben' : ''));
      return send();
    },
  });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  await p.benA.client.post(`/channels/${p.chA.id}/threads`, { title: 'Ben after leaving', content: 'x' });
  p.arm = true;
  await p.cycle();
  assert.equal(writes.filter((w) => w.endsWith(' as ben')).length, 0, writes.join('\n'));
  run(p.a.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
  await p.cycle();
  const sent = one<any>(p.b.db, "SELECT creator, content FROM threads WHERE title = 'Ben after leaving'");
  assert.equal(sent?.creator, p.B.user.id, 'sent through the sync account once the connection is gone');
  p.cleanup();
});

test('m11-6b. disconnecting drops the connection before Twist is asked to revoke it', async () => {
  const writes: string[] = [];
  let p: any;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (p?.arm && path.endsWith('/oauth/revoke')) {
        p.arm = false;
        await p.cycle();
      }
      if (!isGet(init)) writes.push(path + (authOf(init) === 'Bearer ' + p?.benToken ? ' as ben' : ''));
      return send();
    },
  });
  tx(p.a.db, () => updateSync(p.a.db, p.ws, { client_id: 'client', client_secret_enc: seal({ secretKey: 'test-secret' }, 'secret') }));
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  await p.benA.client.post(`/channels/${p.chA.id}/threads`, { title: 'Ben leaving', content: 'x' });
  p.arm = true;
  assert.equal((await p.benA.client.req('DELETE', `/workspaces/${p.ws}/sync/twist/me`)).status, 200);
  assert.ok(writes.some((w) => w.includes('/oauth/revoke')), writes.join('\n'));
  assert.equal(writes.filter((w) => w.endsWith(' as ben')).length, 0, writes.join('\n'));
  p.cleanup();
});

test('m11-7. an old state retry does not bring back a done value a newer change replaced', async () => {
  const p: any = await syncPair();
  const tw = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Fields', content: 'x' }, p.benToken)).json.id;
  await p.twist('comments/add', { thread_id: tw, content: 'one' }, p.benToken);
  await p.cycle();
  const t = localOf(p, 'thread', tw);
  const last = one<any>(p.a.db, 'SELECT last_obj_index FROM threads WHERE id = ?', t).last_obj_index;
  const row = (status: string, payload: object, attempts = 0) => run(p.a.db,
    "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, user_id, payload, status, attempts, next_at, created_at) VALUES (?, 'thread_state', ?, 'set', ?, ?, ?, ?, 0, ?)",
    p.ws, t, p.A.user.id, JSON.stringify(payload), status, attempts, now());
  tx(p.a.db, () => {
    row('pending', { read: true, objIndex: last, done: true }, 1);
    row('done', { done: false });
    row('pending', { read: true, objIndex: last });
  });
  await p.cycle();
  const state = one<any>(p.b.db, 'SELECT last_read_obj_index, done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', tw, p.B.user.id);
  assert.equal(state?.done ?? 0, 0, JSON.stringify(state));
  assert.ok(state && state.last_read_obj_index >= 1, JSON.stringify(state));
  p.cleanup();
});

test('m11-8. a read whose Twist position is not known yet waits and is sent once it is', async () => {
  const p: any = await syncPair();
  const tw = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Imported reads', content: 'x' }, p.benToken)).json.id;
  await p.twist('comments/add', { thread_id: tw, content: 'one' }, p.benToken);
  await p.twist('comments/add', { thread_id: tw, content: 'two' }, p.benToken);
  await p.cycle();
  const t = localOf(p, 'thread', tw);
  run(p.a.db, "UPDATE import_id_map SET remote_index = NULL WHERE kind = 'comment'");
  const last = one<any>(p.a.db, 'SELECT last_obj_index FROM threads WHERE id = ?', t).last_obj_index;
  await p.A.admin.post(`/threads/${t}/read`, { objIndex: last });
  await p.cycle();
  run(p.a.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
  await p.cycle();
  const state = one<any>(p.b.db, 'SELECT last_read_obj_index FROM thread_user_state WHERE thread_id = ? AND user_id = ?', tw, p.B.user.id);
  assert.ok(state && state.last_read_obj_index >= 2, JSON.stringify(state));
  p.cleanup();
});

test('m11-9. a thread in an allowlisted channel arrives even when more Twist threads share its second than a page holds', async () => {
  const p: any = await syncPair();
  const ts = now() + 30;
  const keep = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Tied in scope', content: 'x' })).json.id;
  const misc = one<any>(p.b.db, "SELECT id, workspace_id FROM channels WHERE name = 'misc'");
  tx(p.b.db, () => {
    for (let i = 0; i < 600; i++) {
      run(p.b.db, 'INSERT INTO threads (workspace_id, channel_id, creator, title, content, posted_at, last_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        misc.workspace_id, misc.id, p.B.user.id, 'bulk ' + i, 'x', ts, ts);
    }
    run(p.b.db, 'UPDATE threads SET posted_at = ?, last_updated_at = ? WHERE id = ?', ts, ts, keep);
  });
  await p.cycle();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM threads WHERE title = 'Tied in scope'"), 1);
  p.cleanup();
});

test('m11-10. a webhook subscription that finishes after sync was turned off is removed', async () => {
  const seq: string[] = [];
  let p: any;
  p = await syncPair({
    publicUrl: 'https://hidoki.example.com',
    hook: async (path, init, send) => {
      if (path.endsWith('/hooks/subscribe') || path.endsWith('/hooks/unsubscribe')) seq.push(path.split('/').pop() + ' ' + JSON.parse(String(init?.body)).target_url);
      if (p?.arm && path.endsWith('/hooks/subscribe')) {
        p.arm = false;
        await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/disable`);
      }
      return send();
    },
  });
  await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/disable`);
  p.arm = true;
  await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/enable`);
  const row = one<any>(p.a.db, 'SELECT enabled, hooks_subscribed FROM twist_sync');
  assert.equal(row.enabled, 0);
  assert.equal(row.hooks_subscribed, 0);
  const url = seq.find((s) => s.startsWith('subscribe'))!.split(' ')[1];
  const lastSub = seq.map((s, i) => [s, i] as const).filter(([s]) => s === 'subscribe ' + url).pop()![1];
  assert.ok(seq.slice(lastSub).includes('unsubscribe ' + url), seq.join('\n'));
  p.cleanup();
});
