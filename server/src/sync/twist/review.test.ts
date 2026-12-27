import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run, tx } from '../../db/db.ts';
import { makeTestApp } from '../../testing.ts';
import { closeSendWindow, routeFetch, syncPair } from './testkit.ts';
import { putMap, updateSync } from './store.ts';

const n = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const outbox = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT * FROM twist_outbox WHERE kind = ? AND local_id = ? ORDER BY id DESC', kind, local);
const logs = (p: any) => all<any>(p.a.db, 'SELECT level, message FROM twist_sync_log ORDER BY id').map((r) => r.level + ': ' + r.message);

test('1. outbound posts pause when the Twist audience is wider than the local one', async () => {
  const p = await syncPair();
  const wide = await p.pairChannels('secret', { public: false, userIds: [p.benA.user.id] }, { public: true, userIds: [p.benB.user.id] });
  const extra = await p.pairChannels('team', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id, p.catB.user.id] });
  const ok = await p.pairChannels('pair', { public: false, userIds: [p.benA.user.id] }, { public: false, userIds: [p.benB.user.id] });
  const t1 = (await p.A.admin.post(`/channels/${wide.la.id}/threads`, { title: 'Confidential', content: 'do not leak' })).json.thread;
  const t2 = (await p.A.admin.post(`/channels/${extra.la.id}/threads`, { title: 'Also private', content: 'members differ' })).json.thread;
  const t3 = (await p.A.admin.post(`/channels/${ok.la.id}/threads`, { title: 'Fine', content: 'same people' })).json.thread;
  const conv = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id] })).json.conversation;
  const dmB = await p.twist('conversations/get_or_create', { workspace_id: p.B.workspace.id, user_ids: [p.benB.user.id, p.catB.user.id] });
  tx(p.a.db, () => putMap(p.a.db, p.ws, 'conversation', dmB.json.id, conv.id));
  const m = (await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'dm text' })).json.message;
  const r = await p.cycle();
  assert.equal(r.ok, true, r.error ?? '');
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title IN ('Confidential', 'Also private')"), 0);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'dm text'"), 0);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Fine'"), 1);
  for (const [kind, id] of [['thread', t1.id], ['thread', t2.id], ['message', m.id]] as const) assert.equal(outbox(p, kind, id).status, 'paused');
  const view = await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`);
  assert.equal(view.json.status.pausedMappings.length, 3);
  assert.ok(t3.id);
  p.cleanup();
});

test('2. a moved thread stops syncing until the destination passes the audience check, then moves in Twist', async () => {
  const p = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Moving', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  const bad = await p.pairChannels('private-bad', { public: false, userIds: [] }, { public: true, userIds: [] });
  assert.equal((await p.A.admin.post(`/threads/${t.id}/move`, { channelId: bad.la.id })).status, 200);
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'private reply' });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'private reply'"), 0);
  assert.equal(one<any>(p.b.db, 'SELECT channel_id FROM threads WHERE id = ?', tw).channel_id, p.chB.id);
  assert.equal(one<any>(p.a.db, 'SELECT channel_id FROM threads WHERE id = ?', t.id).channel_id, bad.la.id);

  const good = await p.pairChannels('private-good', { public: false, userIds: [] }, { public: false, userIds: [] });
  await p.A.admin.post(`/threads/${t.id}/move`, { channelId: good.la.id });
  await p.cycle();
  await p.cycle();
  assert.equal(one<any>(p.b.db, 'SELECT channel_id FROM threads WHERE id = ?', tw).channel_id, good.rb.id);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'private reply'"), 1);
  p.cleanup();
});

test('3. an ambiguous create is quarantined, never auto-bound, and an admin can bind it to the right post', async () => {
  let mode: 'after' | 'before' | null = null;
  const p = await syncPair({
    hook: async (path, _init, send) => {
      if (path.endsWith('/comments/add') && mode === 'before') {
        mode = null;
        throw new DOMException('timed out', 'TimeoutError');
      }
      const res = await send();
      if (path.endsWith('/comments/add') && mode === 'after') {
        mode = null;
        throw new DOMException('timed out', 'TimeoutError');
      }
      return res;
    },
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Q', content: 'x' })).json.thread;
  const warm = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'warm up' })).json.comment;
  await p.cycle();
  mode = 'after';
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'only once' })).json.comment;
  await p.cycle();
  run(p.a.db, "UPDATE twist_outbox SET sent_at = sent_at - 600, next_at = 0 WHERE kind = 'comment'");
  const tw = remoteOf(p, 'thread', t.id);
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
  for (let i = 0; i < 3; i++) await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'only once'"), 1);
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM comments WHERE content = 'only once'"), 1);
  assert.equal(outbox(p, 'comment', c.id).status, 'quarantined');
  const q = await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/quarantine`);
  assert.equal(q.json.items.length, 1);
  const candidate = one<any>(p.b.db, "SELECT id FROM comments WHERE content = 'only once'").id;
  assert.deepEqual(q.json.items[0].candidates.map((c: any) => c.id), [candidate]);
  const taken = remoteOf(p, 'comment', warm.id);
  closeSendWindow(p.a.db, p.b.db);
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${q.json.items[0].id}`, { action: 'bind', twistId: taken })).status, 409);
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${q.json.items[0].id}`, { action: 'bind', twistId: candidate })).status, 200);
  assert.equal(remoteOf(p, 'comment', c.id), candidate);

  await p.twist('comments/add', { thread_id: tw, content: 'same words' });
  run(p.b.db, "UPDATE comments SET posted_at = posted_at - 120 WHERE content = 'same words'");
  await p.cycle();
  mode = 'before';
  const c2 = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'same words' })).json.comment;
  await p.cycle();
  run(p.a.db, "UPDATE twist_outbox SET sent_at = sent_at - 600, next_at = 0 WHERE kind = 'comment'");
  await p.cycle();
  assert.notEqual(remoteOf(p, 'comment', c2.id), one<any>(p.b.db, "SELECT id FROM comments WHERE content = 'same words'").id);
  assert.equal(outbox(p, 'comment', c2.id).status, 'quarantined');
  p.cleanup();
});

