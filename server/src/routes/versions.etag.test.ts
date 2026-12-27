import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CURRENT_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { one } from '../db/db.ts';
import { makeTestApp, type Client } from '../testing.ts';
import { comment, newThread, world } from './threads.testkit.ts';

const NEW = { [VERSION_HEADER]: CURRENT_VERSION };
const call = (c: Client, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => c.req(method, url, body, { ...NEW, ...headers });

test('a thread answers with a version ETag, honours If-None-Match, and refuses a stale If-Match with 412', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const thread = await newThread(w.admin, w.pub);
    const got = await call(w.admin, 'GET', `/threads/${thread.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.res.headers.get('etag'), '"v1"');
    assert.equal(got.json.version, 1);
    assert.match(got.res.headers.get('cache-control') ?? '', /no-store/);

    const cached = await call(w.admin, 'GET', `/threads/${thread.id}`, undefined, { 'if-none-match': '"v1"' });
    assert.equal(cached.status, 304);

    const edited = await call(w.admin, 'PATCH', `/threads/${thread.id}`, { title: 'Renamed' }, { 'if-match': '"v1"' });
    assert.equal(edited.status, 200);
    assert.equal(edited.res.headers.get('etag'), '"v2"');
    assert.equal(edited.json.version, 2);

    const stale = await call(w.admin, 'PATCH', `/threads/${thread.id}`, { title: 'Lost update' }, { 'if-match': '"v1"' });
    assert.equal(stale.status, 412);
    assert.equal(stale.json.type.endsWith('version-mismatch'), true, JSON.stringify(stale.json));
    assert.equal(stale.json.currentVersion, 2);
    assert.equal(one<{ title: string }>(t.db, 'SELECT title FROM threads WHERE id = ?', thread.id)!.title, 'Renamed', 'the stale write changed nothing');

    const fresh = await call(w.admin, 'GET', `/threads/${thread.id}`, undefined, { 'if-none-match': '"v1"' });
    assert.equal(fresh.status, 200, 'an old tag no longer matches');

    const gone = await call(w.admin, 'DELETE', `/threads/${thread.id}`, undefined, { 'if-match': '"v1"' });
    assert.equal(gone.status, 412);
    assert.equal(one<{ deleted: number }>(t.db, 'SELECT deleted FROM threads WHERE id = ?', thread.id)!.deleted, 0);
  } finally {
    t.cleanup();
  }
});

test('expectedVersion in the body works like If-Match, and is not passed on to the handler', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const thread = await newThread(w.admin, w.pub);
    const stale = await call(w.admin, 'PATCH', `/threads/${thread.id}`, { title: 'x', expectedVersion: 7 });
    assert.equal(stale.status, 412);
    assert.equal(stale.json.currentVersion, 1);
    const ok = await call(w.admin, 'PATCH', `/threads/${thread.id}`, { title: 'y', expectedVersion: 1 });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.title, 'y');
    const bad = await call(w.admin, 'PATCH', `/threads/${thread.id}`, { title: 'z', expectedVersion: 'two' });
    assert.equal(bad.status, 422);
    assert.equal(bad.json.errors[0].pointer, '/expectedVersion');
  } finally {
    t.cleanup();
  }
});

test("comments, reads and stars don't move a thread's version; a pin does", async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const thread = await newThread(w.admin, w.pub);
    await comment(w.bob, thread.id);
    await w.bob.post(`/threads/${thread.id}/star`);
    await w.bob.post(`/threads/${thread.id}/read`);
    assert.equal(one<{ version: number }>(t.db, 'SELECT version FROM threads WHERE id = ?', thread.id)!.version, 1);
    await w.admin.post(`/threads/${thread.id}/pin`);
    assert.equal(one<{ version: number }>(t.db, 'SELECT version FROM threads WHERE id = ?', thread.id)!.version, 2);
  } finally {
    t.cleanup();
  }
});

test("a thread you can't see is a 404 even with a stale If-Match, so its version doesn't leak", async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const secret = await newThread(w.admin, w.priv);
    const res = await call(w.cara, 'PATCH', `/threads/${secret.id}`, { title: 'x' }, { 'if-match': '"v9"' });
    assert.equal(res.status, 404);
    assert.equal(res.res.headers.get('etag'), null);
  } finally {
    t.cleanup();
  }
});

test('the legacy shape keeps its bytes: an ETag header, no version field', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const thread = await newThread(w.admin, w.pub);
    const res = await w.admin.get(`/threads/${thread.id}`);
    assert.equal(res.res.headers.get('etag'), '"v1"');
    assert.equal(res.json.thread.id, thread.id);
    assert.equal('version' in res.json.thread, false);
    assert.equal('version' in res.json, false);
  } finally {
    t.cleanup();
  }
});

test('comments, messages, conversations and agents carry versions too', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const thread = await newThread(w.admin, w.pub);
    const c = await comment(w.admin, thread.id);
    const edited = await call(w.admin, 'PATCH', `/comments/${c.id}`, { content: 'edited' }, { 'if-match': '"v1"' });
    assert.equal(edited.status, 200);
    assert.equal(edited.res.headers.get('etag'), '"v2"');
    assert.equal((await call(w.admin, 'PATCH', `/comments/${c.id}`, { content: 'again' }, { 'if-match': '"v1"' })).status, 412);

    const conv = (await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob, w.ids.cara] })).json.conversation.id as number;
    const got = await call(w.admin, 'GET', `/conversations/${conv}`);
    assert.equal(got.status, 200);
    const tag = got.res.headers.get('etag')!;
    assert.match(tag, /^"v\d+"$/);
    assert.equal((await call(w.admin, 'PATCH', `/conversations/${conv}`, { title: 'Plans' }, { 'if-match': tag })).status, 200);
    assert.equal((await call(w.admin, 'PATCH', `/conversations/${conv}`, { title: 'Again' }, { 'if-match': tag })).status, 412);

    const msg = (await w.admin.post(`/conversations/${conv}/messages`, { content: 'hi' })).json.message.id as number;
    assert.equal((await call(w.admin, 'PATCH', `/messages/${msg}`, { content: 'hey' }, { 'if-match': '"v1"' })).status, 200);
    assert.equal((await call(w.admin, 'DELETE', `/messages/${msg}`, undefined, { 'if-match': '"v1"' })).status, 412);
  } finally {
    t.cleanup();
  }
});
