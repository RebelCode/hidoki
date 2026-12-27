import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, run, type DB } from '../db/db.ts';
import { registeredRoutes } from '../api/registry.ts';
import { makeApiApp } from '../api/testkit.ts';
import { CURRENT_VERSION, VERSION_HEADER } from '../api/versions.ts';
import type { ChannelRow } from '../db/rows.ts';
import { inviteUser, setupAdmin } from '../testing.ts';
import { createThreadRecord } from './threads.ts';

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };
const NEW = { [VERSION_HEADER]: CURRENT_VERSION };

async function call(app: App, method: string, path: string, opts: { bearer?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { 'x-requested-with': 'hidoki', ...opts.headers };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(`/api/v1${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, json };
}

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace, token } = await setupAdmin(t as any);
  const channel = async (name: string) => (await admin.post(`/workspaces/${workspace.id}/channels`, { name })).json.channel.id as number;
  return { t, admin, user, ws: workspace.id as number, main: await channel('Main'), other: await channel('Other'), session: token };
}

const count = (db: DB, table: string) => (one<{ n: number }>(db, `SELECT count(*) AS n FROM ${table}`) as { n: number }).n;

// P6's 0038 adds these; until it lands the tests add them the way it will.
function addAuthorStampColumns(db: DB) {
  for (const table of ['threads', 'comments', 'conversation_messages']) {
    const cols = all<{ name: string }>(db, `PRAGMA table_info(${table})`).map((c) => c.name);
    if (!cols.includes('ai')) run(db, `ALTER TABLE ${table} ADD COLUMN ai INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes('via_client_id')) run(db, `ALTER TABLE ${table} ADD COLUMN via_client_id INTEGER`);
  }
}

const SCOPES: Record<string, string[]> = {
  listChannelThreads: ['threads:read'],
  createThread: ['threads:write'],
  getThread: ['threads:read'],
  updateThread: ['threads:write'],
  deleteThread: ['threads:write'],
  pinThread: ['threads:write'],
  unpinThread: ['threads:write'],
  closeThread: ['threads:write'],
  reopenThread: ['threads:write'],
  moveThread: ['threads:write'],
  starThread: ['inbox:write', 'threads:read'],
  unstarThread: ['inbox:write', 'threads:read'],
  markThreadDone: ['inbox:write', 'threads:read'],
  markThreadUndone: ['inbox:write', 'threads:read'],
  markThreadRead: ['inbox:write', 'threads:read'],
  markThreadUnread: ['inbox:write', 'threads:read'],
  muteThread: ['inbox:write', 'threads:read'],
  listComments: ['threads:read'],
  createComment: ['threads:write'],
  updateComment: ['threads:write'],
  deleteComment: ['threads:write'],
  addReaction: ['reactions:write'],
  removeReaction: ['reactions:write'],
  getThreadTranscript: ['threads:read'],
};
const WITH_BODY = ['createThread', 'updateThread', 'moveThread', 'markThreadRead', 'markThreadUnread', 'muteThread', 'createComment', 'updateComment', 'addReaction', 'removeReaction'];

test('thread, comment, reaction and transcript routes are registry operations with schemas and scopes', async () => {
  const { t } = await setup();
  try {
    const entries = new Map(registeredRoutes(t.api).map((e) => [e.spec.operationId, e]));
    for (const [id, scopes] of Object.entries(SCOPES)) {
      const e = entries.get(id);
      assert.ok(e, `${id} is in the registry`);
      assert.deepEqual([...(e.spec.scopes ?? [])].sort(), [...scopes].sort(), id);
      assert.ok(e.spec.responses && Object.keys(e.spec.responses).length > 0, `${id} declares its output`);
      if (WITH_BODY.includes(id)) assert.ok(e.spec.body, `${id} declares its input`);
      if (e.spec.path.includes(':id')) assert.ok(e.spec.params, `${id} declares its path params`);
    }
    for (const id of ['listChannelThreads', 'listComments', 'getThreadTranscript', 'getThread']) assert.ok(entries.get(id)!.spec.query, id);
  } finally {
    t.cleanup();
  }
});