test('4. two local conversations never share one Twist conversation', async () => {
  const p = await syncPair();
  const c1 = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id], title: 'One' })).json.conversation;
  const c2 = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id], title: 'Two' })).json.conversation;
  assert.notEqual(c1.id, c2.id);
  await p.A.admin.post(`/conversations/${c1.id}/messages`, { content: 'to one' });
  const m2 = (await p.A.admin.post(`/conversations/${c2.id}/messages`, { content: 'to two' })).json.message;
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'to one'"), 1);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'to two'"), 0);
  assert.notEqual(outbox(p, 'message', m2.id).status, 'done');
  assert.equal(remoteOf(p, 'message', m2.id), undefined);
  p.cleanup();
});

test('5. remote deletes and edits run as the initiating user, or not at all', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Mod', content: 'x' })).json.thread;
  const bc = (await p.benA.client.post(`/threads/${t.id}/comments`, { content: 'ben wrote this' })).json.comment;
  const cc = (await p.catA.client.post(`/threads/${t.id}/comments`, { content: 'cat wrote this' })).json.comment;
  await p.cycle();
  const bTwist = remoteOf(p, 'comment', bc.id);
  const cTwist = remoteOf(p, 'comment', cc.id);
  assert.ok(bTwist && cTwist);
  assert.equal((await p.catA.client.del(`/comments/${bc.id}`)).status, 200);
  await p.catA.client.patch(`/comments/${cc.id}`, { content: 'cat edited' });
  await p.cycle();
  assert.equal(one<any>(p.b.db, 'SELECT deleted FROM comments WHERE id = ?', bTwist).deleted, 0);
  assert.match(one<any>(p.b.db, 'SELECT content FROM comments WHERE id = ?', cTwist).content, /cat wrote this$/);
  assert.ok(logs(p).some((l) => /hasn't connected Twist/.test(l)), logs(p).join('\n'));
  p.cleanup();
});

test('6. a send stranded by a crash is recovered from its expired lease into quarantine and shows in health', async () => {
  const p = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Crash', content: 'x' })).json.thread;
  await p.cycle();
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'stranded' })).json.comment;
  run(p.a.db, "UPDATE twist_outbox SET status = 'sending', sent_at = ?, lease_until = ? WHERE kind = 'comment' AND local_id = ?", now() - 300, now() - 10, c.id);
  const ob = one<any>(p.a.db, "SELECT id FROM twist_outbox WHERE kind = 'comment' AND local_id = ?", c.id).id;
  run(p.a.db, "INSERT INTO twist_sends (workspace_id, outbox_id, correlation, kind, local_id, endpoint, container_id, actor_twist_id, content, status, created_at) VALUES (?, ?, 'crash-1', 'comment', ?, 'comments/add', 1, ?, 'stranded', 'attempting', ?)", p.ws, ob, c.id, p.B.user.id, now() - 300);
  let view = await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`);
  assert.equal(view.json.status.stuckOutbox, 1);
  await p.cycle();
  assert.equal(outbox(p, 'comment', c.id).status, 'quarantined');
  view = await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`);
  assert.equal(view.json.status.quarantined, 1);
  assert.equal(view.json.status.stuckOutbox, 0);
  p.cleanup();
});

