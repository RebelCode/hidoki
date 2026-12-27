import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, run } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

async function setup() {
  const t = makeTestApp();
  const { admin: ada, user, workspace } = await setupAdmin(t);
  const admin = { client: ada, user, workspace };
  const ws = admin.workspace.id as number;
  const bo = await inviteUser(t, admin.client, ws, 'bo@example.com');
  const cy = await inviteUser(t, admin.client, ws, 'cy@example.com');
  // A conversation as it sits in the database: started here, imported, or a former group its others left.
  let next = 1000;
  const conv = (o: { id?: number; isPrivate?: boolean; title?: string; members?: number[]; posts?: number } = {}) => {
    const id = o.id ?? next++;
    const posts = o.posts ?? 0;
    run(t.db, 'INSERT INTO conversations (id, workspace_id, title, private, creator, created_at, last_active_at, last_obj_index) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      id, ws, o.title ?? null, o.isPrivate === false ? 0 : 1, admin.user.id, id, posts - 1);
    for (const uid of o.members ?? [admin.user.id, bo.user.id]) run(t.db, 'INSERT INTO conversation_users (conversation_id, user_id, last_read_obj_index) VALUES (?, ?, ?)', id, uid, posts - 1);
    for (let i = 0; i < posts; i++) {
      run(t.db, "INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, 'x', ?, ?)",
        id * 1000 + i, id, ws, admin.user.id, i + 1, i);
    }
    return id;
  };
  const listed = async (query = '') => ((await admin.client.get(`/workspaces/${ws}/conversations${query}`)).json.conversations as { id: number }[]).map((c) => c.id).sort((a, b) => a - b);
  const reopen = async (client = admin.client, other = bo.user.id) => (await client.post(`/workspaces/${ws}/conversations`, { userIds: [other] })).json.conversation.id as number;
  return { t, admin, bo, cy, ws, conv, listed, reopen };
}

test('starting a chat reopens the private one with the history, not an empty twin or a former group', async () => {
  const s = await setup();
  s.conv({ posts: 0 }); // the stray, with the lowest id
  s.conv({ isPrivate: false, posts: 9 }); // a former group
  const real = s.conv({ posts: 3 });
  assert.equal(await s.reopen(), real);
  assert.equal(await s.reopen(s.bo.client, s.admin.user.id), real);
});

test('one post in the stray does not move the chat away from the longer history', async () => {
  const s = await setup();
  s.conv({ posts: 1 });
  const real = s.conv({ posts: 5 });
  assert.equal(await s.reopen(), real);
});

test('with no posts anywhere the private chat wins, then the oldest', async () => {
  const s = await setup();
  s.conv({ isPrivate: false });
  const first = s.conv();
  s.conv();
  assert.equal(await s.reopen(), first);
});

test('the empty twin is left out of the list, and nothing is deleted', async () => {
  const s = await setup();
  const stray = s.conv();
  const real = s.conv({ posts: 3 });
  const titled = s.conv({ title: 'Plans' });
  const former = s.conv({ isPrivate: false });
  const withCy = s.conv({ members: [s.admin.user.id, s.cy.user.id] });
  assert.deepEqual(await s.listed(), [real, titled, former, withCy]);
  assert.deepEqual(await s.listed('?archived=all'), [real, titled, former, withCy]);
  assert.equal((await s.admin.client.get(`/conversations/${stray}`)).status, 200);
  assert.equal(all(s.t.db, 'SELECT id FROM conversations').length, 5);
});

test('an empty chat stays listed when the only other one with history is a former group or has another person', async () => {
  const s = await setup();
  const empty = s.conv();
  const former = s.conv({ isPrivate: false, posts: 2 });
  const withCy = s.conv({ members: [s.admin.user.id, s.cy.user.id], posts: 2 });
  assert.deepEqual(await s.listed(), [empty, former, withCy]);
});

test('the list pages past a hidden chat without losing or repeating one', async () => {
  const s = await setup();
  const kept = [s.conv({ posts: 2 })];
  s.conv();
  kept.push(s.conv({ title: 'a' }), s.conv({ title: 'b' }));
  const seen: number[] = [];
  let cursor = '';
  do {
    const res = (await s.admin.client.req('GET', `/workspaces/${s.ws}/conversations?limit=1${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, undefined, { 'Hidoki-Version': '2026-11-24' })).json;
    seen.push(...(res.data ?? res.conversations).map((c: { id: number }) => c.id));
    cursor = res.nextCursor ?? '';
  } while (cursor && seen.length < 10);
  assert.deepEqual(seen.sort((a, b) => a - b), kept);
});

test('a first post in the hidden chat brings it back for both people', async () => {
  const s = await setup();
  const stray = s.conv();
  s.conv({ posts: 3 });
  const res = await s.admin.client.post(`/conversations/${stray}/messages`, { content: 'still here' });
  assert.equal(res.status, 201);
  assert.ok((await s.listed()).includes(stray));
  const told = all<{ object_id: number; audience: string }>(s.t.db, "SELECT object_id, audience FROM events WHERE type = 'conversation.updated'")
    .filter((e) => e.object_id === stray).flatMap((e) => JSON.parse(e.audience).users as number[]);
  assert.deepEqual(new Set(told), new Set([s.admin.user.id, s.bo.user.id]));
});
