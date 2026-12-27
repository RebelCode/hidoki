import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hashPassword } from '../../auth/crypto.ts';
import { all, now, one, run, tx, type DB } from '../../db/db.ts';
import { exportWorkspace } from '../../importers/twist/export.ts';
import { loadTwistDump } from '../../importers/twist/load.ts';
import { startServer } from '../../server.ts';
import { Client, TEST_SETUP_CODE, testConfig } from '../../testing.ts';
import { twistSync } from './engine.ts';
import { seal } from './secrets.ts';
import { putMap, updateSync } from './store.ts';
import { closeSendWindow } from './testkit.ts';

type Any = Record<string, any>;
const LOCAL = new Set(['127.0.0.1', 'localhost']);

const localOnly = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (!LOCAL.has(url.hostname)) throw new Error('network blocked: ' + url.hostname);
  return realFetch(input, init);
}) as typeof fetch;
const realFetch = globalThis.fetch;

const http = (port: number) => new Client({ request: (url: string, init?: RequestInit) => realFetch('http://127.0.0.1:' + port + url, init) });

async function v3(port: number, token: string, endpoint: string, body: Any = {}) {
  const res = await realFetch('http://127.0.0.1:' + port + '/api/v3/' + endpoint, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(endpoint + ' failed: ' + JSON.stringify(data));
  return data as Any;
}

async function login(port: number, email: string, password: string) {
  const c = http(port);
  const res = await c.post('/auth/login', { email, password });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  c.bearer = res.json.token;
  return { c, token: res.json.token as string, id: res.json.user.id as number };
}

const count = (db: DB, sql: string, ...p: (string | number)[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;

test('two live instances converge after concurrent activity on both sides, with no duplicates after 10 cycles', { timeout: 120_000 }, async () => {
  globalThis.fetch = localOnly;
  const probe = await fetch('https://example.com/').then(() => 'reached', (e: Error) => e.message);
  assert.match(probe, /network blocked/);
  const dumpDir = mkdtempSync(path.join(tmpdir(), 'sync-e2e-dump-'));
  const B = await startServer({ ...testConfig({ twistCompat: true }), port: 0 }, { hostname: '127.0.0.1' });
  const A = await startServer({ ...testConfig({ secretKey: 'Hn4Rq8VzK2mW7cT1xB5pL9dF3gJ6sY0aEuIoNbMvQl=' }), port: 0 }, { hostname: '127.0.0.1' });
  try {
    const bAdmin = http(B.port);
    const setup = await bAdmin.post('/setup', { setupCode: TEST_SETUP_CODE, name: 'Ada Admin', email: 'admin@example.com', password: 'correct horse', workspaceName: 'Acme' });
    assert.equal(setup.status, 201, JSON.stringify(setup.json));
    bAdmin.bearer = setup.json.token;
    const tAdmin = setup.json.token as string;
    const twistWs = setup.json.workspace.id as number;
    const people: Record<string, { token: string; id: number }> = {};
    for (const name of ['zed', 'ben', 'cat']) {
      const inv = await bAdmin.post(`/workspaces/${twistWs}/invites`, { email: name + '@example.com', role: 'USER' });
      const c = http(B.port);
      const acc = await c.post('/invites/' + inv.json.link.split('/invite/')[1] + '/accept', { name: name[0]!.toUpperCase() + name.slice(1), password: 'password123' });
      assert.equal(acc.status, 200);
      people[name] = await login(B.port, name + '@example.com', 'password123').then((x) => ({ token: x.token, id: x.id }));
    }
    for (const n of ['x1', 'x2', 'x3']) await bAdmin.post(`/workspaces/${twistWs}/channels`, { name: n });
    const general = (await bAdmin.post(`/workspaces/${twistWs}/channels`, { name: 'general', userIds: [people.ben!.id, people.cat!.id] })).json.channel;
    const seeded: Any[] = [];
    for (let i = 0; i < 4; i++) {
      const t = await v3(B.port, tAdmin, 'threads/add', { channel_id: general.id, title: 'Seed ' + i, content: 'hello [Ben](twist-mention://' + people.ben!.id + ')' });
      const c = await v3(B.port, people.ben!.token, 'comments/add', { thread_id: t.id, content: 'ben on seed ' + i });
      const c2 = await v3(B.port, tAdmin, 'comments/add', { thread_id: t.id, content: 'admin on seed ' + i });
      seeded.push({ t, c, c2 });
    }
    const dm = await v3(B.port, tAdmin, 'conversations/get_or_create', { workspace_id: twistWs, user_ids: [people.ben!.id] });
    await v3(B.port, people.ben!.token, 'conversation_messages/add', { conversation_id: dm.id, content: 'hi admin' });
    run(B.db, 'UPDATE threads SET posted_at = posted_at - 50, last_updated_at = last_updated_at - 50');
    run(B.db, 'UPDATE comments SET posted_at = posted_at - 50');
    run(B.db, 'UPDATE conversation_messages SET posted_at = posted_at - 50');
    run(B.db, 'UPDATE conversations SET last_active_at = last_active_at - 50');

    const rewrite = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname !== 'api.twist.com') return localOnly(input, init);
      return realFetch('http://127.0.0.1:' + B.port + url.pathname + url.search, init);
    }) as typeof fetch;
    await exportWorkspace({ token: tAdmin, outDir: dumpDir, fetch: rewrite, workspaceId: twistWs });
    const aAdmin = http(A.port);
    const aSetup = await aAdmin.post('/setup', { setupCode: TEST_SETUP_CODE, name: 'Ada Admin', email: 'admin@example.com', password: 'correct horse', workspaceName: 'Home' });
    assert.equal(aSetup.status, 201);
    aAdmin.bearer = aSetup.json.token;
    const loaded = await loadTwistDump(A.db, { dumpDir, dataDir: A.deps.config.dataDir, publicUrl: A.deps.config.publicUrl, linkExistingUsers: true });
    const ws = loaded.workspaceId;
    assert.equal(loaded.counts.threads.applied, 4);
    assert.equal(count(A.db, "SELECT count(*) AS n FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind IN ('comment', 'message') AND remote_index IS NULL", ws), 0, 'imported comments and messages keep their Twist position');
    assert.equal(count(A.db, "SELECT count(*) AS n FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind IN ('comment', 'message')", ws), 9);
    const pw = await hashPassword('password123');
    run(A.db, "UPDATE users SET email = claim_email, claim_email = NULL, password_hash = ?, pending = 0 WHERE claim_email IN ('ben@example.com', 'cat@example.com')", pw);
    const fBen = await login(A.port, 'ben@example.com', 'password123');
    const fCat = await login(A.port, 'cat@example.com', 'password123');
    const local = (kind: string, sourceId: number) => one<{ local_id: number }>(A.db,
      "SELECT local_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND source_id = ?", ws, kind, sourceId)!.local_id;

    const engine = twistSync(A.deps);
    engine.options.fetch = localOnly;
    engine.options.sweepEvery = 1000;
    tx(A.db, () => {
      run(A.db, 'INSERT OR IGNORE INTO twist_sync (workspace_id, created_at, updated_at) VALUES (?, ?, ?)', ws, now(), now());
      updateSync(A.db, ws, { api_base: 'http://127.0.0.1:' + B.port + '/api/v3/', cycles: 1 });
    });
    const put = await aAdmin.put(`/workspaces/${ws}/sync/twist`, { syncToken: tAdmin });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    assert.equal((await aAdmin.post(`/workspaces/${ws}/sync/twist/enable`)).status, 200);
    const linked = (await aAdmin.get(`/workspaces/${ws}/sync/twist`)).json.settings.scope.channels.map((ch: Any) => ch.id);
    assert.ok(linked.length >= 4);
    assert.equal((await aAdmin.put(`/workspaces/${ws}/sync/twist/scope`, { channelIds: linked, dms: true })).status, 200);
    tx(A.db, () => run(A.db, 'INSERT INTO twist_user_tokens (workspace_id, user_id, twist_user_id, access_token_enc, created_at) VALUES (?, ?, ?, ?, ?)',
      ws, fBen.id, people.ben!.id, seal({ secretKey: 'Hn4Rq8VzK2mW7cT1xB5pL9dF3gJ6sY0aEuIoNbMvQl=' }, people.ben!.token), now()));
    const hookUrl = (await aAdmin.get(`/workspaces/${ws}/sync/twist`)).json.settings.hookUrl as string;
    const hook = (obj: Any) => realFetch('http://127.0.0.1:' + A.port + new URL(hookUrl).pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) });

    const first = await aAdmin.post(`/workspaces/${ws}/sync/twist/run`);
    assert.equal(first.json.cycle.ok, true, JSON.stringify(first.json));
    assert.equal(first.json.cycle.created, 0);

    const [s0, s1, s2] = seeded;
    const gLocal = local('channel', general.id);
    await Promise.all([
      (async () => {
        const t1 = (await aAdmin.post(`/channels/${gLocal}/threads`, { title: 'Hidoki plan', content: 'ping [Cat](mention://user/' + fCat.id + ')' })).json.thread;
        await fCat.c.post(`/threads/${t1.id}/comments`, { content: 'cat replies from Hidoki' });
        const bc = (await fBen.c.post(`/threads/${local('thread', s0.t.id)}/comments`, { content: 'ben from Hidoki' })).json.comment;
        await fBen.c.patch(`/comments/${bc.id}`, { content: 'ben from Hidoki, edited' });
        await aAdmin.del(`/comments/${local('comment', s1.c2.id)}`);
        await fBen.c.post('/reactions', { targetType: 'thread', targetId: local('thread', s0.t.id), emoji: '👍' });
        await fBen.c.post(`/conversations/${local('conversation', dm.id)}/messages`, { content: 'ben DM from Hidoki' });
        await aAdmin.post(`/conversations/${local('conversation', dm.id)}/messages`, { content: 'admin DM from Hidoki' });
        await fBen.c.post(`/threads/${local('thread', s2.t.id)}/done`);
      })(),
      (async () => {
        const t2 = await v3(B.port, people.cat!.token, 'threads/add', { channel_id: general.id, title: 'Twist plan', content: 'from twist' });
        await v3(B.port, people.ben!.token, 'comments/add', { thread_id: t2.id, content: 'ben replies in Twist' });
        const edited = await v3(B.port, tAdmin, 'comments/update', { id: s2.c2.id, content: 'admin edited in Twist' });
        await hook(edited);
        await v3(B.port, people.ben!.token, 'comments/remove', { id: s2.c.id });
        await hook({ id: s2.c.id, thread_id: s2.t.id });
        await v3(B.port, people.cat!.token, 'reactions/add', { thread_id: s1.t.id, reaction: '🎉' });
        await hook({ id: s1.t.id, channel_id: general.id, title: s1.t.title });
        await v3(B.port, people.ben!.token, 'conversation_messages/add', { conversation_id: dm.id, content: 'ben DM from Twist' });
        await v3(B.port, people.ben!.token, 'inbox/archive', { id: s0.t.id });
      })(),
    ]);

    const one1 = await aAdmin.post(`/workspaces/${ws}/sync/twist/run`);
    assert.equal(one1.json.cycle.ok, true, JSON.stringify(one1.json));
    const cycleStats = { calls: one1.json.cycle.calls, durationMs: one1.json.cycle.durationMs, created: one1.json.cycle.created, pushed: one1.json.cycle.pushed };

    const snapshot = () => {
      const pairs = (kind: string, table: string) => all<{ source_id: number; local_id: number }>(A.db,
        "SELECT source_id, local_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ?", ws, kind)
        .map((m) => ({ m, a: one<Any>(A.db, `SELECT * FROM ${table} WHERE id = ?`, m.local_id), b: one<Any>(B.db, `SELECT * FROM ${table} WHERE id = ?`, m.source_id) }));
      const userMap = new Map(all<{ source_id: number; local_id: number }>(A.db, "SELECT source_id, local_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = 'user'", ws)
        .map((r) => [r.source_id, r.local_id]));
      const norm = (s: string) => s.replace(/^\w+ via \w+: /, '').replace(/mention:\/\/user\/(\d+)/g, (_, id) => 'mention://user/' + (userMap.get(Number(id)) ?? 'x' + id));
      const diffs: string[] = [];
      for (const [kind, table] of [['thread', 'threads'], ['comment', 'comments'], ['message', 'conversation_messages']] as const) {
        for (const { m, a, b } of pairs(kind, table)) {
          if (!a || !b) continue;
          if (!!a.deleted !== !!b.deleted) diffs.push(`${kind} ${m.local_id}/${m.source_id} deleted ${a.deleted}/${b.deleted}`);
          else if (!a.deleted && a.content !== norm(b.content)) diffs.push(`${kind} ${m.local_id}/${m.source_id}: "${a.content}" vs "${b.content}"`);
          if (kind !== 'message' && !a.deleted) {
            const ra = all<Any>(A.db, 'SELECT user_id, emoji FROM reactions WHERE target_type = ? AND target_id = ? ORDER BY user_id, emoji', kind, a.id).map((r) => r.emoji + r.user_id).join();
            const rb = all<Any>(B.db, 'SELECT user_id, emoji FROM reactions WHERE target_type = ? AND target_id = ? ORDER BY user_id, emoji', kind, b.id).map((r) => r.emoji + (userMap.get(r.user_id) ?? 'x')).join();
            if (ra !== rb) diffs.push(`${kind} ${m.local_id} reactions ${ra} vs ${rb}`);
          }
        }
      }
      const live = (db: DB, wsId: number) => ({
        threads: count(db, 'SELECT count(*) AS n FROM threads WHERE workspace_id = ? AND deleted = 0', wsId),
        comments: count(db, 'SELECT count(*) AS n FROM comments WHERE workspace_id = ? AND deleted = 0', wsId),
        messages: count(db, 'SELECT count(*) AS n FROM conversation_messages WHERE workspace_id = ? AND deleted = 0', wsId),
      });
      const unmapped = {
        threads: count(A.db, "SELECT count(*) AS n FROM threads x WHERE workspace_id = ? AND deleted = 0 AND NOT EXISTS (SELECT 1 FROM import_id_map m WHERE m.source = 'twist' AND m.kind = 'thread' AND m.local_id = x.id)", ws),
        comments: count(A.db, "SELECT count(*) AS n FROM comments x WHERE workspace_id = ? AND deleted = 0 AND NOT EXISTS (SELECT 1 FROM import_id_map m WHERE m.source = 'twist' AND m.kind = 'comment' AND m.local_id = x.id)", ws),
        messages: count(A.db, "SELECT count(*) AS n FROM conversation_messages x WHERE workspace_id = ? AND deleted = 0 AND NOT EXISTS (SELECT 1 FROM import_id_map m WHERE m.source = 'twist' AND m.kind = 'message' AND m.local_id = x.id)", ws),
      };
      return { diffs, a: live(A.db, ws), b: live(B.db, twistWs), unmapped };
    };

    const after1 = snapshot();
    assert.deepEqual(after1.diffs, []);
    assert.deepEqual(after1.a, after1.b);
    assert.deepEqual(after1.unmapped, { threads: 0, comments: 0, messages: 0 });
    assert.deepEqual(after1.a, { threads: 6, comments: 4 * 2 - 2 + 3, messages: 4 });

    const s2Local = local('thread', s2.t.id);
    const s0Local = local('thread', s0.t.id);
    assert.equal(one<Any>(B.db, 'SELECT done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', s2.t.id, people.ben!.id)?.done, 1);
    assert.equal(one<Any>(A.db, 'SELECT done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', s0Local, fBen.id)?.done, 1);
    assert.equal(one<Any>(B.db, "SELECT content FROM threads WHERE title = 'Hidoki plan'")?.content, 'ping [Cat](mention://user/' + people.cat!.id + ')');
    assert.equal(one<Any>(B.db, "SELECT creator FROM comments WHERE content = 'ben from Hidoki, edited'")?.creator, people.ben!.id);
    assert.equal(count(B.db, "SELECT count(*) AS n FROM comments WHERE content = 'Cat via Hidoki: cat replies from Hidoki'"), 1);
    assert.ok(s2Local);

    const calls: number[] = [cycleStats.calls];
    for (let i = 0; i < 9; i++) {
      const r = await aAdmin.post(`/workspaces/${ws}/sync/twist/run`);
      assert.equal(r.json.cycle.ok, true);
      calls.push(r.json.cycle.calls);
    }
    const after10 = snapshot();
    assert.deepEqual(after10.diffs, []);
    assert.deepEqual(after10.a, after1.a);
    assert.deepEqual(after10.b, after1.b);
    assert.equal(count(A.db, "SELECT count(*) AS n FROM twist_outbox WHERE status IN ('pending', 'uncertain', 'failed')"), 0);
    console.log('e2e', JSON.stringify({ firstCycle: cycleStats, callsPerCycle: calls, objects: after10.a }));
  } finally {
    globalThis.fetch = realFetch;
    await A.close();
    await B.close();
    rmSync(dumpDir, { recursive: true, force: true });
  }
});

