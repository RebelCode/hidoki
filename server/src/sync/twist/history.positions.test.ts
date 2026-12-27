import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../../auth/credentials.ts';
import { now, run } from '../../db/db.ts';
import { syncedChat } from './history.testkit.ts';

type Chat = Awaited<ReturnType<typeof syncedChat>>;

function client(c: Chat, version?: string) {
  const token = issueCredential(c.db, { userId: c.p.benA.user.id, kind: 'pat', scopes: ['messages:read', 'threads:read', 'channels:read'] }).token;
  return async (path: string, prefix = '/api/v1') => {
    const res = await c.p.a.app.request(prefix + path, { headers: { authorization: 'Bearer ' + token, ...(version ? { 'hidoki-version': version } : {}) } });
    return { status: res.status, json: await res.json() as any };
  };
}

// A chat of 400 messages whose first 300 come over late: a client that had read all 100 saved position 99.
async function renumbered() {
  const c = await syncedChat(400, { config: { twistCompat: true } });
  c.lose(0, 299);
  const v1 = client(c);
  const before = await v1(`/conversations/${c.local()}/messages?limit=1`);
  assert.equal(before.json.data[0].objIndex, 99, 'control: the position a client saved');
  await c.cycle(3);
  assert.equal(c.contents().length, 400, 'control: repaired');
  return { c, saved: 99, newest: before.json.data[0].id as number };
}

test("a client polling from a position saved before older messages were put in doesn't get them as new", async () => {
  const { c, saved, newest } = await renumbered();
  const id = c.local();
  for (const version of [undefined, 'legacy']) {
    const api = client(c, version);
    for (const path of [`/conversations/${id}/messages?afterObjIndex=${saved}`, `/conversations/${id}/transcript?format=json&sinceObjIndex=${saved}`]) {
      const r = await api(path);
      assert.equal(r.status, 409, path + ' ' + version);
      assert.equal(version ? r.json.error.code : r.json.code, 'positions_changed');
      assert.match(version ? r.json.error.message : r.json.detail, /read the newest ones without (after|since)ObjIndex/);
      assert.equal((await api(path)).status, 409, 'asking again changes nothing');
    }
    // What the answer says to do works, and so does polling from there.
    const page = await api(`/conversations/${id}/messages?limit=1`);
    const last = (page.json.data ?? page.json.messages)[0];
    assert.deepEqual([last.id, last.objIndex], [newest, 399]);
    const next = await api(`/conversations/${id}/messages?afterObjIndex=399`);
    assert.deepEqual([next.status, (next.json.data ?? next.json.messages).length], [200, 0]);
  }
  assert.equal((await c.p.benA.client.post(`/conversations/${id}/messages`, { content: 'new' })).status, 201);
  assert.deepEqual((await client(c)(`/conversations/${id}/messages?afterObjIndex=399`)).json.data.map((m: any) => m.content), ['new']);
  c.p.cleanup();
});

test('reading a repaired chat from the start works, and so do the apps people are signed in to', async () => {
  const { c, saved } = await renumbered();
  const api = client(c);
  const seen: string[] = [];
  let cursor = '';
  do {
    const r = await api(`/conversations/${c.local()}/messages?afterObjIndex=-1&limit=150${cursor && '&cursor=' + cursor}`);
    assert.equal(r.status, 200);
    seen.push(...r.json.data.map((m: any) => m.content));
    cursor = r.json.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, c.contents());
  assert.equal((await c.p.benA.client.get(`/conversations/${c.local()}/messages?afterObjIndex=${saved}`)).status, 200);
  c.p.cleanup();
});

test('a position from before is refused by the Twist-compatible API too, which still reads everything else', async () => {
  const { c, saved } = await renumbered();
  const twist = client(c);
  const id = c.local();
  const stale = await twist(`/conversation_messages/get?conversation_id=${id}&from_obj_index=${saved + 1}`, '/api/v3');
  assert.equal(stale.status, 409);
  assert.match(stale.json.error_string, /from_obj_index=100/);
  assert.equal((await twist(`/conversation_messages/get?conversation_id=${id}&from_obj_index=400`, '/api/v3')).json.length, 0);
  const range = await twist(`/conversation_messages/get?conversation_id=${id}&from_obj_index=20&to_obj_index=40`, '/api/v3');
  assert.deepEqual(range.json.map((m: any) => m.obj_index), Array.from({ length: 21 }, (_, i) => 20 + i));
  // Newer than a time is no position: it means the same as before, wherever the posts are.
  const at = range.json[0].posted_ts;
  assert.equal((await twist(`/conversation_messages/get?conversation_id=${id}&newer_than_ts=${at}&limit=5`, '/api/v3')).json[0].obj_index, 21);
  assert.equal((await twist(`/conversation_messages/getone?id=${range.json[3].id}`, '/api/v3')).json.obj_index, 23);
  c.p.cleanup();
});

test('comments, thread transcripts and the Twist-compatible replies refuse a position from before', async () => {
  const c = await syncedChat(5, { config: { twistCompat: true } });
  const thread = (await c.p.benA.client.post(`/channels/${c.p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread.id as number;
  for (let i = 0; i < 12; i++) assert.equal((await c.p.benA.client.post(`/threads/${thread}/comments`, { content: 'c' + i })).status, 201);
  const api = client(c);
  const ask = async (after: number) => [(await api(`/threads/${thread}/comments?afterObjIndex=${after}`)).status, (await client(c, 'legacy')(`/threads/${thread}/comments?afterObjIndex=${after}`)).status,
    (await api(`/threads/${thread}/transcript?sinceObjIndex=${after}`)).status, (await api(`/comments/get?thread_id=${thread}&from_obj_index=${after + 1}`, '/api/v3')).status];
  assert.deepEqual(await ask(6), [200, 200, 200, 200], 'control: nothing moved');
  // Replies 3 to 8 were moved up by 4.
  run(c.db, "INSERT INTO twist_history (workspace_id, kind, local_id, status, renumbered, stale_from, stale_to, updated_at) VALUES (?, 'comment', ?, 'done', 1, 3, 8, ?)", c.p.ws, thread, now());
  assert.deepEqual(await ask(2), [200, 200, 200, 200], 'before the ones that moved');
  assert.deepEqual(await ask(3), [409, 409, 409, 409]);
  assert.deepEqual(await ask(8), [409, 409, 409, 409]);
  assert.deepEqual(await ask(9), [200, 200, 200, 200], 'no post had this position before');
  c.p.cleanup();
});

test('after a repair the Twist-compatible API answers from the newest position on', async () => {
  const c = await syncedChat(50, { config: { twistCompat: true } });
  c.lose(5, 5);
  await c.cycle(3);
  assert.equal(c.contents().length, 50, 'control: repaired');
  const get = (from: number) => client(c)(`/conversation_messages/get?conversation_id=${c.local()}&from_obj_index=${from}`, '/api/v3');
  const newest = await get(49);
  assert.deepEqual([newest.status, newest.json.map((m: any) => m.content)], [200, ['m49']]);
  const past = await get(50);
  assert.deepEqual([past.status, past.json], [200, []]);
  assert.equal((await get(48)).status, 409, 'control: one before it is still in doubt');
  c.p.cleanup();
});
