import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run, tx } from '../../db/db.ts';
import { LEGACY_PRODUCT_NAME } from '../../legacy.ts';
import { makeTestApp } from '../../testing.ts';
import { fromTwistContent, localHash, remoteHash, stripPrefix, toTwistContent, withPrefix } from './content.ts';
import { asSync, enqueueTwist } from './outbox.ts';
import { open, seal } from './secrets.ts';
import { ensureSyncRow, putMap, updateSync } from './store.ts';
import { syncPair } from './testkit.ts';

const count = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;

test('content: mentions and app links map both ways through the id map', () => {
  const t = makeTestApp();
  tx(t.db, () => {
    t.db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (5, 'Acme', 0)");
    putMap(t.db, 5, 'user', 900, 7);
    putMap(t.db, 5, 'group', 901, 3);
    putMap(t.db, 5, 'channel', 902, 11);
    putMap(t.db, 5, 'thread', 903, 12);
    putMap(t.db, 5, 'comment', 904, 13);
  });
  const link = { db: t.db, workspaceId: 5, twistWorkspaceId: 77, publicUrl: 'https://chat.example.com' };
  const local = 'Hi [Ann](mention://user/7) and [Team](mention://group/3), [Zoe](mention://user/99) see [this](/w/5/ch/11/t/12#c13) or https://chat.example.com/w/5/ch/11';
  const out = toTwistContent(link, local);
  assert.equal(out, 'Hi [Ann](twist-mention://900) and [Team](twist-group-mention://901), Zoe see [this](https://twist.com/a/77/ch/902/t/903/c/904) or https://twist.com/a/77/ch/902');
  const back = fromTwistContent(link, out);
  assert.match(back, /\[Ann\]\(mention:\/\/user\/7\)/);
  assert.match(back, /\[Team\]\(mention:\/\/group\/3\)/);
  const inert = '\\[Ann\\](mention://user/7) `[Ann](mention://user/7)`';
  assert.equal(toTwistContent(link, inert), inert, 'escaped text and code stay text on Twist');
  assert.equal(toTwistContent(link, '[Ann \\[ops\\]](mention://user/7)'), '[Ann \\[ops\\]](twist-mention://900)');
  assert.match(back, /\[this\]\(\/w\/5\/ch\/11\/t\/12#c13\)/);
  assert.equal(toTwistContent(link, 'see [x](/w/5/ch/404)'), 'see [x](https://chat.example.com/w/5/ch/404)');
  assert.equal(stripPrefix('Ann via Hidoki:', withPrefix('Ann via Hidoki:', 'hello')), 'hello');
  assert.equal(stripPrefix('Ann via Hidoki:', 'hello'), 'hello');
  assert.equal(stripPrefix('Ann via Hidoki:', withPrefix(`Ann via ${LEGACY_PRODUCT_NAME}:`, 'hello')), 'hello', 'the pre-rename prefix is still stripped');
  assert.notEqual(remoteHash({ content: 'a', attachments: [] }), remoteHash({ content: 'b', attachments: [] }));
  assert.equal(localHash({ content: 'a', attachments: '[]', deleted: 0 }).split(':')[1], remoteHash({ content: 'zz', attachments: [] }).split(':')[1]);
  t.cleanup();
});

test('tokens are sealed at rest, need HIDOKI_SECRET_KEY, and open with the previous key during rotation', () => {
  const sealed = seal({ secretKey: 'k1' }, 'secret-token-value');
  assert.ok(!sealed.includes('secret-token-value'));
  assert.equal(open({ secretKey: 'k1' }, sealed), 'secret-token-value');
  assert.equal(open({ secretKey: 'k2' }, sealed), null);
  assert.equal(open({ secretKey: 'k2', secretKeyPrevious: 'k1' }, sealed), 'secret-token-value');
  assert.throws(() => seal({ secretKey: null }, 'abc'), /HIDOKI_SECRET_KEY/);
});

test('a cycle re-seals saved tokens with the new key once HIDOKI_SECRET_KEY is rotated', async () => {
  const p = await syncPair();
  const before = one<any>(p.a.db, 'SELECT sync_token_enc FROM twist_sync').sync_token_enc;
  p.a.deps.config.secretKeyPrevious = 'test-secret';
  p.a.deps.config.secretKey = 'rotated-secret';
  const r = await p.cycle();
  assert.equal(r.ok, true, r.error ?? '');
  const { workspace_id: ws, sync_token_enc: after } = one<any>(p.a.db, 'SELECT workspace_id, sync_token_enc FROM twist_sync');
  assert.notEqual(after, before);
  assert.equal(open({ secretKey: 'rotated-secret' }, after, `twist_sync:sync_token:${ws}`), p.B.token);
  p.cleanup();
});

test('outbox: nothing is queued while sync is off or while applying Twist changes; edits coalesce; unsent creates cancel with deletes', () => {
  const t = makeTestApp();
  t.db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Acme', 0)");
  t.db.exec("INSERT INTO channels (id, workspace_id, name, created_at) VALUES (1, 1, 'general', 0)");
  t.db.exec("INSERT INTO threads (id, workspace_id, channel_id, posted_at, last_updated_at) VALUES (1, 1, 1, 0, 0), (4, 1, 1, 0, 0)");
  t.db.exec("INSERT INTO comments (id, thread_id, channel_id, workspace_id, obj_index, posted_at) VALUES (2, 1, 1, 1, 1, 0), (3, 1, 1, 1, 2, 0)");
  const rows = () => count(t.db, "SELECT count(*) AS n FROM twist_outbox WHERE status = 'pending'");
  tx(t.db, () => enqueueTwist(t.db, 1, { kind: 'thread', localId: 1, op: 'create' }));
  assert.equal(rows(), 0);
  tx(t.db, () => {
    ensureSyncRow(t.db, 1);
    updateSync(t.db, 1, { enabled: 1 });
  });
  tx(t.db, () => enqueueTwist(t.db, 1, { kind: 'comment', localId: 2, op: 'update' }));
  assert.equal(rows(), 0, 'queued for a channel outside the allowlist');
  t.db.exec('INSERT INTO twist_sync_channels (workspace_id, channel_id, added_at) VALUES (1, 1, 0)');
  tx(t.db, () => asSync(() => enqueueTwist(t.db, 1, { kind: 'thread', localId: 1, op: 'create' })));
  assert.equal(rows(), 0);
  tx(t.db, () => {
    enqueueTwist(t.db, 1, { kind: 'comment', localId: 2, op: 'update' });
    enqueueTwist(t.db, 1, { kind: 'comment', localId: 2, op: 'update' });
  });
  assert.equal(rows(), 1);
  tx(t.db, () => {
    enqueueTwist(t.db, 1, { kind: 'comment', localId: 3, op: 'create' });
    enqueueTwist(t.db, 1, { kind: 'comment', localId: 3, op: 'delete' });
  });
  assert.equal(count(t.db, "SELECT count(*) AS n FROM twist_outbox WHERE local_id = 3 AND status = 'pending'"), 0);
  tx(t.db, () => {
    enqueueTwist(t.db, 1, { kind: 'reaction', localId: 4, op: 'add', userId: 1, payload: { targetType: 'thread', emoji: '👍' } });
    enqueueTwist(t.db, 1, { kind: 'reaction', localId: 4, op: 'remove', userId: 1, payload: { targetType: 'thread', emoji: '👍' } });
  });
  assert.equal(count(t.db, "SELECT count(*) AS n FROM twist_outbox WHERE kind = 'reaction' AND status = 'pending'"), 0);
  t.cleanup();
});

test('Hidoki to Twist and back: fallback prefix for unconnected authors, no echo, no duplicates over repeated cycles', async () => {
  const p = await syncPair();
  const thread = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Plan', content: 'Hi [Ben](mention://user/' + p.benA.user.id + ')' })).json.thread;
  const comment = (await p.benA.client.post(`/threads/${thread.id}/comments`, { content: 'Sounds good' })).json.comment;
  const r = await p.cycle();
  assert.equal(r.ok, true, r.error ?? '');
  const tThread = one<any>(p.b.db, "SELECT * FROM threads WHERE title = 'Plan'");
  assert.equal(tThread.creator, p.B.user.id);
  assert.equal(tThread.content, 'Hi [Ben](mention://user/' + p.benB.user.id + ')');
  const tComments = all<any>(p.b.db, 'SELECT * FROM comments WHERE thread_id = ? AND deleted = 0', tThread.id);
  assert.deepEqual(tComments.map((c) => c.content), ['ben via Hidoki: Sounds good']);
  for (let i = 0; i < 4; i++) assert.equal((await p.cycle()).ok, true);
  assert.equal(count(p.a.db, 'SELECT count(*) AS n FROM threads WHERE deleted = 0'), 1);
  assert.equal(count(p.a.db, 'SELECT count(*) AS n FROM comments WHERE deleted = 0'), 1);
  assert.equal(one<any>(p.a.db, 'SELECT content FROM comments WHERE id = ?', comment.id).content, 'Sounds good');
  assert.equal(count(p.b.db, "SELECT count(*) AS n FROM threads WHERE title = 'Plan'"), 1);
  assert.equal(count(p.b.db, 'SELECT count(*) AS n FROM comments WHERE thread_id = ?', tThread.id), 1);
  p.cleanup();
});

test('Twist to Hidoki: new threads, comments and mentions arrive with local ids and notify', async () => {
  const p = await syncPair();
  const twist = async (path: string, body: object, token = p.B.token) => (await p.b.app.request('/api/v3/' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json() as Promise<any>;
  const t = await twist('threads/add', { channel_id: p.chB.id, title: 'From Twist', content: 'cc [Ben](twist-mention://' + p.benB.user.id + ')' });
  await twist('comments/add', { thread_id: t.id, content: 'second' }, p.benToken);
  const r = await p.cycle();
  assert.equal(r.ok, true, r.error ?? '');
  const local = one<any>(p.a.db, "SELECT * FROM threads WHERE title = 'From Twist'");
  assert.equal(local.channel_id, p.chA.id);
  assert.equal(local.creator, p.A.user.id);
  assert.equal(local.content, 'cc [Ben](mention://user/' + p.benA.user.id + ')');
  const comments = all<any>(p.a.db, 'SELECT * FROM comments WHERE thread_id = ?', local.id);
  assert.deepEqual(comments.map((c) => [c.creator, c.content, c.obj_index]), [[p.benA.user.id, 'second', 1]]);
  assert.equal(count(p.a.db, "SELECT count(*) AS n FROM mentions WHERE user_id = ? AND target_type = 'thread'", p.benA.user.id), 1);
  assert.equal(count(p.a.db, "SELECT count(*) AS n FROM twist_outbox WHERE status != 'superseded'"), 0);
  for (let i = 0; i < 3; i++) await p.cycle();
  assert.equal(count(p.a.db, "SELECT count(*) AS n FROM threads WHERE title = 'From Twist'"), 1);
  assert.equal(count(p.a.db, 'SELECT count(*) AS n FROM comments WHERE thread_id = ?', local.id), 1);
  p.cleanup();
});

test('a create that times out after Twist accepted it is held for review and never posted twice', async () => {
  let dropped = 0;
  const p = await syncPair({
    hook: async (path, _init, send) => {
      const res = await send();
      if (path.endsWith('/comments/add') && dropped === 0) {
        dropped++;
        throw new DOMException('The operation timed out.', 'TimeoutError');
      }
      return res;
    },
  });
  const thread = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread;
  const comment = (await p.A.admin.post(`/threads/${thread.id}/comments`, { content: 'only once' })).json.comment;
  for (let i = 0; i < 4; i++) await p.cycle();
  assert.equal(dropped, 1);
  assert.equal(count(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'only once'"), 1);
  assert.equal(count(p.a.db, "SELECT count(*) AS n FROM comments WHERE content = 'only once'"), 1);
  assert.equal(one<any>(p.a.db, "SELECT status FROM twist_outbox WHERE kind = 'comment' AND local_id = ?", comment.id).status, 'quarantined');
  p.cleanup();
});

test('conflicts: last writer wins by edit time, deletes win over edits, and every conflict is logged', async () => {
  const p = await syncPair();
  const thread = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'C', content: 'base' })).json.thread;
  const c1 = (await p.A.admin.post(`/threads/${thread.id}/comments`, { content: 'one' })).json.comment;
  const c2 = (await p.A.admin.post(`/threads/${thread.id}/comments`, { content: 'two' })).json.comment;
  await p.cycle();
  const remote = (local: number) => one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'comment' AND local_id = ?", local).source_id;
  const r1 = remote(c1.id);
  const r2 = remote(c2.id);

  await p.A.admin.patch(`/comments/${c1.id}`, { content: 'one (here, older)' });
  run(p.a.db, 'UPDATE comments SET last_edited_at = ? WHERE id = ?', now() - 100, c1.id);
  run(p.b.db, "UPDATE comments SET content = 'one (twist, newer)', last_edited_at = ? WHERE id = ?", now() + 50, r1);
  await p.A.admin.patch(`/comments/${c2.id}`, { content: 'two (here, newer)' });
  run(p.a.db, 'UPDATE comments SET last_edited_at = ? WHERE id = ?', now() + 100, c2.id);
  run(p.b.db, "UPDATE comments SET content = 'two (twist, older)', last_edited_at = ? WHERE id = ?", now() - 100, r2);
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = (SELECT thread_id FROM comments WHERE id = ?)', now() + 1, r1);
  await p.cycle();
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT content FROM comments WHERE id = ?', c1.id).content, 'one (twist, newer)');
  assert.equal(one<any>(p.b.db, 'SELECT content FROM comments WHERE id = ?', r1).content, 'one (twist, newer)');
  assert.equal(one<any>(p.a.db, 'SELECT content FROM comments WHERE id = ?', c2.id).content, 'two (here, newer)');
  assert.equal(one<any>(p.b.db, 'SELECT content FROM comments WHERE id = ?', r2).content, 'two (here, newer)');
  const conflicts = all<any>(p.a.db, "SELECT level, message FROM twist_sync_log ORDER BY id").map((r) => r.level + ' ' + r.message);
  const outbox = all<any>(p.a.db, 'SELECT kind, local_id, op, status, error FROM twist_outbox').map((r) => ({ ...r }));
  assert.equal(conflicts.filter((x) => x.startsWith('conflict')).length, 2, JSON.stringify({ conflicts, outbox }));

  await p.A.admin.patch(`/comments/${c2.id}`, { content: 'edited here' });
  await p.b.app.request('/api/v3/comments/remove', {
    method: 'POST', headers: { authorization: 'Bearer ' + p.B.token, 'content-type': 'application/json' }, body: JSON.stringify({ id: r2 }),
  });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = (SELECT thread_id FROM comments WHERE id = ?)', now() + 2, r2);
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM comments WHERE id = ?', c2.id).deleted, 1);
  assert.equal(one<any>(p.b.db, 'SELECT deleted FROM comments WHERE id = ?', r2).deleted, 1);

  run(p.b.db, "UPDATE comments SET content = 'edited in twist', last_edited_at = ? WHERE id = ?", now() + 60, r1);
  await p.A.admin.del(`/comments/${c1.id}`);
  await p.cycle();
  assert.equal(one<any>(p.b.db, 'SELECT deleted FROM comments WHERE id = ?', r1).deleted, 1);
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM comments WHERE id = ?', c1.id).deleted, 1);
  p.cleanup();
});

test('reactions merge both ways without flapping; connected users act as themselves', async () => {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const thread = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'R', content: 'react' })).json.thread;
  await p.benA.client.post('/reactions', { targetType: 'thread', targetId: thread.id, emoji: '🎉' });
  await p.cycle();
  const twistId = one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'thread' AND local_id = ?", thread.id).source_id;
  assert.deepEqual(all<any>(p.b.db, "SELECT user_id, emoji FROM reactions WHERE target_type = 'thread' AND target_id = ?", twistId).map((r) => ({ ...r })), [{ user_id: p.benB.user.id, emoji: '🎉' }]);
  await p.b.app.request('/api/v3/reactions/add', {
    method: 'POST', headers: { authorization: 'Bearer ' + p.B.token, 'content-type': 'application/json' },
    body: JSON.stringify({ thread_id: twistId, reaction: '👍' }),
  });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 1, twistId);
  for (let i = 0; i < 3; i++) await p.cycle();
  const local = all<any>(p.a.db, "SELECT user_id, emoji FROM reactions WHERE target_type = 'thread' AND target_id = ? ORDER BY user_id", thread.id).map((r) => ({ ...r }));
  assert.deepEqual(local, [{ user_id: p.A.user.id, emoji: '👍' }, { user_id: p.benA.user.id, emoji: '🎉' }].sort((x, y) => x.user_id - y.user_id));
  await p.benA.client.del('/reactions', { targetType: 'thread', targetId: thread.id, emoji: '🎉' });
  for (let i = 0; i < 2; i++) await p.cycle();
  assert.equal(count(p.b.db, "SELECT count(*) AS n FROM reactions WHERE target_id = ? AND emoji = '🎉'", twistId), 0);
  assert.equal(count(p.a.db, "SELECT count(*) AS n FROM reactions WHERE target_id = ? AND emoji = '🎉'", thread.id), 0);
  const tc = (await p.benA.client.post(`/threads/${thread.id}/comments`, { content: 'as myself' })).json.comment;
  await p.cycle();
  assert.equal(one<any>(p.b.db, "SELECT creator, content FROM comments WHERE content = 'as myself'").creator, p.benB.user.id);
  assert.ok(tc.id);
  p.cleanup();
});

