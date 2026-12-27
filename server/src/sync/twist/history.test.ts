import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../../auth/credentials.ts';
import { all, now, one, run, tx, type DB } from '../../db/db.ts';
import { openStream } from '../../routes/events.testkit.ts';
import { syncPair } from './testkit.ts';

type Hook = (path: string, url: URL, send: () => Promise<Response>) => Promise<Response>;

const n = (db: DB, sql: string, ...p: (string | number)[]) => one<{ n: number }>(db, sql, ...p)!.n;

// Ben is connected and has a direct chat with Cat that the sync account isn't in.
async function chat() {
  const p = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const conv = (await p.benB.client.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: [p.catB.user.id] })).json.conversation.id as number;
  run(p.b.db, 'UPDATE conversations SET created_at = ? WHERE id = ?', now() - 400 * 86400, conv);
  const requests: URL[] = [];
  const state = { hook: null as Hook | null };
  const inner = p.engine.options.fetch!;
  p.engine.options.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/get')) requests.push(url);
    const send = () => inner(input, init) as Promise<Response>;
    return state.hook ? state.hook(url.pathname, url, send) : send();
  }) as typeof fetch;
  // Messages from..to, one every gap seconds, the last of them written at `end`.
  const write = (from: number, to: number, opts: { end?: number; gap?: number; skip?: (i: number) => boolean; text?: (i: number) => string } = {}) => tx(p.b.db, () => {
    const end = opts.end ?? now() - 60;
    let id = n(p.b.db, 'SELECT coalesce(max(id), 0) AS n FROM conversation_messages');
    const insert = p.b.db.prepare('INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (let i = from; i <= to; i++) {
      if (opts.skip?.(i)) continue;
      insert.run(++id, conv, p.B.workspace.id, i % 2 ? p.benB.user.id : p.catB.user.id, opts.text?.(i) ?? 'm' + i, end - (to - i) * (opts.gap ?? 60), i);
    }
    const last = one<{ i: number; at: number }>(p.b.db, 'SELECT max(obj_index) AS i, max(posted_at) AS at FROM conversation_messages WHERE conversation_id = ?', conv)!;
    run(p.b.db, 'UPDATE conversations SET last_obj_index = ?, last_active_at = ? WHERE id = ?', last.i, last.at, conv);
  });
  const local = () => one<{ id: number }>(p.a.db, "SELECT local_id AS id FROM import_id_map WHERE kind = 'conversation' AND source_id = ?", conv)!.id;
  const contents = () => all<{ content: string }>(p.a.db, 'SELECT content FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', local()).map((r) => r.content);
  const me = async () => (await p.benA.client.get(`/workspaces/${p.ws}/sync/twist/me`)).json;
  const log = (like: string) => n(p.a.db, 'SELECT count(*) AS n FROM twist_sync_log WHERE message LIKE ?', like);
  const reads = () => requests.filter((u) => u.pathname.endsWith('conversation_messages/get')).length;
  const cycles = async (max: number) => {
    for (let i = 0; i < max; i++) {
      const r = await p.cycle();
      assert.equal(r.ok, true, r.error ?? '');
      if (!n(p.a.db, "SELECT count(*) AS n FROM twist_history WHERE status = 'open'")) return i + 1;
    }
    assert.fail('still reading after ' + max + ' cycles');
  };
  return { p, conv, state, requests, write, local, contents, me, log, reads, cycles };
}