test('7. disabling fences writes already in flight; changes made while off are sent after re-enabling', async () => {
  let writes = 0;
  let disable: (() => Promise<unknown>) | null = null;
  const p = await syncPair({
    hook: async (path, init, send) => {
      if ((init?.method ?? 'GET') === 'POST' && path.endsWith('/comments/add')) {
        writes++;
        if (disable) {
          const d = disable;
          disable = null;
          await d();
        }
      }
      return send();
    },
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Fence', content: 'x' })).json.thread;
  const u = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Doomed', content: 'x' })).json.thread;
  await p.cycle();
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'first' });
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'second' });
  disable = () => p.A.admin.post(`/workspaces/${p.ws}/sync/twist/disable`);
  await p.cycle();
  assert.equal(writes, 1);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'second'"), 0);
  const oldSecret = one<any>(p.a.db, 'SELECT hook_secret FROM twist_sync').hook_secret;
  await p.A.admin.del(`/threads/${u.id}`);
  assert.equal(outbox(p, 'thread', u.id).status, 'paused');
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/enable`)).status, 200);
  assert.notEqual(one<any>(p.a.db, 'SELECT hook_secret FROM twist_sync').hook_secret, oldSecret);
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'second'"), 1);
  assert.equal(one<any>(p.b.db, 'SELECT deleted FROM threads WHERE id = ?', remoteOf(p, 'thread', u.id)).deleted, 1);
  p.cleanup();
});

test('8. one revoked account is isolated, marked for reconnect, and never silently replaced', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Iso', content: 'x' })).json.thread;
  await p.cycle();
  await p.b.app.request('/api/v1/auth/logout', { method: 'POST', headers: { authorization: 'Bearer ' + p.benToken } });
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'admin keeps going' });
  await p.benA.client.post(`/threads/${t.id}/comments`, { content: 'ben is stale' });
  const r = await p.cycle();
  assert.equal(r.ok, true, r.error ?? '');
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'admin keeps going'"), 1);
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content LIKE '%ben is stale%'"), 0);
  assert.equal(one<any>(p.a.db, 'SELECT status FROM twist_user_tokens WHERE user_id = ?', p.benA.user.id).status, 'needs_reauth');
  assert.equal((await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`)).json.status.reauthUsers, 1);
  p.cleanup();
});

test('9. deletions are confirmed by checking mapped ids, also when an outbound edit finds the post gone', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const dm = await p.twist('conversations/get_or_create', { workspace_id: p.B.workspace.id, user_ids: [p.benB.user.id] });
  const msg = await p.twist('conversation_messages/add', { conversation_id: dm.json.id, content: 'soon gone' }, p.benToken);
  await p.cycle();
  const local = one<any>(p.a.db, "SELECT id FROM conversation_messages WHERE content = 'soon gone'").id;
  await p.twist('conversation_messages/remove', { id: msg.json.id }, p.benToken);
  await p.a.app.request('/api/v1/sync/twist/hook/' + 'h'.repeat(32), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: msg.json.id, conversation_id: dm.json.id }) });
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM conversation_messages WHERE id = ?', local).deleted, 1);

  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Gone', content: 'x' })).json.thread;
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'will vanish' })).json.comment;
  await p.cycle();
  run(p.b.db, 'UPDATE comments SET deleted = 1 WHERE id = ?', remoteOf(p, 'comment', c.id));
  await p.A.admin.patch(`/comments/${c.id}`, { content: 'edit after remote delete' });
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM comments WHERE id = ?', c.id).deleted, 1);
  assert.equal(outbox(p, 'comment', c.id).status, 'superseded');
  p.cleanup();
});

test('10. sync cannot be configured or turned on without HIDOKI_SECRET_KEY', async () => {
  const t = makeTestApp();
  const res = await t.client().post('/setup', { setupCode: 'TEST-SETUP-CODE', name: 'Ada', email: 'admin@example.com', password: 'correct horse', workspaceName: 'Acme' });
  const admin = t.client();
  admin.bearer = res.json.token;
  const { twistSync } = await import('./engine.ts');
  twistSync(t.deps).options.fetch = routeFetch({});
  const ws = res.json.workspace.id;
  const put = await admin.put(`/workspaces/${ws}/sync/twist`, { syncToken: 'abc' });
  assert.equal(put.json.error?.code, 'secret_key_required');
  const on = await admin.post(`/workspaces/${ws}/sync/twist/enable`);
  assert.equal(on.json.error?.code, 'secret_key_required');
  t.cleanup();
});