test('safety on two live instances: audience pause, move hold, quarantine, lease recovery, disable fence', { timeout: 120_000 }, async () => {
  globalThis.fetch = localOnly;
  const B = await startServer({ ...testConfig({ twistCompat: true }), port: 0 }, { hostname: '127.0.0.1' });
  const A = await startServer({ ...testConfig({ secretKey: 'Hn4Rq8VzK2mW7cT1xB5pL9dF3gJ6sY0aEuIoNbMvQl=' }), port: 0 }, { hostname: '127.0.0.1' });
  try {
    const boot = async (port: number) => {
      const c = http(port);
      const res = await c.post('/setup', { setupCode: TEST_SETUP_CODE, name: 'Ada Admin', email: 'admin@example.com', password: 'correct horse', workspaceName: 'Acme' });
      assert.equal(res.status, 201);
      c.bearer = res.json.token;
      return { c, token: res.json.token as string, ws: res.json.workspace.id as number, user: res.json.user.id as number };
    };
    const tb = await boot(B.port);
    const fa = await boot(A.port);
    const general = { a: (await fa.c.post(`/workspaces/${fa.ws}/channels`, { name: 'general' })).json.channel, b: (await tb.c.post(`/workspaces/${tb.ws}/channels`, { name: 'general' })).json.channel };
    const secret = { a: (await fa.c.post(`/workspaces/${fa.ws}/channels`, { name: 'secret', public: false })).json.channel, b: (await tb.c.post(`/workspaces/${tb.ws}/channels`, { name: 'leak', public: true })).json.channel };
    let mode: 'drop-response' | 'disable' | 'broken-body' | null = null;
    let postsAfterDisable = 0;
    let disabled = false;
    const engine = twistSync(A.deps);
    engine.options.sweepEvery = 1000;
    engine.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const isWrite = (init?.method ?? 'GET') === 'POST' && String(input).includes('/comments/add');
      if (isWrite && disabled) postsAfterDisable++;
      if (isWrite && mode === 'disable') {
        mode = null;
        await fa.c.post(`/workspaces/${fa.ws}/sync/twist/disable`);
        disabled = true;
      }
      const res = await localOnly(input, init);
      if (isWrite && mode === 'drop-response') {
        mode = null;
        throw new DOMException('timed out', 'TimeoutError');
      }
      if (isWrite && mode === 'broken-body') {
        mode = null;
        return new Response(new ReadableStream({ pull(ctl) { ctl.error(new Error('connection reset')); } }), { status: 201 });
      }
      return res;
    }) as typeof fetch;
    tx(A.db, () => {
      putMap(A.db, fa.ws, 'workspace', tb.ws, fa.ws);
      putMap(A.db, fa.ws, 'user', tb.user, fa.user);
      putMap(A.db, fa.ws, 'channel', general.b.id, general.a.id);
      putMap(A.db, fa.ws, 'channel', secret.b.id, secret.a.id);
      run(A.db, 'INSERT INTO twist_sync (workspace_id, created_at, updated_at) VALUES (?, ?, ?)', fa.ws, now(), now());
      updateSync(A.db, fa.ws, { api_base: 'http://127.0.0.1:' + B.port + '/api/v3/', cycles: 1, threads_cursor: now() - 5, conversations_cursor: now() - 5 });
    });
    assert.equal((await fa.c.put(`/workspaces/${fa.ws}/sync/twist`, { syncToken: tb.token })).status, 200);
    assert.equal((await fa.c.post(`/workspaces/${fa.ws}/sync/twist/enable`)).status, 200);
    assert.equal((await fa.c.put(`/workspaces/${fa.ws}/sync/twist/scope`, { channelIds: [general.a.id, secret.a.id], dms: true })).status, 200);
    const runOnce = async () => {
      const r = await fa.c.post(`/workspaces/${fa.ws}/sync/twist/run`);
      assert.equal(r.json.cycle?.ok, true, JSON.stringify(r.json));
      return r.json;
    };
    const twistCount = (sql: string, ...p: (string | number)[]) => count(B.db, sql, ...p);
    const remote = (kind: string, local: number) => one<{ source_id: number }>(A.db,
      "SELECT source_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND local_id = ?", fa.ws, kind, local)?.source_id;

    const hidden = (await fa.c.post(`/channels/${secret.a.id}/threads`, { title: 'Leak test', content: 'private words' })).json.thread;
    const open = (await fa.c.post(`/channels/${general.a.id}/threads`, { title: 'Open', content: 'public words' })).json.thread;
    let view = await runOnce();
    assert.equal(twistCount("SELECT count(*) AS n FROM threads WHERE title = 'Leak test'"), 0, 'scenario 1: no post reaches the public Twist channel');
    assert.equal(twistCount("SELECT count(*) AS n FROM threads WHERE title = 'Open'"), 1);
    assert.equal(view.status.pausedMappings.length, 1);
    assert.ok(hidden.id);

    const openTwist = remote('thread', open.id)!;
    assert.equal((await fa.c.post(`/threads/${open.id}/move`, { channelId: secret.a.id })).status, 200);
    await fa.c.post(`/threads/${open.id}/comments`, { content: 'reply after move' });
    run(B.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, openTwist);
    await runOnce();
    assert.equal(twistCount("SELECT count(*) AS n FROM comments WHERE content = 'reply after move'"), 0, 'scenario 2: reply held');
    assert.equal(one<any>(B.db, 'SELECT channel_id FROM threads WHERE id = ?', openTwist).channel_id, general.b.id);
    assert.equal(one<any>(A.db, 'SELECT channel_id FROM threads WHERE id = ?', open.id).channel_id, secret.a.id, 'scenario 2: not moved back');

    const q = (await fa.c.post(`/channels/${general.a.id}/threads`, { title: 'Quarantine', content: 'x' })).json.thread;
    await runOnce();
    mode = 'drop-response';
    const held = (await fa.c.post(`/threads/${q.id}/comments`, { content: 'did it arrive?' })).json.comment;
    await runOnce();
    run(B.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, remote('thread', q.id)!);
    await runOnce();
    await runOnce();
    assert.equal(twistCount("SELECT count(*) AS n FROM comments WHERE content = 'did it arrive?'"), 1, 'scenario 3: one copy in Twist');
    assert.equal(count(A.db, "SELECT count(*) AS n FROM comments WHERE content = 'did it arrive?'"), 1, 'scenario 3: not imported back as a duplicate');
    const items = (await fa.c.get(`/workspaces/${fa.ws}/sync/twist/quarantine`)).json.items;
    assert.equal(items.length, 1);
    assert.equal(items[0].candidates.length, 1);
    closeSendWindow(A.db, B.db);
    assert.equal((await fa.c.post(`/workspaces/${fa.ws}/sync/twist/quarantine/${items[0].id}`, { action: 'bind', twistId: items[0].candidates[0].id })).status, 200);
    assert.equal(remote('comment', held.id), items[0].candidates[0].id);

    const stranded = (await fa.c.post(`/threads/${q.id}/comments`, { content: 'stranded by a crash' })).json.comment;
    run(A.db, "UPDATE twist_outbox SET status = 'sending', sent_at = ?, lease_until = ? WHERE kind = 'comment' AND local_id = ?", now() - 300, now() - 10, stranded.id);
    const strandedRow = one<any>(A.db, "SELECT id FROM twist_outbox WHERE kind = 'comment' AND local_id = ?", stranded.id).id;
    run(A.db, "INSERT INTO twist_sends (workspace_id, outbox_id, correlation, kind, local_id, endpoint, container_id, actor_twist_id, content, status, created_at) VALUES (?, ?, 'crash-e2e', 'comment', ?, 'comments/add', ?, ?, 'stranded by a crash', 'attempting', ?)", fa.ws, strandedRow, stranded.id, remote('thread', q.id)!, tb.user, now() - 300);
    view = (await fa.c.get(`/workspaces/${fa.ws}/sync/twist`)).json;
    assert.equal(view.status.stuckOutbox, 1, 'scenario 6: stuck row visible');
    view = await runOnce();
    assert.equal(view.status.stuckOutbox, 0);
    assert.equal(view.status.quarantined, 1, 'scenario 6: recovered into quarantine');
    assert.equal(twistCount("SELECT count(*) AS n FROM comments WHERE content = 'stranded by a crash'"), 0);

    await fa.c.post(`/threads/${q.id}/comments`, { content: 'fence one' });
    await fa.c.post(`/threads/${q.id}/comments`, { content: 'fence two' });
    const doomed = (await fa.c.post(`/channels/${general.a.id}/threads`, { title: 'Doomed', content: 'x' })).json.thread;
    mode = 'disable';
    await fa.c.post(`/workspaces/${fa.ws}/sync/twist/run`);
    assert.equal(postsAfterDisable, 0, 'scenario 7: no write after disable');
    assert.equal(twistCount("SELECT count(*) AS n FROM comments WHERE content = 'fence two'"), 0);
    const oldHook = (await fa.c.get(`/workspaces/${fa.ws}/sync/twist`)).json.settings.hookUrl;
    assert.equal(oldHook, null);
    const secretBefore = one<any>(A.db, 'SELECT hook_secret FROM twist_sync').hook_secret;
    await fa.c.del(`/threads/${doomed.id}`);
    assert.equal((await fa.c.post(`/workspaces/${fa.ws}/sync/twist/enable`)).status, 200);
    disabled = false;
    assert.notEqual(one<any>(A.db, 'SELECT hook_secret FROM twist_sync').hook_secret, secretBefore);
    await runOnce();
    await runOnce();
    assert.equal(twistCount("SELECT count(*) AS n FROM comments WHERE content IN ('fence one', 'fence two')"), 2, 'scenario 7: paused writes sent after re-enable');
    const doomedTwist = remote('thread', doomed.id);
    assert.equal(doomedTwist === undefined ? 1 : one<any>(B.db, 'SELECT deleted FROM threads WHERE id = ?', doomedTwist).deleted, 1, 'scenario 7: delete made while off reaches Twist');
    const priv = (await tb.c.post(`/workspaces/${tb.ws}/channels`, { name: 'turns-private' })).json.channel;
    const privLocal = (await fa.c.post(`/workspaces/${fa.ws}/channels`, { name: 'turns-private' })).json.channel;
    tx(A.db, () => putMap(A.db, fa.ws, 'channel', priv.id, privLocal.id));
    assert.equal((await fa.c.put(`/workspaces/${fa.ws}/sync/twist/scope`, { channelIds: [general.a.id, secret.a.id, privLocal.id], dms: true })).status, 200);
    await tb.c.patch(`/channels/${priv.id}`, { public: false });
    const privThread = await v3(B.port, tb.token, 'threads/add', { channel_id: priv.id, title: 'Private now', content: 'members only' });
    run(B.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 60, privThread.id);
    await runOnce();
    assert.equal(one<any>(A.db, 'SELECT public FROM channels WHERE id = ?', privLocal.id).public, 1, 'inbound: Twist privacy does not change the channel here');
    assert.equal(count(A.db, "SELECT count(*) AS n FROM threads WHERE title = 'Private now'"), 0, 'inbound: held while the audiences differ');
    assert.ok((await fa.c.get(`/workspaces/${fa.ws}/sync/twist`)).json.status.pausedMappings.some((m: Any) => m.kind === 'channel' && m.localId === privLocal.id));

    mode = 'broken-body' as any;
    const lostBody = (await fa.c.post(`/threads/${q.id}/comments`, { content: 'answer unreadable' })).json.comment;
    await runOnce();
    await runOnce();
    assert.equal(twistCount("SELECT count(*) AS n FROM comments WHERE content = 'answer unreadable'"), 1, 'body lost after 2xx: one copy');
    assert.equal(one<any>(A.db, "SELECT status FROM twist_outbox WHERE kind = 'comment' AND local_id = ? ORDER BY id DESC", lostBody.id).status, 'quarantined');

    const other = (await tb.c.post('/workspaces', { name: 'Other' })).json.workspace;
    assert.equal((await fa.c.put(`/workspaces/${fa.ws}/sync/twist`, { twistWorkspaceId: other.id })).status, 409, 'relink refused while on');
    console.log('e2e-safety-2', JSON.stringify({ inboundPrivateHeld: true, bodyLostQuarantined: true, relinkRefused: true }));
    console.log('e2e-safety', JSON.stringify({ pausedMappings: view.status.pausedMappings.length, quarantined: 1, scenarios: [1, 2, 3, 6, 7] }));
  } finally {
    globalThis.fetch = realFetch;
    await A.close();
    await B.close();
  }
});