test('admin routes hide secrets, verify the token, and the hook endpoint is public but secret-gated', async () => {
  const p = await syncPair();
  const res = await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { syncToken: p.B.token, clientId: 'cid', clientSecret: 'csecret' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const text = JSON.stringify(res.json);
  assert.ok(!text.includes(p.B.token) && !text.includes('csecret'));
  assert.equal(res.json.settings.hasSyncToken, true);
  assert.equal((await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { syncToken: 'wrong' })).status, 400);
  assert.equal((await p.benA.client.get(`/workspaces/${p.ws}/sync/twist`)).status, 403);
  const hook = (secret: string) => p.a.app.request('/api/v1/sync/twist/hook/' + secret, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 5, thread_id: 9, content: 'x' }),
  });
  assert.equal((await hook('h'.repeat(32))).status, 200);
  assert.equal((await hook('nope'.repeat(8))).status, 404);
  assert.ok(p.engine.dirtySet(p.ws).threads.has(9));
  await p.engine.stop();
  p.engine.start();
  const run1 = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/run`);
  assert.equal(run1.status, 200);
  assert.equal(run1.json.cycle.ok, true);
  const log = await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/log`);
  assert.ok(Array.isArray(log.json.entries));
  await p.engine.stop();
  p.cleanup();
});

