import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run, tx } from '../../db/db.ts';
import { mergeBaseline, userBaseline, WHOLE_THREAD_UNREAD } from './store.ts';
import { syncPair } from './testkit.ts';

const THREAD_PATHS = /\/api\/v3\/(threads|comments|inbox)\//;

function shift(v: any): any {
  if (Array.isArray(v)) return v.map(shift);
  if (!v || typeof v !== 'object') return v;
  const out: any = {};
  for (const [k, x] of Object.entries(v)) out[k] = (k === 'obj_index' || k === 'last_obj_index') && typeof x === 'number' && x >= 0 ? x - 1 : shift(x);
  return out;
}

async function twistLikePair() {
  const holder: { b?: any; userId?: number } = {};
  const sent: { path: string; body: any }[] = [];
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (!THREAD_PATHS.test(path)) return send();
      let res: Response;
      if (/threads\/mark_(read|unread)$/.test(path)) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        sent.push({ path: path.replace('/api/v3/', ''), body });
        const fwd = typeof body.obj_index === 'number' ? { ...body, obj_index: body.obj_index + 1 } : body;
        res = await holder.b.app.request(path, { ...init, body: JSON.stringify(fwd) });
        if (res.ok && path.endsWith('mark_unread') && typeof body.obj_index === 'number') {
          run(holder.b.db, 'UPDATE thread_user_state SET last_read_obj_index = ? WHERE thread_id = ? AND user_id = ?', body.obj_index, body.id, holder.userId!);
        }
      } else res = await send();
      const text = await res.text();
      if (!text) return new Response(text, { status: res.status, headers: res.headers });
      let json: any;
      try { json = JSON.parse(text); } catch { return new Response(text, { status: res.status, headers: res.headers }); }
      return new Response(JSON.stringify(shift(json)), { status: res.status, headers: { 'content-type': 'application/json' } });
    },
  });
  holder.b = p.b;
  holder.userId = p.benB.user.id;
  p.sent = sent;
  return p;
}

const remoteOf = (p: any, local: number) => one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'thread' AND local_id = ?", local)?.source_id as number;
const stateOf = (db: any, threadId: number, userId: number) =>
  one<any>(db, 'SELECT s.last_read_obj_index AS r, t.last_obj_index AS last FROM threads t LEFT JOIN thread_user_state s ON s.thread_id = t.id AND s.user_id = ? WHERE t.id = ?', userId, threadId);
const setRead = (db: any, threadId: number, userId: number, read: number) => run(db,
  `INSERT INTO thread_user_state (thread_id, user_id, last_read_obj_index, in_inbox, updated_at) VALUES (?, ?, ?, 1, ?)
   ON CONFLICT(thread_id, user_id) DO UPDATE SET last_read_obj_index = excluded.last_read_obj_index, in_inbox = 1`, threadId, userId, read, now());

async function importedReadThread(replies: number) {
  const p = await twistLikePair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Imported', content: 'x' })).json.thread;
  await p.cycle();
  for (let i = 0; i < replies; i++) {
    await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'reply ' + i });
    await p.cycle();
  }
  const rt = remoteOf(p, t.id);
  const last = stateOf(p.a.db, t.id, p.benA.user.id).last;
  setRead(p.a.db, t.id, p.benA.user.id, last);
  setRead(p.b.db, rt, p.benB.user.id, stateOf(p.b.db, rt, p.benB.user.id).last);
  tx(p.a.db, () => mergeBaseline(p.a.db, p.ws, p.benA.user.id, 'thread', t.id, { read: last - 1 }));
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  p.engine.options.sweepEvery = 1;
  await p.cycle();
  const local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.equal(local.r, local.last, 'control: read here after a pull');
  return { p, t, rt };
}

const viaTwist = async (p: any, path: string, body: object) => {
  const res = await p.engine.options.fetch('https://twist.test/api/v3/' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + p.benToken, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status as number, json: (await res.json().catch(() => null)) as any };
};
const unreadHere = (p: any, t: any) => { const s = stateOf(p.a.db, t.id, p.benA.user.id); return s.r < s.last; };
const readHere = (p: any, t: any) => stateOf(p.a.db, t.id, p.benA.user.id).r;
const readThere = (p: any, rt: number) => stateOf(p.b.db, rt, p.benB.user.id).r;
const baseRead = (p: any, t: any) => userBaseline(p.a.db, p.ws, p.benA.user.id, 'thread', t.id).read;

