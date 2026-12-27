import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { indexMessage, reindexWorkspace } from '../services/search-index.ts';
import { makeTestApp } from '../testing.ts';
import { comment, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

function conversation(ws: number, id: number, userIds: number[], content: string, messageId: number) {
  const now = Math.floor(Date.now() / 1000);
  t.db.prepare('INSERT INTO conversations (id, workspace_id, creator, created_at, last_active_at, last_obj_index) VALUES (?, ?, ?, ?, ?, 0)')
    .run(id, ws, userIds[0]!, now, now);
  for (const uid of userIds) t.db.prepare('INSERT INTO conversation_users (conversation_id, user_id) VALUES (?, ?)').run(id, uid);
  t.db.prepare('INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, 0)')
    .run(messageId, id, ws, userIds[0]!, content, now);
  indexMessage(t.db, { id: messageId, workspace_id: ws, conversation_id: id, content });
}

const kinds = (res: { json: { results: { kind: string; id: number }[] } }) => res.json.results.map((r) => `${r.kind}:${r.id}`).sort();

test('search never returns content from channels or conversations the user cannot see', async () => {
  const w = await world(t);
  const open = await newThread(w.admin, w.pub, { title: 'Pelican roadmap', content: 'public pelican notes' });
  const oc = await comment(w.cara, open.id, { content: 'pelican feedback from cara' });
  const secret = await newThread(w.admin, w.priv, { title: 'Pelican salaries', content: 'private pelican numbers' });
  const sc = await comment(w.bob, secret.id, { content: 'pelican raise' });
  const room = await newThread(w.admin, w.guestRoom, { title: 'Pelican client', content: 'guest pelican room' });
  conversation(w.ws, 501, [w.ids.admin, w.ids.bob], 'pelican direct message', 7001);
  conversation(w.ws, 502, [w.ids.cara, w.ids.guest], 'pelican guest chat', 7002);

  const q = `/workspaces/${w.ws}/search?q=pelican`;
  assert.deepEqual(kinds(await w.admin.get(q)), [`comment:${oc.id}`, `comment:${sc.id}`, 'message:7001',
    `thread:${open.id}`, `thread:${room.id}`, `thread:${secret.id}`].sort());
  assert.deepEqual(kinds(await w.bob.get(q)), [`comment:${oc.id}`, `comment:${sc.id}`, 'message:7001',
    `thread:${open.id}`, `thread:${secret.id}`].sort());
  assert.deepEqual(kinds(await w.cara.get(q)), [`comment:${oc.id}`, 'message:7002', `thread:${open.id}`].sort());
  assert.deepEqual(kinds(await w.guest.get(q)), ['message:7002', `thread:${room.id}`].sort());
  assert.deepEqual(kinds(await w.dan.get(q)), [`comment:${oc.id}`, `thread:${open.id}`].sort());

  assert.deepEqual(kinds(await w.cara.get(`${q}&channelId=${w.priv}`)), [], 'a channel filter cannot widen access');
  assert.deepEqual(kinds(await w.cara.get(`${q}&conversationId=501`)), []);
  assert.deepEqual(kinds(await w.guest.get(`${q}&channelId=${w.pub}`)), []);

  await w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.admin] });
  assert.deepEqual(kinds(await w.bob.get(q)), [`comment:${oc.id}`, 'message:7001', `thread:${open.id}`].sort(), 'removal takes effect at once');

  const outsider = t.client();
  assert.equal((await outsider.get(q)).status, 401);
});

test("an excerpt leaves out a post's buttons, and their words still find it", async () => {
  const w = await world(t);
  const url = 'https://shop.example/orders/15';
  const parts = [{ type: 'text', markdown: 'Status: Completed' }, { type: 'actions', elements: [{ type: 'link_button', label: 'View order', url }] }];
  const content = `Status: Completed\n\n[View order](${url})`;
  const order = await newThread(w.bob, w.pub, { title: 'Order 15', content });
  const plain = await newThread(w.bob, w.pub, { title: 'Notes', content: `See [View order](${url})` });
  const c = await comment(w.bob, plain.id, { content });
  t.db.prepare('UPDATE threads SET parts = ? WHERE id = ?').run(JSON.stringify(parts), order.id);
  t.db.prepare('UPDATE comments SET parts = ? WHERE id = ?').run(JSON.stringify(parts), c.id);
  for (const sort of ['relevance', 'newest']) {
    const snippets = async (q: string) => {
      const { results } = (await w.admin.get(`/workspaces/${w.ws}/search?q=${q}&sort=${sort}`)).json;
      return Object.fromEntries(results.map((r: any) => [r.title + ' ' + r.kind, r.snippet]));
    };
    assert.deepEqual(await snippets('order'), {
      'Order 15 thread': 'Status: Completed', 'Notes comment': 'Status: Completed', 'Notes thread': 'See View <mark>order</mark>',
    }, sort);
    assert.deepEqual(await snippets('completed'), { 'Order 15 thread': 'Status: <mark>Completed</mark>', 'Notes comment': 'Status: <mark>Completed</mark>' }, sort);
  }
});

