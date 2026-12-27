import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const isGet = (init?: RequestInit) => (init?.method ?? 'GET') === 'GET';

async function rewrite(res: Response, fn: (j: any) => any) {
  const j = fn(await res.json());
  return new Response(JSON.stringify(j), { status: res.status, headers: { 'content-type': 'application/json' } });
}

async function threeReplies(opts: { pageCap?: number; staleCount?: number; hide?: () => number | undefined; failGetone?: () => number | undefined } = {}) {
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (p.blockEdits && path.endsWith('/comments/update')) return new Response('{}', { status: 429, headers: { 'retry-after': '600' } });
      if (isGet(init) && path.endsWith('/comments/getone') && opts.failGetone?.() !== undefined) return new Response('{}', { status: 403 });
      const res = await send();
      if (!p.armed || !isGet(init) || !res.ok) return res;
      if (path.endsWith('/comments/get')) {
        return rewrite(res, (rows: any[]) => {
          const kept = rows.filter((c) => c.id !== opts.hide?.());
          return opts.pageCap ? kept.sort((a, b) => b.posted_ts - a.posted_ts).slice(0, opts.pageCap) : kept;
        });
      }
      if (opts.staleCount !== undefined && (path.endsWith('/threads/get') || path.endsWith('/threads/getone'))) {
        return rewrite(res, (j: any) => {
          for (const t of Array.isArray(j) ? j : [j]) if (t?.id === p.tw) t.comment_count = opts.staleCount;
          return j;
        });
      }
      return res;
    },
  });
  p.t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread;
  await p.cycle();
  p.tw = remoteOf(p, 'thread', p.t.id);
  p.c = [];
  for (const text of ['one', 'two', 'three']) {
    p.c.push((await p.A.admin.post(`/threads/${p.t.id}/comments`, { content: text })).json.comment);
    await p.cycle();
  }
  p.remote = p.c.map((c: any) => remoteOf(p, 'comment', c.id));
  p.b.db.prepare('UPDATE comments SET posted_at = posted_at - ? WHERE id = ?').run(30, p.remote[0]);
  p.b.db.prepare('UPDATE comments SET posted_at = posted_at - ? WHERE id = ?').run(20, p.remote[1]);
  p.b.db.prepare('UPDATE comments SET posted_at = posted_at - ? WHERE id = ?').run(10, p.remote[2]);
  p.repull = async () => {
    p.engine.dirtySet(p.ws).threads.add(p.tw);
    await p.cycle();
  };
  return p;
}

const deletedHere = (p: any, local: number) => one<any>(p.a.db, 'SELECT deleted FROM comments WHERE id = ?', local).deleted;
const editStatus = (p: any, local: number) => one<any>(p.a.db, "SELECT status FROM twist_outbox WHERE kind = 'comment' AND local_id = ? AND op = 'update' ORDER BY id DESC", local)?.status;

test('m15-3a. a reply added in Twist after the thread was read does not make the oldest reply look deleted, and its queued edit stays queued', async () => {
  const p = await threeReplies({ pageCap: 3, staleCount: 3 });
  await p.twist('comments/add', { thread_id: p.tw, content: 'four, added in Twist' });
  p.blockEdits = true;
  const res = await p.A.admin.patch(`/comments/${p.c[0].id}`, { content: 'one, edited here' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  p.armed = true;
  await p.repull();
  assert.equal(deletedHere(p, p.c[0].id), 0, 'the oldest reply still exists in Twist and stays here');
  assert.notEqual(editStatus(p, p.c[0].id), 'superseded', 'its queued edit is not thrown away');
  assert.ok(one<any>(p.a.db, "SELECT 1 FROM comments WHERE content LIKE 'four%'"), 'the new reply came in');
  p.cleanup();
});

test('m15-3b. a mapped reply missing from the listing is read again before it is deleted; a failed read holds it', async () => {
  let hidden: number | undefined;
  let failing: number | undefined;
  const p = await threeReplies({ hide: () => hidden, failGetone: () => failing, staleCount: 2 });
  p.armed = true;
  hidden = p.remote[1];
  failing = p.remote[1];
  await p.repull();
  assert.equal(deletedHere(p, p.c[1].id), 0, 'a failed read keeps the reply');
  failing = undefined;
  await p.repull();
  assert.equal(deletedHere(p, p.c[1].id), 0, 'Twist still has it, so it stays');
  hidden = undefined;
  await p.twist('comments/remove', { id: p.remote[1] });
  await p.repull();
  assert.equal(deletedHere(p, p.c[1].id), 1, 'control: a reply really deleted in Twist is deleted here');
  assert.equal(deletedHere(p, p.c[0].id), 0);
  p.cleanup();
});
