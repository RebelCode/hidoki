import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const isGet = (init?: RequestInit) => (init?.method ?? 'GET') === 'GET';
const editStatus = (p: any, kind: string, local: number) =>
  one<any>(p.a.db, "SELECT status FROM twist_outbox WHERE kind = ? AND local_id = ? AND op = 'update' ORDER BY id DESC", kind, local)?.status;

async function rewrite(res: Response, fn: (j: any) => any) {
  const j = fn(await res.json());
  return new Response(JSON.stringify(j), { status: res.status, headers: { 'content-type': 'application/json' } });
}

const LISTS = ['/threads/get', '/comments/get', '/conversation_messages/get'];

async function pair() {
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (isGet(init) && p.failing && path.endsWith(p.failing)) return new Response('{}', { status: 403 });
      const res = await send();
      if (!isGet(init) || !res.ok) return res;
      if (p.hidden?.size && LISTS.some((l) => path.endsWith(l))) return rewrite(res, (rows: any[]) => rows.filter((r) => !p.hidden.has(r.id)));
      if (p.count !== undefined && (path.endsWith('/threads/get') || path.endsWith('/threads/getone'))) {
        return rewrite(res, (j: any) => {
          for (const t of Array.isArray(j) ? j : [j]) if (t?.id === p.countFor) t.comment_count = p.count;
          return j;
        });
      }
      if (p.stuck && path.endsWith('/conversation_messages/get')) return rewrite(res, (rows: any[]) => (rows.length ? Array(100).fill(rows[0]) : rows));
      return res;
    },
  });
  p.hidden = new Set<number>();
  return p;
}

async function reply(p: any) {
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread;
  await p.cycle();
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'one' })).json.comment;
  await p.cycle();
  return { t, c, rc: remoteOf(p, 'comment', c.id) };
}

const remoteText = (p: any, table: string, id: number) => one<any>(p.b.db, `SELECT content FROM ${table} WHERE id = ?`, id)?.content;
const localText = (p: any, table: string, id: number) => one<any>(p.a.db, `SELECT content FROM ${table} WHERE id = ?`, id)?.content;
const age = (db: any, table: string, id: number) => run(db, `UPDATE ${table} SET last_edited_at = ? WHERE id = ?`, now() - 60, id);

test('m16-2a. a reply edited later in Twist and missing from the listing is read directly before a queued edit is sent; the later Twist edit wins', async () => {
  const p = await pair();
  const { c, rc } = await reply(p);
  p.hidden.add(rc);
  assert.equal((await p.A.admin.patch(`/comments/${c.id}`, { content: 'edited here' })).status, 200);
  assert.equal((await p.twist('comments/update', { id: rc, content: 'edited in Twist later' })).status, 200);
  age(p.a.db, 'comments', c.id);
  await p.cycle();
  assert.equal(remoteText(p, 'comments', rc), 'edited in Twist later', 'the newer Twist edit is not overwritten');
  assert.equal(localText(p, 'comments', c.id), 'edited in Twist later', 'the newer Twist edit is brought in');
  assert.equal(editStatus(p, 'comment', c.id), 'superseded');
  p.cleanup();
});

test('m16-2b. control: when the edit here is the later one, it is sent after the direct read', async () => {
  const p = await pair();
  const { c, rc } = await reply(p);
  p.hidden.add(rc);
  await p.A.admin.patch(`/comments/${c.id}`, { content: 'edited here later' });
  await p.twist('comments/update', { id: rc, content: 'edited in Twist first' });
  age(p.b.db, 'comments', rc);
  await p.cycle();
  assert.equal(remoteText(p, 'comments', rc), 'edited here later');
  assert.equal(editStatus(p, 'comment', c.id), 'done');
  p.cleanup();
});

test('m16-2c. a queued thread edit checks the thread directly first; the later Twist edit wins', async () => {
  const p = await pair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  p.hidden.add(tw);
  await p.A.admin.patch(`/threads/${t.id}`, { content: 'thread edited here' });
  await p.twist('threads/update', { id: tw, content: 'thread edited in Twist later' });
  age(p.a.db, 'threads', t.id);
  await p.cycle();
  assert.equal(remoteText(p, 'threads', tw), 'thread edited in Twist later');
  assert.equal(localText(p, 'threads', t.id), 'thread edited in Twist later');
  assert.equal(editStatus(p, 'thread', t.id), 'superseded');
  p.cleanup();
});