test('a scoped PAT refused on thread routes under P1 now gets exactly its scopes', async () => {
  const { t, admin, user, main } = await setup();
  try {
    const thread = (await admin.post(`/channels/${main}/threads`, { title: 'Plan', content: 'Ship it' })).json.thread;
    const reader = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    const list = await call(t.app, 'GET', `/channels/${main}/threads`, { bearer: reader });
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.equal(list.json.object, 'list');
    assert.ok(list.json.data.some((x: any) => x.id === thread.id && x.object === 'thread'));
    const one_ = await call(t.app, 'GET', `/threads/${thread.id}`, { bearer: reader });
    assert.equal(one_.status, 200);
    assert.equal(one_.json.object, 'thread');
    assert.equal(one_.json.title, 'Plan');
    assert.equal((await call(t.app, 'GET', `/threads/${thread.id}/comments`, { bearer: reader })).status, 200);

    const threads = count(t.db, 'threads');
    const refused = await call(t.app, 'POST', `/channels/${main}/threads`, { bearer: reader, body: { title: 'No', content: 'x' } });
    assert.equal(refused.status, 403);
    assert.equal(refused.json.code, 'insufficient_scope');
    assert.equal(refused.headers.get('www-authenticate'), 'Bearer error="insufficient_scope", scope="threads:write"');
    assert.equal(count(t.db, 'threads'), threads, 'nothing written');
    const star = await call(t.app, 'POST', `/threads/${thread.id}/star`, { bearer: reader, body: {} });
    assert.equal(star.status, 403);
    assert.equal(star.json.scope, 'inbox:write');
    const react = await call(t.app, 'POST', '/reactions', { bearer: reader, body: { targetType: 'thread', targetId: thread.id, emoji: '👍' } });
    assert.equal(react.status, 403);
    assert.equal(react.json.scope, 'reactions:write');

    const writer = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'threads:write'] });
    const created = await call(t.app, 'POST', `/channels/${main}/threads`, { bearer: writer, body: { title: 'Yes', content: 'x' } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.object, 'thread');
    const comment = await call(t.app, 'POST', `/threads/${created.json.id}/comments`, { bearer: writer, body: { content: 'first' } });
    assert.equal(comment.status, 201);
    assert.equal(comment.json.object, 'comment');
    assert.equal((await call(t.app, 'PATCH', `/comments/${comment.json.id}`, { bearer: writer, body: { content: 'edited' } })).json.content, 'edited');
    assert.equal((await call(t.app, 'DELETE', `/comments/${comment.json.id}`, { bearer: writer })).status, 200);
    assert.equal((await call(t.app, 'POST', `/threads/${created.json.id}/star`, { bearer: writer, body: {} })).json.scope, 'inbox:write');

    const inbox = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'inbox:write'] });
    const starred = await call(t.app, 'POST', `/threads/${thread.id}/star`, { bearer: inbox, body: {} });
    assert.equal(starred.status, 200);
    assert.equal(starred.json.starred, true);
    assert.equal((await call(t.app, 'POST', `/threads/${thread.id}/done`, { bearer: inbox, body: {} })).status, 200);

    const reacter = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'reactions:write'] });
    const reacted = await call(t.app, 'POST', '/reactions', { bearer: reacter, body: { targetType: 'thread', targetId: thread.id, emoji: '👍' } });
    assert.equal(reacted.status, 200, JSON.stringify(reacted.json));
    assert.deepEqual(reacted.json.reactions['👍'], [user.id]);
    const blind = t.mint(user.id, { kind: 'pat', scopes: ['reactions:write'] });
    const unread = await call(t.app, 'POST', '/reactions', { bearer: blind, body: { targetType: 'thread', targetId: thread.id, emoji: '🎉' } });
    assert.equal(unread.status, 403, 'reacting reads the target, so it needs its read scope');
    assert.equal(unread.json.scope, 'threads:read');
  } finally {
    t.cleanup();
  }
});

