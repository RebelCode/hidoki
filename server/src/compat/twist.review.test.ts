import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { extraUser, seed as seedKit, v3 as v3Kit } from './twist.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ twistCompat: true })));
afterEach(() => t.cleanup());

const seed = () => seedKit(t);
const v3 = (method: string, path: string, o: Parameters<typeof v3Kit>[3] = {}) => v3Kit(t, method, path, o);

test('inaccessible and missing comments and messages look the same', async () => {
  const s = await seed();
  const priv = (await s.admin.post('/workspaces/' + s.ws + '/channels', { name: 'Private', public: false })).json.channel;
  const th = (await s.admin.post('/channels/' + priv.id + '/threads', { title: 'Secret', content: 'x' })).json.thread;
  const cm = (await s.admin.post('/threads/' + th.id + '/comments', { content: 'hidden' })).json.comment;
  const cara = await extraUser(t, s, 'cara@example.com');
  const conv = (await s.admin.post('/workspaces/' + s.ws + '/conversations', { userIds: [cara.id] })).json.conversation;
  const msg = (await s.admin.post('/conversations/' + conv.id + '/messages', { content: 'dm' })).json.message;

  const same = async (real: string, missing: string, o: Record<string, unknown> = {}) => {
    const a = await v3('POST', real, { token: s.bobToken, json: o });
    const b = await v3('POST', missing, { token: s.bobToken, json: o });
    assert.deepEqual([a.status, a.json], [b.status, b.json], real);
    assert.equal(a.status, 404);
  };
  const g = async (real: string, missing: string) => {
    const a = await v3('GET', real, { token: s.bobToken });
    const b = await v3('GET', missing, { token: s.bobToken });
    assert.deepEqual([a.status, a.json], [b.status, b.json], real);
    assert.equal(a.status, 404);
  };
  await g('comments/getone?id=' + cm.id, 'comments/getone?id=99999');
  await g('conversation_messages/getone?id=' + msg.id, 'conversation_messages/getone?id=99999');
  await same('reactions/get', 'reactions/get', { comment_id: cm.id });
  const a = await v3('POST', 'reactions/get', { token: s.bobToken, json: { comment_id: cm.id } });
  const b = await v3('POST', 'reactions/get', { token: s.bobToken, json: { comment_id: 99999 } });
  assert.deepEqual([a.status, a.json], [b.status, b.json]);
  await same('comments/update', 'comments/update', { id: cm.id, content: 'z' });
});

test('the incoming hook publishes on POST only', async () => {
  const s = await seed();
  const created = await s.admin.post(`/workspaces/${s.ws}/webhooks/incoming`, { name: 'Deploys', channelId: s.channel.id });
  const token = (created.json.url as string).split('/hooks/')[1];
  const count = () => (t.db.prepare('SELECT count(*) AS n FROM threads WHERE title = ?').get('Via GET') as any).n as number;
  const viaGet = await v3('GET', `integration_incoming/post_data?install_id=1&install_token=${token}&title=Via%20GET&content=x`);
  assert.ok(viaGet.status >= 400, 'GET is refused');
  assert.equal(count(), 0);
  const viaPost = await v3('POST', `integration_incoming/post_data?install_id=1&install_token=${token}`, { form: { title: 'Via GET', content: 'x' } });
  assert.equal(viaPost.status, 200);
  const viaHeader = await v3Kit(t, 'POST', 'integration_incoming/post_data', { json: { title: 'Via GET', content: 'y' } });
  assert.equal(viaHeader.status, 400, 'no token, no post');
  assert.equal(count(), 1);
});

test('closing while commenting is one operation: a refused close leaves no comment', async () => {
  const s = await seed();
  const guest = await extraUser(t, s, 'guest@example.com', 'GUEST');
  await s.admin.put('/channels/' + s.channel.id + '/members', { userIds: [s.ada, s.bob, guest.id] });
  const th = (await s.admin.post('/channels/' + s.channel.id + '/threads', { title: 'T', content: 'c' })).json.thread;
  const res = await v3('POST', 'comments/add', { token: guest.token, json: { thread_id: th.id, content: 'sneaky', thread_action: 'close' } });
  assert.equal(res.status, 403);
  const n = (t.db.prepare('SELECT count(*) AS n FROM comments WHERE thread_id = ?').get(th.id) as any).n;
  assert.equal(n, 0, 'no comment was written');
  assert.equal((await v3('GET', 'threads/getone?id=' + th.id, { token: s.adminToken })).json.closed, false);
  const ok = await v3('POST', 'comments/add', { token: s.bobToken, json: { thread_id: th.id, content: 'ok', thread_action: 'close' } });
  assert.equal(ok.status, 200);
  assert.equal((await v3('GET', 'threads/getone?id=' + th.id, { token: s.adminToken })).json.closed, true);
});