// Leaves the chat the way the import before this left a long one: the newest part only, marked as imported.
async function shortChat(missing: number, here: number) {
  const c = await chat();
  c.write(missing, missing + here - 1);
  await c.cycles(3);
  await c.p.cycle();
  const { db } = c.p.a;
  run(db, 'DELETE FROM twist_history');
  run(db, 'UPDATE twist_sync SET history_checked_at = NULL');
  run(db, 'DELETE FROM twist_sync_log');
  assert.ok((await c.me()).dmsImportedAt, 'control: marked imported');
  assert.equal(c.contents().length, here, 'control: only the newest part is here');
  assert.equal(n(db, 'SELECT min(obj_index) AS n FROM conversation_messages WHERE conversation_id = ?', c.local()), 0);
  c.write(0, missing - 1, { end: one<{ at: number }>(c.p.b.db, 'SELECT min(posted_at) AS at FROM conversation_messages WHERE conversation_id = ?', c.conv)!.at - 60 });
  return c;
}

test('a 60,000-message chat comes over whole through a connected account, a few pages a cycle', { timeout: 600_000 }, async () => {
  const c = await chat();
  const { p } = c;
  c.write(0, 59_999);
  await p.cycle();
  const first = await c.me();
  assert.equal(first.dmsImportedAt, null, "not marked imported while it's still being read");
  assert.equal(first.history.reading, true);
  assert.equal(first.history.missing, 60_000 - c.contents().length);
  assert.equal(c.log('Imported a connected account%'), 0);
  assert.ok(c.reads() <= 50, 'one cycle reads a bounded part: ' + c.reads());

  // What's new keeps arriving while the old part is read.
  const at = now();
  c.write(60_000, 60_000, { end: at });
  await p.cycle();
  assert.equal(c.contents().at(-1), 'm60000');

  await c.cycles(60);
  const contents = c.contents();
  assert.equal(contents.length, 60_001);
  assert.ok(contents.every((t, i) => t === 'm' + i), 'every message once, in order');
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM import_id_map WHERE kind = 'message'"), 60_001);
  await p.cycle();
  const done = await c.me();
  assert.ok(done.dmsImportedAt > 0);
  assert.deepEqual(done.history, { reading: false, missing: 0, since: null, text: null });
  c.requests.length = 0;
  await p.cycle();
  assert.ok(c.reads() <= 1, 'nothing is read again');
  p.cleanup();
});

test('thousands of messages in one second come over whole', async () => {
  const c = await chat();
  c.write(0, 2999, { gap: 0, end: now() - 90 * 86400 });
  c.write(3000, 3400);
  await c.cycles(10);
  const contents = c.contents();
  assert.equal(contents.length, 3401);
  assert.ok(contents.every((t, i) => t === 'm' + i));
  c.p.cleanup();
});