test('a channel-limited credential reads and writes only its channels, including a move destination', async () => {
  const { t, admin, user, main, other } = await setup();
  try {
    const elsewhere = (await admin.post(`/channels/${other}/threads`, { title: 'Elsewhere', content: 'x' })).json.thread;
    const limited = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'threads:write'], channelIds: [main] });
    assert.equal((await call(t.app, 'GET', `/channels/${main}/threads`, { bearer: limited })).status, 200);
    for (const path of [`/channels/${other}/threads`, `/threads/${elsewhere.id}`, `/threads/${elsewhere.id}/comments`, `/threads/${elsewhere.id}/transcript`]) {
      assert.equal((await call(t.app, 'GET', path, { bearer: limited })).status, 404, path);
    }
    const comments = count(t.db, 'comments');
    assert.equal((await call(t.app, 'POST', `/threads/${elsewhere.id}/comments`, { bearer: limited, body: { content: 'leak' } })).status, 404);
    assert.equal((await call(t.app, 'POST', `/channels/${other}/threads`, { bearer: limited, body: { title: 'leak', content: 'x' } })).status, 404);
    assert.equal(count(t.db, 'comments'), comments);
    const mine = await call(t.app, 'POST', `/channels/${main}/threads`, { bearer: limited, body: { title: 'Mine', content: 'x' } });
    assert.equal(mine.status, 201);
    const move = await call(t.app, 'POST', `/threads/${mine.json.id}/move`, { bearer: limited, body: { channelId: other } });
    assert.equal(move.status, 404, 'the destination channel is outside the allowlist');
    assert.equal(one<{ c: number }>(t.db, 'SELECT channel_id AS c FROM threads WHERE id = ?', mine.json.id)!.c, main);
    const wide = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'threads:write'] });
    assert.equal((await call(t.app, 'POST', `/threads/${mine.json.id}/move`, { bearer: wide, body: { channelId: other } })).status, 200);
  } finally {
    t.cleanup();
  }
});

test('thread and comment lists page by cursor on the new version, reject limits over 200, and stay legacy for sessions', async () => {
  const { t, admin, user, other } = await setup();
  try {
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push((await admin.post(`/channels/${other}/threads`, { title: `T${i}`, content: 'x' })).json.thread.id);
    const reader = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const page = await call(t.app, 'GET', `/channels/${other}/threads?limit=2${q}`, { bearer: reader });
      assert.equal(page.status, 200, JSON.stringify(page.json));
      assert.ok(page.json.data.length <= 2);
      seen.push(...page.json.data.map((x: any) => x.id));
      cursor = page.json.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    assert.deepEqual(seen, [...ids].reverse(), 'every thread once, newest first');
    assert.equal(pages, 3);

    const big = await call(t.app, 'GET', `/channels/${other}/threads?limit=201`, { bearer: reader });
    assert.equal(big.status, 422);
    assert.equal(big.headers.get('content-type'), 'application/problem+json');
    assert.equal(big.json.errors[0].pointer, '/limit');
    assert.equal(big.json.errors[0].location, 'query');
    assert.equal((await call(t.app, 'GET', `/channels/${other}/threads?limit=200`, { bearer: reader })).status, 200);
    const first = await call(t.app, 'GET', `/channels/${other}/threads?limit=2`, { bearer: reader });
    const switched = await call(t.app, 'GET', `/channels/${other}/threads?limit=2&closed=1&cursor=${encodeURIComponent(first.json.nextCursor)}`, { bearer: reader });
    assert.equal(switched.status, 422, 'a cursor reused with different filters');
    assert.equal((await call(t.app, 'GET', `/channels/${other}/threads?cursor=garbage`, { bearer: reader })).status, 422);

    const thread = ids[0]!;
    for (let i = 0; i < 5; i++) await admin.post(`/threads/${thread}/comments`, { content: `c${i}` });
    const collect = async (order: string) => {
      const out: number[] = [];
      let next: string | null = null;
      let n = 0;
      do {
        const q: string = next ? `&cursor=${encodeURIComponent(next)}` : '';
        const page = await call(t.app, 'GET', `/threads/${thread}/comments?limit=2&order=${order}${q}`, { bearer: reader });
        assert.equal(page.status, 200, JSON.stringify(page.json));
        out.push(...page.json.data.map((x: any) => x.objIndex));
        next = page.json.nextCursor;
      } while (next && ++n < 10);
      return out;
    };
    assert.deepEqual(await collect('asc'), [1, 2, 3, 4, 5]);
    assert.deepEqual(await collect('desc'), [5, 4, 3, 2, 1]);
    assert.equal((await call(t.app, 'GET', `/threads/${thread}/comments?limit=500`, { bearer: reader })).status, 422);
    const around = await call(t.app, 'GET', `/threads/${thread}/comments?limit=2&around=4`, { bearer: reader });
    assert.deepEqual(around.json.data.map((x: any) => x.objIndex), [3, 4]);
    const gone = (await call(t.app, 'GET', `/threads/${thread}/comments?limit=1`, { bearer: reader })).json.data[0];
    assert.equal((await admin.del(`/comments/${gone.id}`)).status, 200);
    const withGone = await call(t.app, 'GET', `/threads/${thread}/comments?limit=1&includeDeleted=1`, { bearer: reader });
    assert.deepEqual(withGone.json.data[0], { object: 'comment', id: gone.id, objIndex: gone.objIndex, creator: gone.creator, postedAt: gone.postedAt, mask: null, deleted: true },
      'a deleted comment keeps its author and time for the placeholder');

    const legacy = await admin.get(`/channels/${other}/threads`);
    assert.ok(Array.isArray(legacy.json.threads), 'a session without a version header keeps the legacy list');
    assert.equal(legacy.json.object, undefined);
    assert.equal((await admin.get(`/threads/${thread}/comments?limit=500`)).status, 200, 'legacy limits still clamp');
    const opted = await admin.req('GET', `/channels/${other}/threads?limit=2`, undefined, NEW);
    assert.equal(opted.json.object, 'list', 'a session that sends the version gets the new shape');
    const bad = await admin.req('POST', `/channels/${other}/threads`, {}, NEW);
    assert.equal(bad.status, 422);
    const legacyBad = await admin.post(`/channels/${other}/threads`, {});
    assert.equal(legacyBad.status, 400);
    assert.equal(legacyBad.json.error.code, 'validation_error');
  } finally {
    t.cleanup();
  }
});