test('m10 on two live instances: allowlist, held audiences, racing moves, held sends, token swap, scope change mid-send, replies behind a held thread', { timeout: 120_000 }, async () => {
  globalThis.fetch = localOnly;
  const B = await startServer({ ...testConfig({ twistCompat: true }), port: 0 }, { hostname: '127.0.0.1' });
  const A = await startServer({ ...testConfig({ secretKey: 'Hn4Rq8VzK2mW7cT1xB5pL9dF3gJ6sY0aEuIoNbMvQl=' }), port: 0 }, { hostname: '127.0.0.1' });
  try {
    const boot = async (port: number) => {
      const c = http(port);
      const res = await c.post('/setup', { setupCode: TEST_SETUP_CODE, name: 'Ada Admin', email: 'admin@example.com', password: 'correct horse', workspaceName: 'Acme' });
      assert.equal(res.status, 201);
      c.bearer = res.json.token;
      return { c, token: res.json.token as string, ws: res.json.workspace.id as number, user: res.json.user.id as number };
    };
    const tb = await boot(B.port);
    const fa = await boot(A.port);
    const pair = async (name: string, pub = true) => ({
      a: (await fa.c.post('/workspaces/' + fa.ws + '/channels', { name, public: pub })).json.channel as Any,
      b: (await tb.c.post('/workspaces/' + tb.ws + '/channels', { name, public: pub })).json.channel as Any,
    });
    const general = await pair('general');
    const outside = await pair('outside');
    const bee = await pair('bee');
    const cee = await pair('cee', false);
    const priv = await pair('board', false);
    const writes: { path: string; body: string; auth: string }[] = [];
    const hooks: Record<string, (() => Promise<void> | void) | undefined> = {};
    const fail: Record<string, boolean> = {};
    const engine = twistSync(A.deps);
    engine.options.sweepEvery = 1000;
    engine.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace(/^\/api\/v3\//, '');
      const before = hooks[path];
      if (before) {
        hooks[path] = undefined;
        await before();
      }
      if ((init?.method ?? 'GET') === 'POST') writes.push({ path, body: String(init?.body ?? ''), auth: new Headers(init?.headers).get('authorization') ?? '' });
      const res = await localOnly(input, init);
      if (fail[path]) {
        fail[path] = false;
        throw new DOMException('timed out', 'TimeoutError');
      }
      return res;
    }) as typeof fetch;
    tx(A.db, () => {
      putMap(A.db, fa.ws, 'workspace', tb.ws, fa.ws);
      putMap(A.db, fa.ws, 'user', tb.user, fa.user);
      for (const p of [general, outside, bee, cee, priv]) putMap(A.db, fa.ws, 'channel', p.b.id, p.a.id);
      run(A.db, 'INSERT INTO twist_sync (workspace_id, created_at, updated_at) VALUES (?, ?, ?)', fa.ws, now(), now());
      updateSync(A.db, fa.ws, { api_base: 'http://127.0.0.1:' + B.port + '/api/v3/', cycles: 1, threads_cursor: now() - 5, conversations_cursor: now() - 5 });
    });
    const base = '/workspaces/' + fa.ws + '/sync/twist';
    assert.equal((await fa.c.put(base, { syncToken: tb.token })).status, 200);
    assert.equal((await fa.c.post(base + '/enable')).status, 200);
    const fresh = (await fa.c.get(base)).json.settings.scope;
    assert.deepEqual([fresh.channelIds, fresh.dms], [[], false], 'a new link syncs nothing');
    const setScope = (ids: number[]) => fa.c.put(base + '/scope', { channelIds: ids, dms: false });
    assert.equal((await setScope([general.a.id, bee.a.id, cee.a.id, priv.a.id])).status, 200);
    const runOnce = async () => (await fa.c.post(base + '/run')).json;
    const twistCount = (sql: string, ...p: (string | number)[]) => count(B.db, sql, ...p);
    const remote = (kind: string, local: number) => one<{ source_id: number }>(A.db,
      "SELECT source_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND local_id = ?", fa.ws, kind, local)?.source_id;

    await fa.c.post('/channels/' + general.a.id + '/threads', { title: 'Inside', content: 'x' });
    const away = (await fa.c.post('/channels/' + outside.a.id + '/threads', { title: 'Away', content: 'stays here' })).json.thread;
    await fa.c.post('/threads/' + away.id + '/comments', { content: 'away reply' });
    await fa.c.post('/reactions', { targetType: 'thread', targetId: away.id, emoji: '👍' });
    await v3(B.port, tb.token, 'threads/add', { channel_id: outside.b.id, title: 'Twist away', content: 'not pulled' });
    await runOnce();
    await runOnce();
    assert.equal(twistCount("SELECT count(*) AS n FROM threads WHERE title = 'Inside'"), 1);
    assert.equal(twistCount("SELECT count(*) AS n FROM threads WHERE title = 'Away'") + twistCount("SELECT count(*) AS n FROM comments WHERE content = 'away reply'"), 0, 'allowlist: nothing from the other channel reached Twist');
    assert.equal(writes.filter((w) => w.body.includes('"channel_id":' + outside.b.id)).length, 0, 'allowlist: no write named the other channel');
    assert.equal(count(A.db, "SELECT count(*) AS n FROM threads WHERE title = 'Twist away'"), 0, 'allowlist: nothing pulled from the other channel');

    const zedInvite = await tb.c.post('/workspaces/' + tb.ws + '/invites', { email: 'zed@example.com', role: 'USER' });
    assert.equal((await http(B.port).post('/invites/' + zedInvite.json.link.split('/invite/')[1] + '/accept', { name: 'Zed', password: 'password123' })).status, 200);
    const zed = await login(B.port, 'zed@example.com', 'password123');
    await tb.c.put('/channels/' + priv.b.id + '/members', { userIds: [tb.user, zed.id] });
    await v3(B.port, tb.token, 'threads/add', { channel_id: priv.b.id, title: 'Board news', content: 'members only' });
    const boardLocal = (await fa.c.post('/channels/' + priv.a.id + '/threads', { title: 'Board local', content: 'confidential here' })).json.thread;
    await runOnce();
    assert.deepEqual(all<{ user_id: number }>(A.db, 'SELECT user_id FROM channel_members WHERE channel_id = ?', priv.a.id).map((r) => r.user_id), [fa.user], 'scenario 1: no access granted from Twist');
    assert.equal(count(A.db, "SELECT count(*) AS n FROM threads WHERE title = 'Board news'"), 0, 'scenario 1: inbound held');
    assert.equal(twistCount("SELECT count(*) AS n FROM threads WHERE title = 'Board local'"), 0, 'scenario 1: outbound held');
    assert.ok((await fa.c.get(base)).json.status.pausedMappings.some((m: Any) => m.kind === 'channel' && m.localId === priv.a.id), 'scenario 1: shown for an admin');
    assert.ok(boardLocal.id);

    const mover = (await fa.c.post('/channels/' + general.a.id + '/threads', { title: 'Mover', content: 'x' })).json.thread;
    await runOnce();
    await fa.c.post('/threads/' + mover.id + '/move', { channelId: bee.a.id });
    hooks['channels/getone'] = async () => void (await fa.c.post('/threads/' + mover.id + '/move', { channelId: cee.a.id }));
    await runOnce();
    run(A.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
    run(B.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, remote('thread', mover.id)!);
    await runOnce();
    run(A.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
    await runOnce();
    assert.equal(one<Any>(A.db, 'SELECT channel_id FROM threads WHERE id = ?', mover.id)?.channel_id, cee.a.id, 'scenario 2: the later move wins here');
    assert.equal(one<Any>(B.db, 'SELECT channel_id FROM threads WHERE id = ?', remote('thread', mover.id)!)?.channel_id, cee.b.id, 'scenario 2: and in Twist');

    run(B.db, 'UPDATE threads SET last_updated_at = ? WHERE last_updated_at > ?', now() - 10, now());
    run(A.db, 'UPDATE twist_sync SET threads_cursor = ?', now() - 5);
    fail['threads/add'] = true;
    const parent = (await fa.c.post('/channels/' + general.a.id + '/threads', { title: 'Held parent', content: 'y' })).json.thread;
    await runOnce();
    const reply = (await fa.c.post('/threads/' + parent.id + '/comments', { content: 'reply waits' })).json.comment;
    await runOnce();
    assert.notEqual(one<Any>(A.db, "SELECT status FROM twist_outbox WHERE kind = 'comment' AND local_id = ?", reply.id)?.status, 'skipped', 'scenario 6: reply kept');
    const held = (await fa.c.get(base + '/quarantine')).json.items as Any[];
    assert.equal(held.length, 1);
    assert.equal(held[0].candidates.length, 1);
    run(A.db, "UPDATE twist_sends SET status = 'reviewing', review_until = ? WHERE id = ?", now() - 1, held[0].id);
    assert.equal((await fa.c.get(base + '/quarantine')).json.items.length, 1, 'scenario 3: an expired review claim returns');
    run(A.db, 'UPDATE twist_sends SET twist_id = ? WHERE id = ?', held[0].candidates[0].id, held[0].id);
    assert.equal((await fa.c.post(base + '/quarantine/' + held[0].id, { action: 'resend' })).status, 409, 'scenario 3: no resend once Twist confirmed an id');
    assert.equal((await fa.c.post(base + '/quarantine/' + held[0].id, { action: 'bind', twistId: held[0].candidates[0].id })).status, 200);
    await runOnce();
    assert.equal(twistCount("SELECT count(*) AS n FROM threads WHERE title = 'Held parent'"), 1, 'scenario 3: one copy');
    assert.equal(twistCount("SELECT count(*) AS n FROM comments WHERE content = 'reply waits'"), 1, 'scenario 6: reply sent after the link');

    const second = (await http(B.port).post('/auth/login', { email: 'admin@example.com', password: 'correct horse' })).json.token as string;
    await fa.c.post('/channels/' + general.a.id + '/threads', { title: 'Swap one', content: 'x' });
    await fa.c.post('/channels/' + general.a.id + '/threads', { title: 'Swap two', content: 'x' });
    await fa.c.post('/channels/' + general.a.id + '/threads', { title: 'Swap three', content: 'x' });
    let swappedAt = -1;
    hooks['threads/add'] = async () => {
      hooks['threads/add'] = async () => {
        swappedAt = writes.length;
        assert.equal((await fa.c.put(base, { syncToken: second })).status, 200);
      };
    };
    await runOnce();
    assert.ok(swappedAt >= 0);
    assert.equal(writes.slice(swappedAt + 1).filter((w) => w.auth === 'Bearer ' + tb.token).length, 0, 'scenario 4: no write with the replaced token after the one already in flight');
    await runOnce();
    assert.ok(writes.slice(swappedAt + 1).some((w) => w.auth === 'Bearer ' + second && w.path === 'threads/add'), 'scenario 4: the next cycle writes with the new token');
    assert.equal(twistCount("SELECT count(*) AS n FROM threads WHERE title LIKE 'Swap %'"), 3);

    await fa.c.post('/channels/' + general.a.id + '/threads', { title: 'Scope race', content: 'x' });
    hooks['channels/getone'] = async () => void (await setScope([bee.a.id]));
    await runOnce();
    await runOnce();
    assert.equal(twistCount("SELECT count(*) AS n FROM threads WHERE title = 'Scope race'"), 0, 'scenario 5: taking the channel out mid-send stops the post');
    console.log('e2e-m10', JSON.stringify({ allowlist: true, scenarios: [1, 2, 3, 4, 5, 6], writes: writes.length }));
  } finally {
    globalThis.fetch = realFetch;
    await A.close();
    await B.close();
  }
});

test('m11 on two live instances: replies during a remote move, writes after a remote move, two people moving, a connection removed mid-cycle', { timeout: 120_000 }, async () => {
  globalThis.fetch = localOnly;
  const B = await startServer({ ...testConfig({ twistCompat: true }), port: 0 }, { hostname: '127.0.0.1' });
  const A = await startServer({ ...testConfig({ secretKey: 'Hn4Rq8VzK2mW7cT1xB5pL9dF3gJ6sY0aEuIoNbMvQl=' }), port: 0 }, { hostname: '127.0.0.1' });
  try {
    const boot = async (port: number) => {
      const c = http(port);
      const res = await c.post('/setup', { setupCode: TEST_SETUP_CODE, name: 'Ada Admin', email: 'admin@example.com', password: 'correct horse', workspaceName: 'Acme' });
      assert.equal(res.status, 201);
      c.bearer = res.json.token;
      return { c, token: res.json.token as string, ws: res.json.workspace.id as number, user: res.json.user.id as number };
    };
    const join = async (port: number, admin: Client, ws: number) => {
      const inv = await admin.post('/workspaces/' + ws + '/invites', { email: 'ben@example.com', role: 'USER' });
      assert.equal((await http(port).post('/invites/' + inv.json.link.split('/invite/')[1] + '/accept', { name: 'Ben', password: 'password123' })).status, 200);
      return login(port, 'ben@example.com', 'password123');
    };
    const tb = await boot(B.port);
    const fa = await boot(A.port);
    const benB = await join(B.port, tb.c, tb.ws);
    const benA = await join(A.port, fa.c, fa.ws);
    const pair = async (name: string, pub: boolean, extra: number[] = [], extraB: number[] = []) => ({
      a: (await fa.c.post('/workspaces/' + fa.ws + '/channels', { name, public: pub, userIds: extra })).json.channel as Any,
      b: (await tb.c.post('/workspaces/' + tb.ws + '/channels', { name, public: pub, userIds: extraB })).json.channel as Any,
    });
    const general = await pair('general', true);
    const bee = await pair('bee', true);
    const cee = await pair('cee', false, [benA.id], [benB.id]);
    const hidden = (await tb.c.post('/workspaces/' + tb.ws + '/channels', { name: 'hidden', public: false })).json.channel as Any;
    const writes: { path: string; body: string; auth: string }[] = [];
    const hooks: Record<string, (() => Promise<void> | void) | undefined> = {};
    const engine = twistSync(A.deps);
    engine.options.sweepEvery = 1000;
    engine.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace(/^\/api\/v3\//, '');
      const before = hooks[path];
      if (before) {
        hooks[path] = undefined;
        await before();
      }
      if ((init?.method ?? 'GET') === 'POST') writes.push({ path, body: String(init?.body ?? ''), auth: new Headers(init?.headers).get('authorization') ?? '' });
      return localOnly(input, init);
    }) as typeof fetch;
    tx(A.db, () => {
      putMap(A.db, fa.ws, 'workspace', tb.ws, fa.ws);
      putMap(A.db, fa.ws, 'user', tb.user, fa.user);
      putMap(A.db, fa.ws, 'user', benB.id, benA.id);
      for (const p of [general, bee, cee]) putMap(A.db, fa.ws, 'channel', p.b.id, p.a.id);
      run(A.db, 'INSERT INTO twist_sync (workspace_id, created_at, updated_at) VALUES (?, ?, ?)', fa.ws, now(), now());
      updateSync(A.db, fa.ws, { api_base: 'http://127.0.0.1:' + B.port + '/api/v3/', cycles: 1, threads_cursor: now() - 5, conversations_cursor: now() - 5 });
    });
    const base = '/workspaces/' + fa.ws + '/sync/twist';
    assert.equal((await fa.c.put(base, { syncToken: tb.token })).status, 200);
    assert.equal((await fa.c.post(base + '/enable')).status, 200);
    assert.equal((await fa.c.put(base + '/scope', { channelIds: [general.a.id, bee.a.id, cee.a.id], dms: false })).status, 200);
    const connectBen = () => tx(A.db, () => run(A.db,
      'INSERT INTO twist_user_tokens (workspace_id, user_id, twist_user_id, access_token_enc, created_at) VALUES (?, ?, ?, ?, ?)',
      fa.ws, benA.id, benB.id, seal({ secretKey: 'Hn4Rq8VzK2mW7cT1xB5pL9dF3gJ6sY0aEuIoNbMvQl=' }, benB.token), now()));
    connectBen();
    const runOnce = async () => (await fa.c.post(base + '/run')).json;
    const twistCount = (sql: string, ...p: (string | number)[]) => count(B.db, sql, ...p);
    const remote = (kind: string, local: number) => one<{ source_id: number }>(A.db,
      "SELECT source_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND local_id = ?", fa.ws, kind, local)?.source_id;
    const localOf = (kind: string, source: number) => one<{ local_id: number }>(A.db,
      "SELECT local_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND source_id = ?", fa.ws, kind, source)?.local_id;
    const paused = async () => (await fa.c.get(base)).json.status.pausedMappings as Any[];
    const touching = (id: number) => writes.filter((w) => w.body.includes('"id":' + id + ',') || w.body.includes('"id":' + id + '}') || w.body.includes('"thread_id":' + id));

    const leaving = await v3(B.port, benB.token, 'threads/add', { channel_id: general.b.id, title: 'Leaving', content: 'x' });
    await runOnce();
    const leavingHere = localOf('thread', leaving.id)!;
    assert.ok(leavingHere);
    await v3(B.port, benB.token, 'comments/add', { thread_id: leaving.id, content: 'still in general' });
    run(B.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, leaving.id);
    hooks['comments/get'] = async () => {
      await v3(B.port, tb.token, 'threads/move_to_channel', { id: leaving.id, to_channel: hidden.id });
      await v3(B.port, tb.token, 'comments/add', { thread_id: leaving.id, content: 'hidden reply' });
    };
    await runOnce();
    await runOnce();
    assert.equal(count(A.db, "SELECT count(*) AS n FROM comments WHERE content = 'hidden reply'"), 0, 'scenario 1: replies read during the move are not applied');
    assert.ok((await paused()).some((m) => m.kind === 'thread' && m.localId === leavingHere), 'scenario 1: the thread is held for an admin');

    const doomed = (await fa.c.post('/channels/' + general.a.id + '/threads', { title: 'Doomed', content: 'x' })).json.thread;
    await fa.c.post('/threads/' + doomed.id + '/comments', { content: 'one' });
    await runOnce();
    const doomedTw = remote('thread', doomed.id)!;
    assert.ok(doomedTw);
    await v3(B.port, tb.token, 'threads/move_to_channel', { id: doomedTw, to_channel: hidden.id });
    run(B.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() - 1000, doomedTw);
    writes.length = 0;
    await fa.c.post('/threads/' + doomed.id + '/read', {});
    await fa.c.post('/threads/' + doomed.id + '/done');
    assert.equal((await fa.c.req('DELETE', '/threads/' + doomed.id)).status, 200);
    await runOnce();
    run(A.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
    await runOnce();
    assert.deepEqual(touching(doomedTw).map((w) => w.path), [], 'scenario 2: no delete, read or archive reached the moved thread');
    assert.equal(one<Any>(B.db, 'SELECT deleted FROM threads WHERE id = ?', doomedTw)?.deleted, 0, 'scenario 2: still there in Twist');

    const bens = (await benA.c.post('/channels/' + general.a.id + '/threads', { title: 'Bens mover', content: 'x' })).json.thread;
    await runOnce();
    const bensTw = remote('thread', bens.id)!;
    assert.ok(bensTw);
    writes.length = 0;
    assert.equal((await fa.c.post('/threads/' + bens.id + '/move', { channelId: bee.a.id })).status, 200);
    assert.equal((await benA.c.post('/threads/' + bens.id + '/move', { channelId: cee.a.id })).status, 200);
    await runOnce();
    await runOnce();
    const moves = writes.filter((w) => w.path === 'threads/move_to_channel').map((w) => [JSON.parse(w.body).to_channel, w.auth === 'Bearer ' + benB.token ? 'ben' : 'other']);
    assert.deepEqual(moves, [[cee.b.id, 'ben']], 'scenario 5: only the latest move, as the person who made it');
    assert.equal(one<Any>(B.db, 'SELECT channel_id FROM threads WHERE id = ?', bensTw)?.channel_id, cee.b.id);

    await benA.c.post('/channels/' + general.a.id + '/threads', { title: 'Ben signs out', content: 'x' });
    let cut = -1;
    hooks['channels/getone'] = async () => {
      assert.equal((await benA.c.req('DELETE', base + '/me')).status, 200);
      cut = writes.length;
    };
    await runOnce();
    assert.ok(cut >= 0);
    assert.equal(writes.slice(cut).filter((w) => w.auth === 'Bearer ' + benB.token).length, 0, 'scenario 6: nothing written with the removed connection');
    run(A.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
    await runOnce();
    assert.equal(one<Any>(B.db, "SELECT creator FROM threads WHERE title = 'Ben signs out'")?.creator, tb.user, 'scenario 6: sent through the sync account instead');
    console.log('e2e-m11', JSON.stringify({ scenarios: [1, 2, 5, 6], writes: writes.length }));
  } finally {
    globalThis.fetch = realFetch;
    await A.close();
    await B.close();
  }
});