test('search filters, snippet highlighting, edits and deletes keep the index current', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub, { title: 'Quarterly kiwi report', content: 'The <b>kiwi</b> numbers & more' });
  const c = await comment(w.cara, th.id, { content: 'kiwi looks good' });
  const q = (extra = '') => w.admin.get(`/workspaces/${w.ws}/search?q=kiwi${extra}`);

  const all = (await q()).json.results;
  const threadHit = all.find((r: any) => r.kind === 'thread');
  assert.equal(threadHit.title, 'Quarterly kiwi report');
  assert.equal(threadHit.channelId, w.pub);
  assert.equal(threadHit.threadId, th.id);
  assert.equal(threadHit.creator, w.ids.bob);
  assert.match(threadHit.snippet, /<mark>kiwi<\/mark>/);
  assert.doesNotMatch(threadHit.snippet, /<b>/, 'content is escaped, only <mark> is markup');
  const commentHit = all.find((r: any) => r.kind === 'comment');
  assert.deepEqual([commentHit.id, commentHit.threadId, commentHit.title], [c.id, th.id, 'Quarterly kiwi report']);

  assert.deepEqual(kinds(await q(`&authorId=${w.ids.cara}`)), [`comment:${c.id}`]);
  assert.deepEqual(kinds(await q(`&after=${th.postedAt + 1000}`)), []);
  assert.deepEqual(kinds(await q(`&before=${th.postedAt + 1000}`)).length, 2);
  assert.deepEqual(kinds(await w.admin.get(`/workspaces/${w.ws}/search?q=kiw`)).length, 2, 'prefix match on the last term');
  assert.deepEqual((await w.admin.get(`/workspaces/${w.ws}/search?q=%22%20OR%20*`)).json.results, [], 'FTS syntax is neutralised');

  await w.cara.patch(`/comments/${c.id}`, { content: 'mango instead' });
  assert.deepEqual(kinds(await q()), [`thread:${th.id}`]);
  assert.deepEqual(kinds(await w.admin.get(`/workspaces/${w.ws}/search?q=mango`)), [`comment:${c.id}`]);
  await w.admin.del(`/comments/${c.id}`);
  assert.deepEqual(kinds(await w.admin.get(`/workspaces/${w.ws}/search?q=mango`)), []);
  await w.bob.del(`/threads/${th.id}`);
  assert.deepEqual(kinds(await q()), []);

  const counts = reindexWorkspace(t.db, w.ws);
  assert.deepEqual(counts, { threads: 0, comments: 0, messages: 0 });
  await newThread(w.bob, w.pub, { title: 'kiwi again' });
  assert.deepEqual(reindexWorkspace(t.db, w.ws), { threads: 1, comments: 0, messages: 0 });
  assert.equal((await q()).json.results.length, 1);
});

test('search narrows by result type, thread title keywords and the person it was sent to', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub, { title: 'Quarterly papaya report', content: 'papaya numbers' });
  const c = await comment(w.cara, th.id, { content: 'papaya looks good' });
  const other = await newThread(w.bob, w.pub, { title: 'Lunch plans', content: 'papaya salad on friday' });
  conversation(w.ws, 601, [w.ids.admin, w.ids.dan], 'papaya direct note', 8001);
  const q = async (extra: string) => kinds(await w.admin.get('/workspaces/' + w.ws + '/search?q=papaya' + extra));

  assert.deepEqual(await q('&kinds=thread'), ['thread:' + th.id, 'thread:' + other.id].sort());
  assert.deepEqual(await q('&kinds=message'), ['message:8001']);
  assert.deepEqual(await q('&kinds=thread,comment'), ['comment:' + c.id, 'thread:' + th.id, 'thread:' + other.id].sort());

  assert.deepEqual(await q('&title=quarterly'), ['comment:' + c.id, 'thread:' + th.id].sort());
  assert.deepEqual(await q('&title=QUARTERLY%20report'), ['comment:' + c.id, 'thread:' + th.id].sort());
  assert.deepEqual(await q('&title=quarterly%20lunch'), []);
  assert.deepEqual(await q('&title=%25'), [], 'a percent sign is a character, not a wildcard');

  assert.deepEqual(await q('&toId=' + w.ids.cara), ['comment:' + c.id, 'thread:' + th.id].sort());
  assert.deepEqual(await q('&toId=' + w.ids.dan), ['message:8001']);
  assert.deepEqual(kinds(await w.dan.get('/workspaces/' + w.ws + '/search?q=papaya&toId=' + w.ids.dan)), ['message:8001']);
  assert.deepEqual(kinds(await w.cara.get('/workspaces/' + w.ws + '/search?q=papaya&toId=' + w.ids.dan)), [], 'the filter never widens what the caller can read');
});

test('the title filter folds case and accents beyond ASCII', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub, { title: 'Über-Planung 2027', content: 'mango schedule' });
  const other = await newThread(w.bob, w.pub, { title: 'Lunch plans', content: 'mango salad' });
  const q = async (title: string) => kinds(await w.admin.get(`/workspaces/${w.ws}/search?q=mango&title=${encodeURIComponent(title)}`));
  assert.deepEqual(await q('über'), ['thread:' + th.id]);
  assert.deepEqual(await q('ÜBER'), ['thread:' + th.id]);
  assert.deepEqual(await q('uber planung'), ['thread:' + th.id]);
  assert.deepEqual(await q('uber 2027 a b c d e f g h i j k planung'), [], 'every term applies, none is dropped');
  assert.deepEqual(await q('über lunch'), []);
  assert.deepEqual((await q('lunch')), ['thread:' + other.id], 'control: another title still matches');
});