test('a chat an earlier version imported short repairs itself without anyone reconnecting', async () => {
  const c = await shortChat(1300, 400);
  const { p } = c;
  const { db } = p.a;
  const conv = c.local();
  const ids = all<{ id: number }>(db, 'SELECT id FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', conv).map((r) => r.id);
  const read = (user: number) => n(db, 'SELECT last_read_obj_index AS n FROM conversation_users WHERE conversation_id = ? AND user_id = ?', conv, user);
  const ben = p.benA.client;

  // What people did here since: an edit, a reaction, a saved message, a follow-up, a reply that isn't in Twist,
  // a read mark on its way to Twist. Ben read up to the 100th message, Cat all of it.
  run(p.b.db, 'UPDATE conversation_messages SET content = ? WHERE conversation_id = ? AND obj_index = 7', `look at this [Cat](mention://user/${p.catB.user.id})`, c.conv);
  run(db, 'UPDATE conversation_messages SET content = ?, last_edited_at = ? WHERE id = ?', 'edited here', now(), ids[5]!);
  assert.equal((await ben.post('/reactions', { targetType: 'message', targetId: ids[6], emoji: '🎉' })).status, 200);
  assert.equal((await ben.put('/saved-items/message/' + ids[7], {})).status, 200);
  run(db, 'UPDATE conversation_users SET last_read_obj_index = 99 WHERE conversation_id = ? AND user_id = ?', conv, p.benA.user.id);
  run(db, 'UPDATE conversation_users SET last_read_obj_index = 399 WHERE conversation_id = ? AND user_id = ?', conv, p.catA.user.id);
  run(db, "UPDATE twist_outbox SET status = 'done'");
  run(db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, user_id, payload, status, next_at, created_at) VALUES (?, 'conversation_state', ?, 'set', ?, '{\"read\":true,\"objIndex\":99}', 'paused', 0, ?)",
    p.ws, conv, p.benA.user.id, now());
  const chatBefore = one<any>(db, 'SELECT last_active_at, last_obj_index FROM conversations WHERE id = ?', conv);
  const unread = async () => (await ben.get(`/workspaces/${p.ws}/unread`)).json;
  const unreadBefore = await unread();
  const pat = issueCredential(db, { userId: p.benA.user.id, kind: 'pat', scopes: ['messages:read', 'events:read'] }).token;
  const api = async (path: string) => {
    const res = await p.a.app.request('/api/v1' + path, { headers: { authorization: 'Bearer ' + pat } });
    return { status: res.status, json: await res.json() as any };
  };
  const page = await api(`/conversations/${conv}/messages?limit=10`);
  const feed = (await api(`/workspaces/${p.ws}/events`)).json.nextCursor as string;
  const stream = await openStream(p.a.app, `/workspaces/${p.ws}/events/stream`, pat);
  const seq = n(db, 'SELECT max(seq) AS n FROM events');
  const tables = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '*_fts*'").map((t) => t.name);
  const counts = () => new Map(tables.map((t) => [t, n(db, `SELECT count(*) AS n FROM "${t}"`)]));
  const before = counts();

  await c.cycles(10);

  const contents = c.contents();
  assert.equal(contents.length, 1700);
  assert.ok(contents.every((t, i) => t === (i === 1305 ? 'edited here' : i === 7 ? contents[7] : 'm' + i)), 'in order, the edit kept, nothing twice');
  assert.deepEqual(all<{ id: number }>(db, 'SELECT id FROM conversation_messages WHERE conversation_id = ? AND obj_index >= 1300 ORDER BY obj_index', conv).map((r) => r.id), ids, 'the messages that were here are the same ones');
  assert.deepEqual([read(p.benA.user.id), read(p.catA.user.id)], [1399, 1699], 'both had read up to the same messages');
  const chatAfter = one<any>(db, 'SELECT last_active_at, last_obj_index FROM conversations WHERE id = ?', conv);
  assert.equal(chatAfter.last_active_at, chatBefore.last_active_at);
  assert.equal(chatAfter.last_obj_index, chatBefore.last_obj_index + 1300);
  assert.deepEqual(await unread(), unreadBefore);
  assert.equal(n(db, "SELECT json_extract(payload, '$.objIndex') AS n FROM twist_outbox WHERE status = 'paused'"), 1399, 'the read mark still means the same message');

  const changed = [...counts()].filter(([t, v]) => v !== before.get(t)).map(([t]) => t).filter((t) => !t.startsWith('search'));
  assert.deepEqual(changed.sort(), ['conversation_messages', 'events', 'import_id_map', 'mentions', 'twist_history', 'twist_sync_log'], 'no notification, digest, push, webhook or outbox row');
  assert.equal(n(db, "SELECT created_at - (SELECT posted_at FROM conversation_messages WHERE id = target_id) AS n FROM mentions WHERE target_type = 'message'"), 0, 'an old mention is as old as its message');
  assert.deepEqual([...new Set(all<{ type: string }>(db, 'SELECT type FROM events WHERE seq > ?', seq).map((e) => e.type))], ['conversation.renumbered']);

  const saved = (await ben.get(`/workspaces/${p.ws}/saved`)).json;
  assert.ok(JSON.stringify(saved).includes('"m1307"') || JSON.stringify(saved).includes('m1307'), 'the saved message is still that message');
  const listed = (await ben.get(`/conversations/${conv}/messages?afterObjIndex=1305&limit=1`)).json.messages[0];
  assert.equal(listed.id, ids[6]);
  assert.ok('🎉' in listed.reactions || JSON.stringify(listed.reactions).includes('🎉'), 'its reaction is still on it');
  const found = (await ben.get(`/workspaces/${p.ws}/search?q=m1250`)).json;
  assert.ok(JSON.stringify(found).includes('m1250'), 'old messages can be searched');

  // Clients: a list cursor from before is refused instead of skipping messages, and live channels say reload.
  assert.equal((await api(`/conversations/${conv}/messages?limit=10&cursor=${page.json.nextCursor}`)).status, 422);
  assert.equal((await api(`/conversations/${conv}/messages?limit=10`)).json.data[0].id, page.json.data[0].id);
  let streamed;
  do streamed = await stream.event(); while (streamed);
  const again = await openStream(p.a.app, `/workspaces/${p.ws}/events/stream?after=${feed}`, pat);
  assert.equal((await again.event())?.data.type, 'resync', 'a reconnect with a cursor from before is told to reload');
  await again.cancel();
  const resumed = await openStream(p.a.app, `/workspaces/${p.ws}/events/stream?after=${(await api(`/workspaces/${p.ws}/events`)).json.nextCursor}`, pat);
  assert.equal((await ben.post(`/conversations/${conv}/messages`, { content: 'new' })).status, 201);
  assert.equal((await resumed.event())?.data.type, 'message.created', 'one from after carries on');
  await resumed.cancel();
  assert.equal(contents.length + 1, c.contents().length);
  assert.equal(c.contents().at(-1), 'new');

  // A post made in Twist afterwards goes after it, and nothing is read again.
  c.write(1700, 1700, { end: now() + 5 });
  c.requests.length = 0;
  await p.cycle();
  await p.cycle();
  assert.equal(c.contents().at(-1), 'm1700');
  assert.ok(c.requests.every((u) => !u.searchParams.has('from_obj_index')), 'the repair is over');
  p.cleanup();
});