test('connect Twist: OAuth state is single-use and the Twist account must map to the caller', async () => {
  const p = await syncPair();
  await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { clientId: 'cid', clientSecret: 'csecret' });
  const tokens: Record<string, string> = { good: p.benToken, other: p.B.token };
  p.engine.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host !== 'twist.test') throw new Error('network blocked');
    if (url.pathname === '/oauth/access_token') {
      const code = JSON.parse(String(init?.body)).code;
      return new Response(JSON.stringify({ access_token: tokens[code] }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/oauth/revoke') return new Response('{}');
    return p.b.app.request(url.pathname + url.search, init);
  }) as typeof fetch;
  const start = await p.benA.client.post(`/workspaces/${p.ws}/sync/twist/connect`);
  assert.equal(start.status, 200);
  const state = new URL(start.json.url).searchParams.get('state')!;
  assert.match(start.json.url, /^http:\/\/twist\.test\/oauth\/authorize\?/);
  assert.equal((await p.A.admin.get('/sync/twist/oauth/callback?code=good&state=' + state)).status, 403);
  const again = await p.benA.client.post(`/workspaces/${p.ws}/sync/twist/connect`);
  const s2 = new URL(again.json.url).searchParams.get('state')!;
  const ok = await p.benA.client.get('/sync/twist/oauth/callback?code=good&state=' + s2);
  assert.equal(ok.status, 302);
  assert.match(ok.res.headers.get('location')!, /connected=1/);
  assert.equal((await p.benA.client.get('/sync/twist/oauth/callback?code=good&state=' + s2)).status, 400);
  const me = await p.benA.client.get(`/workspaces/${p.ws}/sync/twist/me`);
  assert.equal(me.json.connected, true);
  assert.equal(me.json.twistUserId, p.benB.user.id);
  const stored = one<any>(p.a.db, 'SELECT access_token_enc FROM twist_user_tokens WHERE user_id = ?', p.benA.user.id).access_token_enc;
  assert.ok(!stored.includes(p.benToken));
  const s3 = new URL((await p.benA.client.post(`/workspaces/${p.ws}/sync/twist/connect`)).json.url).searchParams.get('state')!;
  const mismatch = await p.benA.client.get('/sync/twist/oauth/callback?code=other&state=' + s3);
  assert.match(mismatch.res.headers.get('location')!, /error=account_mismatch/);
  assert.equal((await p.benA.client.del(`/workspaces/${p.ws}/sync/twist/me`)).status, 200);
  assert.equal(count(p.a.db, 'SELECT count(*) AS n FROM twist_user_tokens'), 0);
  p.cleanup();
});
