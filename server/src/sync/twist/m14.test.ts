import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one, run } from '../../db/db.ts';
import { putMap } from './store.ts';
import { syncPair } from './testkit.ts';

const n = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const held = async (p: any) => (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/quarantine`)).json.items[0];
const review = (p: any, id: number, body: object) => p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${id}`, body);
const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');

async function heldComment() {
  let dropped = 0;
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (p.duringReview && path.endsWith('/comments/get') && (init?.method ?? 'GET') === 'GET') {
        p.duringReview = false;
        await p.rescan();
      }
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
  p.c = (await p.A.admin.post(`/threads/${p.t.id}/comments`, { content: 'held text' })).json.comment;
  await p.cycle();
  p.arm = false;
  p.original = one<any>(p.b.db, "SELECT id FROM comments WHERE content = 'held text'").id;
  run(p.a.db, 'UPDATE twist_sends SET created_at = created_at - 300');
  run(p.b.db, 'UPDATE comments SET posted_at = posted_at - 300');
  let bump = 0;
  p.rescan = async () => {
    bump += 5;
    run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', Math.floor(Date.now() / 1000) + bump, p.tw);
    await p.cycle();
  };
  return p;
}

test('m14-6a. a pull that runs while an admin review is reading Twist holds the accepted reply as a candidate, and resend is refused', async () => {
  const p = await heldComment();
  await p.twist('comments/update', { id: p.original, content: 'edited in Twist' });
  const item = await held(p);
  assert.deepEqual(item.candidates, [], 'the accepted reply has not been seen yet');
  p.duringReview = true;
  const res = await review(p, item.id, { action: 'resend', confirmNone: true, ruledOut: [] });
  assert.equal(p.duringReview, false, 'the pull ran during the review scan');
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM comments WHERE content = 'edited in Twist'"), 0, 'the pull imported the accepted reply as a separate post');
  assert.equal(res.status, 409, JSON.stringify(res.json));
  const again = await held(p);
  assert.deepEqual(again.candidates.map((c: any) => c.id), [p.original]);
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE thread_id = ? AND deleted = 0", p.tw), 1, 'nothing was posted twice');
  p.cleanup();
});

test('m14-6b. a reply in the send window already brought in here as a separate post blocks resend with a mapping collision', async () => {
  const p = await heldComment();
  const dup = (await p.A.admin.post(`/threads/${p.t.id}/comments`, { content: 'held text' })).json.comment;
  run(p.a.db, "UPDATE twist_outbox SET status = 'done' WHERE kind = 'comment' AND local_id = ?", dup.id);
  putMap(p.a.db, p.ws, 'comment', p.original, dup.id, { origin: 'twist' });
  const item = await held(p);
  const res = await review(p, item.id, { action: 'resend', confirmNone: true, ruledOut: item.candidates.map((c: any) => c.id) });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.error.code, 'mapping_collision');
  assert.equal(one<any>(p.a.db, 'SELECT status FROM twist_sends WHERE id = ?', item.id).status, 'quarantined');
  p.cleanup();
});

test('m14-6c. control: a reply sent by another Hidoki send in the same window does not block resend', async () => {
  const p = await heldComment();
  await p.twist('comments/update', { id: p.original, content: 'something else' });
  const other = (await p.A.admin.post(`/threads/${p.t.id}/comments`, { content: 'other' })).json.comment;
  run(p.a.db, "UPDATE twist_outbox SET status = 'done' WHERE kind = 'comment' AND local_id = ?", other.id);
  putMap(p.a.db, p.ws, 'comment', p.original, other.id, { origin: 'hidoki' });
  const item = await held(p);
  const res = await review(p, item.id, { action: 'resend', confirmNone: true, ruledOut: item.candidates.map((c: any) => c.id) });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  p.cleanup();
});

test('m14-7a. resend is refused when the ruled-out set is not exactly the current candidate list', async () => {
  const p = await heldComment();
  await p.twist('comments/update', { id: p.original, content: 'something else' });
  await p.rescan();
  const item = await held(p);
  assert.deepEqual(item.candidates.map((c: any) => c.id), [p.original]);
  const extra = await review(p, item.id, { action: 'resend', confirmNone: true, ruledOut: [p.original, p.original + 1000] });
  assert.equal(extra.status, 409, JSON.stringify(extra.json));
  assert.equal(extra.json.error.code, 'candidates_changed');
  const stale = await review(p, item.id, { action: 'resend', confirmNone: true, ruledOut: [] });
  assert.equal(stale.status, 409, JSON.stringify(stale.json));
  const ok = await review(p, item.id, { action: 'resend', confirmNone: true, ruledOut: [p.original] });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  p.cleanup();
});