test('messages deleted in Twist leave gaps that are read once and then left alone', async () => {
  const c = await chat();
  c.write(0, 3999, { skip: (i) => i > 0 && (i % 10 === 3 || (i > 500 && i < 800)) });
  await c.cycles(30);
  const expected = Array.from({ length: 4000 }, (_, i) => i).filter((i) => !(i % 10 === 3 || (i > 500 && i < 800))).map((i) => 'm' + i);
  assert.deepEqual(c.contents(), expected);
  run(c.p.a.db, 'UPDATE twist_sync SET history_checked_at = NULL');
  c.requests.length = 0;
  for (let i = 0; i < 3; i++) await c.p.cycle();
  assert.equal(c.requests.filter((u) => u.searchParams.has('from_obj_index')).length, 0, 'known gaps are not asked for again');
  assert.deepEqual((await c.me()).history, { reading: false, missing: 0, since: null, text: null });
  c.p.cleanup();
});

test('a rate limit or a stop part way carries on from what is already here', async () => {
  const c = await shortChat(2500, 100);
  let allowed = 3;
  c.state.hook = async (_path, url, send) => {
    if (!url.searchParams.has('from_obj_index') || allowed-- > 0) return send();
    return new Response('{}', { status: 400 });
  };
  const r = await c.p.cycle();
  assert.equal(r.ok, true, "older history that can't be read doesn't fail the live sync");
  const part = c.contents().length;
  assert.ok(part > 100 && part < 2600, 'part of it is here: ' + part);
  assert.ok(c.contents().every((t, i, a) => i === 0 || Number(t.slice(1)) === Number(a[i - 1]!.slice(1)) + 1), 'in order, with no hole after the first one');
  const status = (await c.me()).history;
  assert.equal(status.missing, 2600 - part);
  assert.match(status.text, /messages are missing/);
  c.state.hook = null;
  c.requests.length = 0;
  run(c.p.a.db, 'UPDATE twist_history SET next_at = 0');
  await c.cycles(10);
  assert.equal(c.contents().length, 2600);
  const asked = c.requests.filter((u) => u.searchParams.has('from_obj_index')).map((u) => Number(u.searchParams.get('to_obj_index')));
  assert.ok(Math.max(...asked) <= 2600 - part, 'nothing that was here is read again');
  c.p.cleanup();
});