test('writes through an OAuth token stamp ai and via; a PAT and a session stamp neither', async () => {
  const { t, admin, user, main } = await setup();
  try {
    addAuthorStampColumns(t.db);
    const stamp = (table: string, id: number) => ({ ...one<{ ai: number; via: number | null }>(t.db, `SELECT ai, via_client_id AS via FROM ${table} WHERE id = ?`, id) });
    const oat = t.mint(user.id, { kind: 'oat', scopes: ['threads:read', 'threads:write', 'runs:write'], clientId: 7 });
    const viaApp = await call(t.app, 'POST', `/channels/${main}/threads`, { bearer: oat, body: { title: 'From Claude', content: 'x' } });
    assert.equal(viaApp.status, 201, JSON.stringify(viaApp.json));
    assert.deepEqual(stamp('threads', viaApp.json.id), { ai: 1, via: 7 });
    assert.equal(viaApp.json.ai, true);
    assert.equal(viaApp.json.viaClientId, 7);
    const reply = await call(t.app, 'POST', `/threads/${viaApp.json.id}/comments`, { bearer: oat, body: { content: 'y' } });
    assert.deepEqual(stamp('comments', reply.json.id), { ai: 1, via: 7 });
    const plain = t.mint(user.id, { kind: 'oat', scopes: ['threads:read', 'threads:write'], clientId: 8 });
    const viaPlain = await call(t.app, 'POST', `/threads/${viaApp.json.id}/comments`, { bearer: plain, body: { content: 'z' } });
    assert.deepEqual(stamp('comments', viaPlain.json.id), { ai: 0, via: 8 }, 'an app that never says it is an agent');

    const pat = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'threads:write'] });
    const script = await call(t.app, 'POST', `/channels/${main}/threads`, { bearer: pat, body: { title: 'Script', content: 'x' } });
    assert.deepEqual(stamp('threads', script.json.id), { ai: 0, via: null });
    assert.equal(script.json.ai, false);
    const human = (await admin.post(`/channels/${main}/threads`, { title: 'Me', content: 'x' })).json.thread;
    assert.deepEqual(stamp('threads', human.id), { ai: 0, via: null });
    const note = await call(t.app, 'POST', `/threads/${human.id}/comments`, { bearer: pat, body: { content: 'z' } });
    assert.deepEqual(stamp('comments', note.json.id), { ai: 0, via: null });
  } finally {
    t.cleanup();
  }
});