test('batch validates every item and reports bad ones individually', async () => {
  const s = await seed();
  const add = { method: 'POST', url: 'http://localhost/api/v3/threads/add', body: new URLSearchParams({ channel_id: String(s.channel.id), title: 'Batched', content: 'c' }).toString() };
  const items = [add, null, { method: 'POST', url: 123 }, { method: 'DELETE', url: 'http://localhost/api/v3/threads/remove' }, 'nope', { method: 'GET', url: 'http://[bad' }];
  const res = await v3('POST', 'batch', { token: s.adminToken, form: { requests: JSON.stringify(items) } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.map((r: any) => r.code), [200, 400, 400, 400, 400, 400]);
  assert.equal((t.db.prepare('SELECT count(*) AS n FROM threads WHERE title = ?').get('Batched') as any).n, 1);
});

test('real groups with the reserved ids 1 and 2 stay addressable', async () => {
  const s = await seed();
  const group = (await s.admin.post('/workspaces/' + s.ws + '/groups', { name: 'Core', userIds: [s.bob] })).json.group;
  assert.equal(group.id, 1);
  const listed = await v3('GET', 'groups/get?workspace_id=' + s.ws, { token: s.adminToken });
  const wireId = listed.json[0].id;
  assert.ok(wireId > 2, 'wire id does not collide with the audience ids');
  assert.equal((await v3('GET', 'groups/getone?id=' + wireId, { token: s.adminToken })).json.name, 'Core');
  const th = await v3('POST', 'threads/add', { token: s.adminToken, json: { channel_id: s.channel.id, title: 'G', content: `hi [Core](twist-group-mention://${wireId})`, groups: [wireId] } });
  const row = t.db.prepare('SELECT groups, content FROM threads WHERE id = ?').get(th.json.id) as any;
  assert.deepEqual(JSON.parse(row.groups), [1]);
  assert.equal(row.content, 'hi [Core](mention://group/1)');
  assert.deepEqual(th.json.groups, [wireId]);
  assert.deepEqual(th.json.direct_group_mentions, [wireId]);
  assert.equal(th.json.content, `hi [Core](twist-group-mention://${wireId})`);
});

test('comment and message bounds apply before the page limit', async () => {
  const s = await seed();
  const th = (await s.admin.post('/channels/' + s.channel.id + '/threads', { title: 'Long', content: 'c' })).json.thread;
  const conv = (await s.admin.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.bob] })).json.conversation;
  const insC = t.db.prepare('INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insM = t.db.prepare('INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, ?)');
  t.db.exec('BEGIN');
  for (let i = 1; i <= 520; i++) insC.run(100000 + i, th.id, s.channel.id, s.ws, s.ada, 'c' + i, 1_000_000 + i, i);
  for (let i = 0; i < 260; i++) insM.run(200000 + i, conv.id, s.ws, s.ada, 'm' + i, 2_000_000 + i, i);
  t.db.exec('COMMIT');
  t.db.prepare('UPDATE threads SET last_obj_index = 520, comment_count = 520 WHERE id = ?').run(th.id);
  t.db.prepare('UPDATE conversations SET last_obj_index = 259 WHERE id = ?').run(conv.id);

  const newer = await v3('GET', `comments/get?thread_id=${th.id}&newer_than_ts=${1_000_000 + 510}&limit=100`, { token: s.adminToken });
  assert.deepEqual(newer.json.map((c: any) => c.content), Array.from({ length: 10 }, (_, i) => 'c' + (511 + i)));
  const older = await v3('GET', `conversation_messages/get?conversation_id=${conv.id}&older_than_ts=${2_000_000 + 5}&limit=100`, { token: s.adminToken });
  assert.deepEqual(older.json.map((m: any) => m.content), ['m0', 'm1', 'm2', 'm3', 'm4']);
});

test('search pages with a cursor and reports has_more', async () => {
  const s = await seed();
  const second = (await s.admin.post('/workspaces/' + s.ws + '/channels', { name: 'Two', public: true })).json.channel;
  const third = (await s.admin.post('/workspaces/' + s.ws + '/channels', { name: 'Three', public: true })).json.channel;
  for (const [i, ch] of [s.channel, second, third, s.channel, second].entries()) {
    await s.admin.post('/channels/' + ch.id + '/threads', { title: 'zebra ' + i, content: 'zebra body' });
  }
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const res = await v3('GET', `search?workspace_id=${s.ws}&query=zebra&limit=2${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`, { token: s.adminToken });
    seen.push(...res.json.items.map((i: any) => i.id));
    if (!res.json.has_more) break;
    assert.ok(res.json.next_cursor_mark, 'a cursor comes with has_more');
    cursor = res.json.next_cursor_mark;
  }
  assert.equal(seen.length, 5);
  assert.equal(new Set(seen).size, 5, 'no repeats across pages');
  const filtered = await v3('GET', `search?workspace_id=${s.ws}&query=zebra&channel_ids=${s.channel.id},${second.id}&limit=3`, { token: s.adminToken });
  assert.equal(filtered.json.items.length, 3);
  assert.equal(filtered.json.has_more, true, 'four matches in two channels, three returned');
  assert.ok(filtered.json.items.every((i: any) => [s.channel.id, second.id].includes(i.channel_id)));
});

test('only real mention links count as mentions', async () => {
  const s = await seed();
  const plain = await v3('POST', 'threads/add', { token: s.adminToken, json: { channel_id: s.channel.id, title: 'P', content: 'text twist-mention://' + s.bob + ' more' } });
  assert.deepEqual(plain.json.direct_mentions, []);
  assert.equal(plain.json.content, 'text twist-mention://' + s.bob + ' more');
  assert.equal((t.db.prepare('SELECT content FROM threads WHERE id = ?').get(plain.json.id) as any).content, 'text twist-mention://' + s.bob + ' more');
  const linked = await v3('POST', 'threads/add', { token: s.adminToken, json: { channel_id: s.channel.id, title: 'L', content: `[Bob](twist-mention://${s.bob})` } });
  assert.deepEqual(linked.json.direct_mentions, [s.bob]);
  const escaped = `\\[Bob\\](mention://user/${s.bob})`;
  const inert = await v3('POST', 'threads/add', { token: s.adminToken, json: { channel_id: s.channel.id, title: 'E', content: escaped } });
  assert.deepEqual([inert.json.direct_mentions, inert.json.content, inert.json.snippet], [[], escaped, `[Bob](mention://user/${s.bob})`]);
});