async function twistUnreadComesBack(p: any, t: any, rt: number, objIndex: number, expectRead: number, expectBase: number) {
  assert.equal((await viaTwist(p, 'threads/mark_unread', { id: rt, obj_index: objIndex })).status, 200);
  const unread = (await viaTwist(p, 'threads/get_unread', { workspace_id: p.B.workspace.id })).json.find((x: any) => x.thread_id === rt);
  assert.equal(unread?.obj_index, objIndex, 'control: Twist reports the unread position back exactly');
  for (let i = 0; i < 3; i++) {
    await p.cycle();
    assert.equal(readHere(p, t), expectRead, 'read position here, cycle ' + i);
  }
  assert.equal(baseRead(p, t), expectBase);
  await p.twist('threads/mark_read', { id: rt }, p.benToken);
  await p.cycle();
  assert.ok(!unreadHere(p, t), 'a later read in Twist comes back');
}

for (const replies of [0, 1]) {
  const label = replies ? 'a thread with a reply' : 'a thread with no replies';

  test(`m21-1. ${label} marked wholly unread in Twist (-1) becomes wholly unread here and stays so`, async () => {
    const { p, t, rt } = await importedReadThread(replies);
    await twistUnreadComesBack(p, t, rt, -1, -1, WHOLE_THREAD_UNREAD);
    p.cleanup();
  });

  test(`m21-2. ${label} marked unread here reaches Twist at the exact position, and a later read there comes back`, async () => {
    const { p, t, rt } = await importedReadThread(replies);
    assert.equal((await p.benA.client.post(`/threads/${t.id}/unread`, {})).status, 200);
    const expected = replies ? 0 : -1;
    assert.equal(readHere(p, t), expected, 'control: read position here after mark unread');
    await p.cycle();
    const sent = p.sent.filter((s: any) => s.path === 'threads/mark_unread');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.obj_index, expected, replies ? 'only the reply is unread in Twist' : 'the whole thread is unread in Twist');
    assert.equal(readThere(p, rt), expected, 'Twist read position');
    for (let i = 0; i < 3; i++) {
      await p.cycle();
      assert.equal(readHere(p, t), expected, 'read position here, cycle ' + i);
    }
    assert.equal(baseRead(p, t), replies ? -1 : WHOLE_THREAD_UNREAD);
    await p.twist('threads/mark_read', { id: rt }, p.benToken);
    await p.cycle();
    assert.ok(!unreadHere(p, t), 'a read in Twist comes back');
    p.cleanup();
  });

  test(`m21-3. ${label} read here stays read after its read reaches Twist`, async () => {
    const { p, t, rt } = await importedReadThread(replies);
    assert.equal((await viaTwist(p, 'threads/mark_unread', { id: rt, obj_index: -1 })).status, 200);
    await p.cycle();
    assert.equal(readHere(p, t), -1, 'control: wholly unread here');
    await p.benA.client.post(`/threads/${t.id}/read`, {});
    await p.cycle();
    assert.equal(readThere(p, rt), stateOf(p.b.db, rt, p.benB.user.id).last, 'read in Twist');
    for (let i = 0; i < 3; i++) {
      await p.cycle();
      assert.ok(!unreadHere(p, t), 'still read here, cycle ' + i);
    }
    p.cleanup();
  });
}

test('m21-4. a thread with a reply where only the reply is unread in Twist (0) keeps its root read here', async () => {
  const { p, t, rt } = await importedReadThread(1);
  await twistUnreadComesBack(p, t, rt, 0, 0, -1);
  p.cleanup();
});

test('m23-1. mark unread sends the first unread reply\'s own Twist position when replies synced in different orders', async () => {
  const { p, t, rt } = await importedReadThread(0);
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'A from here' });
  assert.equal((await p.twist('comments/add', { thread_id: rt, content: 'B from Twist' }, p.benToken)).status, 200);
  await p.cycle();
  await p.cycle();
  const local = (await p.A.admin.get(`/threads/${t.id}/comments`)).json.comments.map((c: any) => c.content);
  assert.deepEqual(local, ['A from here', 'B from Twist'], 'control: Hidoki order');
  p.sent.length = 0;
  assert.equal((await p.benA.client.post(`/threads/${t.id}/unread`, {})).status, 200);
  await p.cycle();
  const sent = p.sent.filter((s: any) => s.path === 'threads/mark_unread');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.obj_index, 0, 'B is reply 0 in Twist, so only B is marked unread there');
  p.cleanup();
});