test('11. OAuth state is bound to the session, and membership and sync are rechecked after the code exchange', async () => {
  const p = await syncPair();
  await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { clientId: 'cid', clientSecret: 'csecret' });
  const base = p.engine.options.fetch!;
  p.engine.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/oauth/access_token') return new Response(JSON.stringify({ access_token: p.benToken, refresh_token: 'r1' }), { headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/oauth/revoke') return new Response('{}');
    return base(input, init);
  }) as typeof fetch;
  const state = async () => new URL((await p.benA.client.post(`/workspaces/${p.ws}/sync/twist/connect`)).json.url).searchParams.get('state')!;
  const other = p.a.client();
  await other.post('/auth/login', { email: 'ben@example.com', password: 'password123' });
  const s1 = await state();
  const cross = await other.get('/sync/twist/oauth/callback?code=x&state=' + s1);
  assert.ok(cross.status >= 400 || /error=/.test(cross.res.headers.get('location') ?? ''));
  assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM twist_user_tokens'), 0);
  const s2 = await state();
  tx(p.a.db, () => updateSync(p.a.db, p.ws, { enabled: 0 }));
  const off = await p.benA.client.get('/sync/twist/oauth/callback?code=x&state=' + s2);
  assert.match(off.res.headers.get('location') ?? '', /error=/);
  assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM twist_user_tokens'), 0);
  tx(p.a.db, () => updateSync(p.a.db, p.ws, { enabled: 1 }));
  const s3 = await state();
  run(p.a.db, 'UPDATE workspace_users SET removed = 1 WHERE user_id = ?', p.benA.user.id);
  const gone = await p.benA.client.get('/sync/twist/oauth/callback?code=x&state=' + s3);
  assert.ok(gone.status >= 400 || /error=/.test(gone.res.headers.get('location') ?? ''));
  assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM twist_user_tokens'), 0);
  p.cleanup();
  const q = await syncPair({ publicUrl: 'http://chat.example.com' });
  await q.A.admin.put(`/workspaces/${q.ws}/sync/twist`, { clientId: 'cid', clientSecret: 'csecret' });
  const insecure = await q.benA.client.post(`/workspaces/${q.ws}/sync/twist/connect`);
  assert.equal(insecure.json.error?.code, 'https_required');
  q.cleanup();
});

test('12. webhook hints are checked against the linked workspace and the body size is capped', async () => {
  const p = await syncPair();
  const otherWs = (await p.B.admin.post('/workspaces', { name: 'Elsewhere' })).json.workspace;
  const otherCh = (await p.B.admin.post(`/workspaces/${otherWs.id}/channels`, { name: 'outside' })).json.channel;
  const foreign = (await p.B.admin.post(`/channels/${otherCh.id}/threads`, { title: 'Foreign', content: 'not ours' })).json.thread;
  const hook = (body: string) => p.a.app.request('/api/v1/sync/twist/hook/' + 'h'.repeat(32), { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.equal((await hook(JSON.stringify({ id: foreign.id, channel_id: otherCh.id, title: 'Foreign' }))).status, 200);
  await p.cycle();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM threads WHERE title = 'Foreign'"), 0);
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM channels WHERE name = 'outside'"), 0);
  assert.equal((await hook('x'.repeat(1_100_000))).status, 413);
  p.cleanup();
});

test('13. a 429 sets a shared cooldown for that account and the rest of its writes wait', async () => {
  let posts = 0;
  let limited = false;
  const p = await syncPair({
    hook: async (path, init, send) => {
      if ((init?.method ?? 'GET') === 'POST' && !path.includes('/oauth/')) {
        posts++;
        if (!limited) {
          limited = true;
          return new Response(JSON.stringify({ error: 'rate' }), { status: 429, headers: { 'retry-after': '30', 'content-type': 'application/json' } });
        }
      }
      return send();
    },
  });
  for (const title of ['a', 'b', 'c']) await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title, content: 'x' });
  const started = Date.now();
  await p.cycle();
  assert.ok(Date.now() - started < 5000);
  assert.equal(posts, 1);
  assert.ok(n(p.a.db, 'SELECT count(*) AS n FROM twist_cooldowns WHERE until > ?', now()) === 1);
  run(p.a.db, 'UPDATE twist_cooldowns SET until = 0');
  run(p.a.db, 'UPDATE twist_outbox SET next_at = 0');
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM threads WHERE title IN ('a', 'b', 'c')"), 3);
  p.cleanup();
});