test('m16-2d. a queued message edit checks the message directly first; the later Twist edit wins', async () => {
  const p = await pair();
  const conv = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id] })).json.conversation;
  const msg = (await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'dm' })).json.message;
  await p.cycle();
  const rm = remoteOf(p, 'message', msg.id);
  assert.ok(rm, 'the message reached Twist');
  p.hidden.add(rm);
  assert.equal((await p.A.admin.patch(`/messages/${msg.id}`, { content: 'dm edited here' })).status, 200);
  assert.equal((await p.twist('conversation_messages/update', { id: rm, content: 'dm edited in Twist later' })).status, 200);
  age(p.a.db, 'conversation_messages', msg.id);
  await p.cycle();
  assert.equal(remoteText(p, 'conversation_messages', rm), 'dm edited in Twist later');
  assert.equal(localText(p, 'conversation_messages', msg.id), 'dm edited in Twist later');
  assert.equal(editStatus(p, 'message', msg.id), 'superseded');
  p.cleanup();
});

test('m16-2e. a failed direct read defers the queued edit; it is sent once the read works', async () => {
  const p = await pair();
  const { c, rc } = await reply(p);
  p.failing = '/comments/getone';
  await p.A.admin.patch(`/comments/${c.id}`, { content: 'edited here' });
  await p.cycle();
  assert.equal(remoteText(p, 'comments', rc), 'one', 'nothing is written while Twist cannot be read');
  assert.equal(editStatus(p, 'comment', c.id), 'pending');
  p.failing = undefined;
  run(p.a.db, "UPDATE twist_outbox SET next_at = 0 WHERE status = 'pending'");
  await p.cycle();
  assert.equal(remoteText(p, 'comments', rc), 'edited here', 'control: sent once the read works');
  p.cleanup();
});

test('m16-2f. a reply deleted in Twist wins over a queued edit here', async () => {
  const p = await pair();
  const { c, rc } = await reply(p);
  p.hidden.add(rc);
  await p.A.admin.patch(`/comments/${c.id}`, { content: 'edited here' });
  await p.twist('comments/remove', { id: rc });
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM comments WHERE id = ?', c.id).deleted, 1);
  assert.equal(editStatus(p, 'comment', c.id), 'superseded');
  p.cleanup();
});

test('m16-3a. a reply listing that ends incomplete is reported in sync status, not as success, until it reads in full', async () => {
  const p = await pair();
  const { t } = await reply(p);
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'two' });
  await p.cycle();
  p.countFor = remoteOf(p, 'thread', t.id);
  p.count = 5;
  p.engine.dirtySet(p.ws).threads.add(p.countFor);
  const r = await p.cycle();
  assert.equal(r.ok, false, 'an incomplete read is not reported as success');
  assert.match(r.error ?? '', /incomplete/i);
  const status = (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`)).json.status;
  assert.match(status.lastError ?? '', /incomplete/i);
  const again = await p.cycle();
  assert.equal(again.ok, false, 'the thread is read again next time and still reported');
  p.count = undefined;
  const fixed = await p.cycle();
  assert.equal(fixed.ok, true, 'control: once the listing is complete the cycle succeeds');
  p.cleanup();
});

test('m16-3b. a message listing stuck on one second is reported in sync status, not as success', async () => {
  const p = await pair();
  const conv = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id] })).json.conversation;
  await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'dm' });
  assert.equal((await p.cycle()).ok, true, 'control: a normal cycle succeeds');
  p.stuck = true;
  p.engine.dirtySet(p.ws).conversations.add(remoteOf(p, 'conversation', conv.id));
  const r = await p.cycle();
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /incomplete/i);
  p.cleanup();
});

test('m17-2. a Twist edit that restores the original text still beats an older queued edit here', async () => {
  const p = await pair();
  const { c, rc } = await reply(p);
  p.hidden.add(rc);
  assert.equal((await p.A.admin.patch(`/comments/${c.id}`, { content: 'edited here' })).status, 200);
  assert.equal((await p.twist('comments/update', { id: rc, content: 'tried in Twist' })).status, 200);
  assert.equal((await p.twist('comments/update', { id: rc, content: 'one' })).status, 200);
  age(p.a.db, 'comments', c.id);
  await p.cycle();
  assert.equal(remoteText(p, 'comments', rc), 'one', 'the newer Twist revert is not overwritten');
  assert.equal(localText(p, 'comments', c.id), 'one', 'the revert is brought in');
  assert.equal(editStatus(p, 'comment', c.id), 'superseded');
  p.cleanup();
});