test('include= embeds only objects the credential can read directly', async () => {
  const { t, admin, user, ws, main } = await setup();
  try {
    const thread = (await admin.post(`/channels/${main}/threads`, { title: 'Plan', content: 'x' })).json.thread;
    const reader = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    const noUsers = await call(t.app, 'GET', `/threads/${thread.id}?include=author`, { bearer: reader });
    assert.equal(noUsers.status, 403);
    assert.equal(noUsers.json.scope, 'users:read');
    const noChannels = await call(t.app, 'GET', `/threads/${thread.id}?include=channel`, { bearer: reader });
    assert.equal(noChannels.status, 403);
    assert.equal(noChannels.json.scope, 'channels:read');
    assert.equal((await call(t.app, 'GET', `/threads/${thread.id}?include=secrets`, { bearer: reader })).status, 422);
    const plain = await call(t.app, 'GET', `/threads/${thread.id}`, { bearer: reader });
    assert.equal(plain.json.author, undefined);

    const wide = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'users:read', 'channels:read'] });
    const full = await call(t.app, 'GET', `/threads/${thread.id}?include=author,channel`, { bearer: wide });
    assert.equal(full.status, 200, JSON.stringify(full.json));
    assert.equal(full.json.author.id, user.id);
    assert.equal(full.json.author.object, 'user');
    assert.equal(full.json.author.email, undefined, 'an embedded author carries no email');
    assert.equal(full.json.channel.id, main);

    const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
    await admin.post(`/channels/${main}/members`, { userIds: [bob.user.id] });
    const theirs = await bob.client.post(`/channels/${main}/threads`, { title: 'Bob', content: 'x' });
    assert.equal(theirs.status, 201, JSON.stringify(theirs.json));
    run(t.db, 'UPDATE workspace_users SET removed = 1 WHERE user_id = ?', bob.user.id);
    const gone = await call(t.app, 'GET', `/threads/${theirs.json.thread.id}?include=author`, { bearer: wide });
    assert.equal(gone.status, 200);
    assert.equal(gone.json.author, null, 'an author the caller can no longer see is not embedded');
  } finally {
    t.cleanup();
  }
});

test('a session marks 200 threads read, starred and done without spending its posting bucket', async () => {
  const { t, admin, user, main } = await setup();
  try {
    const channel = one<ChannelRow>(t.db, 'SELECT * FROM channels WHERE id = ?', main)!;
    const ids: number[] = [];
    for (let i = 0; i < 200; i++) ids.push(createThreadRecord(t.deps, { channel, title: `T${i}`, content: 'x', creatorId: user.id, creatorName: user.name }).id);
    const statuses = new Set<number>();
    for (const id of ids) statuses.add((await admin.post(`/threads/${id}/read`, {})).status);
    for (const id of ids.slice(0, 50)) {
      for (const action of ['star', 'done']) statuses.add((await admin.post(`/threads/${id}/${action}`, {})).status);
      statuses.add((await admin.post(`/threads/${id}/mute`, { until: null })).status);
    }
    assert.deepEqual([...statuses], [200], 'no read, star, done or mute was refused');
    // Control: the posting bucket is real and still full, so posting is what runs out.
    const thread = ids[0]!;
    let refusedAt = 0;
    for (let i = 1; i <= 130 && !refusedAt; i++) {
      if ((await admin.post(`/threads/${thread}/comments`, { content: `c${i}` })).status === 429) refusedAt = i;
    }
    assert.ok(refusedAt > 100, `posting was refused only after its own bucket ran out (at ${refusedAt})`);
  } finally {
    t.cleanup();
  }
});