test("a chat that can't be read to its beginning yet isn't marked imported", async () => {
  const c = await chat();
  c.write(0, 2999);
  c.state.hook = async (_path, url, send) => (url.searchParams.has('from_obj_index') ? new Response('{}', { status: 400 }) : send());
  for (let i = 0; i < 3; i++) await c.p.cycle();
  const me = await c.me();
  assert.equal(me.dmsImportedAt, null);
  assert.equal(me.history.missing, 3000 - c.contents().length);
  c.state.hook = null;
  run(c.p.a.db, 'UPDATE twist_history SET next_at = 0');
  await c.cycles(5);
  await c.p.cycle();
  assert.ok((await c.me()).dmsImportedAt);
  assert.equal(c.contents().length, 3000);
  c.p.cleanup();
});

test("history Twist won't return is reported as missing, not as imported whole, and tried again later", async () => {
  const c = await chat();
  c.write(500, 700);
  await c.cycles(3);
  await c.p.cycle();
  const me = await c.me();
  assert.ok(me.dmsImportedAt, 'everything there is to read was read');
  assert.equal(me.history.reading, false);
  assert.equal(me.history.missing, 500);
  assert.equal(me.history.since, n(c.p.b.db, 'SELECT min(posted_at) AS n FROM conversation_messages WHERE conversation_id = ?', c.conv));
  assert.match(me.history.text, /^500 messages are missing; the Twist account only returned comments and messages posted since /);
  assert.equal(c.log("Imported a connected account's Twist conversations (%): 500 messages are missing%"), 1);
  const admin = (await c.p.A.admin.get(`/workspaces/${c.p.ws}/sync/twist`)).json;
  assert.equal(admin.status.history.missing, 500);
  c.requests.length = 0;
  await c.p.cycle();
  assert.equal(c.requests.filter((u) => u.searchParams.has('from_obj_index')).length, 0, 'not asked for every cycle');

  c.write(0, 499, { end: now() - 90 * 86400 });
  run(c.p.a.db, 'UPDATE twist_sync SET history_checked_at = history_checked_at - 8 * 86400');
  await c.cycles(3);
  assert.deepEqual(c.contents(), Array.from({ length: 701 }, (_, i) => 'm' + i));
  assert.equal((await c.me()).history.missing, 0);
  c.p.cleanup();
});

test('a Twist that ignores the positions asked for leaves the chat reported short', async () => {
  const c = await shortChat(600, 50);
  c.state.hook = async (_path, url, send) => {
    if (!url.searchParams.has('from_obj_index')) return send();
    const { app } = c.p.b;
    return app.request('/api/v3/conversation_messages/get?limit=20&conversation_id=' + c.conv, { headers: { authorization: 'Bearer ' + c.p.benToken } });
  };
  await c.p.cycle();
  assert.equal(c.contents().length, 50);
  assert.equal((await c.me()).history.missing, 600);
  assert.equal(c.log('%did not return the positions asked for%'), 1);
  c.p.cleanup();
});

test('a short chat nobody in it is connected for waits, and is read once someone connects', async () => {
  const c = await shortChat(300, 50);
  run(c.p.a.db, 'DELETE FROM twist_user_tokens');
  c.requests.length = 0;
  await c.p.cycle();
  assert.equal(c.reads(), 0, "nobody else's connection is used");
  assert.equal(c.contents().length, 50);
  c.p.connect(c.p.catA.user.id, c.p.catB.user.id, (await c.p.b.client().post('/auth/login', { email: 'cat@example.com', password: 'x' })).json?.token ?? c.p.benToken);
  run(c.p.a.db, 'UPDATE twist_history SET next_at = 0');
  await c.cycles(5);
  assert.equal(c.contents().length, 350);
  c.p.cleanup();
});

test('a long thread comes over whole, and one imported short repairs itself with its state', async () => {
  const p = await syncPair();
  const { db } = p.a;
  // Twist counts replies from 0, and Hidoki's own copy of its API from 1.
  const inner = p.engine.options.fetch!;
  p.engine.options.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    for (const k of ['from_obj_index', 'to_obj_index']) if (url.searchParams.has(k)) url.searchParams.set(k, String(Number(url.searchParams.get(k)) + 1));
    const res = await inner(url, init) as Response;
    if (!/\/(comments|threads)\/get(one)?$/.test(url.pathname) || !res.ok) return res;
    const shift = (r: any) => ({ ...r, ...(r.obj_index === undefined ? {} : { obj_index: r.obj_index - 1 }), ...(r.last_obj_index === undefined ? {} : { last_obj_index: r.last_obj_index - 1 }) });
    const body = await res.json() as any;
    return Response.json(Array.isArray(body) ? body.map(shift) : body.comment ? { comment: shift(body.comment) } : shift(body));
  }) as typeof fetch;
  await p.cycle();
  const at = now();
  const twist = (await p.B.admin.post(`/channels/${p.chB.id}/threads`, { title: 'Long', content: 'start' })).json.thread.id as number;
  const write = (from: number, to: number, end = at) => tx(p.b.db, () => {
    let id = n(p.b.db, 'SELECT coalesce(max(id), 0) AS n FROM comments');
    const insert = p.b.db.prepare('INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = from; i <= to; i++) insert.run(++id, twist, p.chB.id, p.B.workspace.id, p.benB.user.id, 'c' + i, end - (to - i), i);
    run(p.b.db, 'UPDATE threads SET last_obj_index = (SELECT max(obj_index) FROM comments WHERE thread_id = ?1), comment_count = (SELECT count(*) FROM comments WHERE thread_id = ?1), last_updated_at = ?2 WHERE id = ?1', twist, at);
  });
  const local = () => one<{ id: number }>(db, "SELECT local_id AS id FROM import_id_map WHERE kind = 'thread' AND source_id = ?", twist)!.id;
  const contents = () => all<{ content: string; i: number }>(db, 'SELECT content, obj_index AS i FROM comments WHERE thread_id = ? ORDER BY obj_index', local());
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await p.cycle();      if (!n(db, "SELECT count(*) AS n FROM twist_history WHERE status = 'open'")) return;
    }
    assert.fail('still reading');
  };
  // Twist counts 3,000 replies before the ones it has here: the first import can't get them.
  write(3001, 3200);
  await settle();
  assert.equal(contents().length, 200);
  const id = local();
  const t = () => one<any>(db, 'SELECT last_obj_index, comment_count, last_updated_at FROM threads WHERE id = ?', id);
  const first = t();
  run(db, 'INSERT INTO thread_user_state (thread_id, user_id, last_read_obj_index, in_inbox, updated_at) VALUES (?, ?, 150, 1, ?) ON CONFLICT DO UPDATE SET last_read_obj_index = 150', id, p.benA.user.id, now());
  run(db, 'INSERT INTO thread_user_state (thread_id, user_id, last_read_obj_index, in_inbox, updated_at) VALUES (?, ?, -1, 1, ?) ON CONFLICT DO UPDATE SET last_read_obj_index = -1', id, p.catA.user.id, now());
  run(db, "INSERT INTO inbox_triage (user_id, thread_id, version, bucket, reason, created_at) VALUES (?, ?, ?, 'respond', 'x', ?)", p.benA.user.id, id, first.last_obj_index, now());
  run(db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, user_id, payload, status, next_at, created_at) VALUES (?, 'thread_state', ?, 'set', ?, '{\"read\":true,\"objIndex\":150}', 'paused', 0, ?)", p.ws, id, p.benA.user.id, now());
  const list = await p.a.app.request(`/api/v1/threads/${id}/comments?limit=5&order=desc`, { headers: { authorization: 'Bearer ' + issueCredential(db, { userId: p.benA.user.id, kind: 'pat', scopes: ['threads:read'] }).token } });
  const cursor = ((await list.json()) as any).nextCursor as string;
  const seq = n(db, 'SELECT max(seq) AS n FROM events');

  write(1, 3000, at - 90 * 86400);
  run(db, 'UPDATE twist_sync SET history_checked_at = NULL');
  await settle();
  const rows = contents();
  assert.equal(rows.length, 3200);
  assert.ok(rows.every((r, i) => r.content === 'c' + (i + 1) && r.i === i + 1), 'every reply once, in order, after the post');
  const after = t();
  assert.deepEqual([after.last_obj_index, after.comment_count, after.last_updated_at], [3200, 3200, first.last_updated_at]);
  assert.equal(n(db, 'SELECT last_read_obj_index AS n FROM thread_user_state WHERE thread_id = ? AND user_id = ?', id, p.benA.user.id), 3150);
  assert.equal(n(db, 'SELECT last_read_obj_index AS n FROM thread_user_state WHERE thread_id = ? AND user_id = ?', id, p.catA.user.id), -1);
  assert.equal(n(db, 'SELECT version AS n FROM inbox_triage WHERE thread_id = ?', id), 3200);
  assert.equal(n(db, "SELECT json_extract(payload, '$.objIndex') AS n FROM twist_outbox WHERE status = 'paused'"), 3150);
  assert.deepEqual([...new Set(all<{ type: string }>(db, 'SELECT type FROM events WHERE seq > ?', seq).map((e) => e.type))], ['thread.renumbered']);
  const stale = await p.a.app.request(`/api/v1/threads/${id}/comments?limit=5&order=desc&cursor=${cursor}`, { headers: { authorization: 'Bearer ' + issueCredential(db, { userId: p.benA.user.id, kind: 'pat', scopes: ['threads:read'] }).token } });
  assert.equal(stale.status, 422);

  // The rotating recheck still sees an edit to an old reply of a long thread.
  run(p.b.db, "UPDATE comments SET content = 'fixed', last_edited_at = ? WHERE thread_id = ? AND obj_index = 12", now(), twist);
  p.engine.options.sweepEvery = 1;
  await p.cycle();
  assert.equal(contents()[11]!.content, 'fixed');
  p.cleanup();
});

test('a thread list longer than one cycle reads is finished over the next ones', async () => {
  const p = await syncPair();
  await p.cycle();
  const at = now() - 5000;
  tx(p.b.db, () => {
    let id = n(p.b.db, 'SELECT max(id) AS n FROM threads');
    for (let i = 0; i < 700; i++) {
      run(p.b.db, 'INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ++id, p.B.workspace.id, p.chB.id, p.B.user.id, 'old ' + i, 'x', at + i, at + i);
    }
  });
  run(p.a.db, 'UPDATE twist_sync SET threads_backlog = ? WHERE workspace_id = ?', JSON.stringify({ since: at - 1, before: at + 700 }), p.ws);
  const here = () => n(p.a.db, "SELECT count(*) AS n FROM threads WHERE title LIKE 'old %'");
  await p.cycle();
  assert.ok(here() > 0 && here() < 700, 'a part each cycle: ' + here());
  for (let i = 0; i < 5; i++) await p.cycle();
  assert.equal(here(), 700);
  assert.equal(one<any>(p.a.db, 'SELECT threads_backlog AS b FROM twist_sync')!.b, null);
  p.cleanup();
});
