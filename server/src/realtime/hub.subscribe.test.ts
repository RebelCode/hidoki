import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { WebSocket } from 'ws';
import { issueCredential } from '../auth/credentials.ts';
import { setSetting } from '../db/db.ts';
import { newThread, world } from '../routes/threads.testkit.ts';
import { startServer } from '../server.ts';
import { encodeCursor, eventLogFor } from '../services/event-log.ts';
import { Client, testConfig, type makeTestApp } from '../testing.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
let config: ReturnType<typeof testConfig>;

beforeEach(async () => {
  config = testConfig({ port: 0 });
  srv = await startServer(config, { hostname: '127.0.0.1' });
});
afterEach(async () => {
  await srv.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});

const READ = ['events:read', 'threads:read', 'channels:read', 'users:read', 'messages:read'];
type Frame = { type: string; workspaceId?: number | null; data: any; id?: string; cursor?: string };

function connect(headers: Record<string, string> = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/v1/ws`, { headers });
  const frames: Frame[] = [];
  const waiters: Array<() => void> = [];
  ws.on('message', (raw) => {
    frames.push(JSON.parse(String(raw)));
    waiters.splice(0).forEach((w) => w());
  });
  // The next frame matching pred, taken out of the queue; frames before it stay for later reads.
  const next = (pred: (f: Frame) => boolean, timeout = 3000) =>
    new Promise<Frame>((resolve, reject) => {
      const check = () => {
        const i = frames.findIndex(pred);
        if (i >= 0) return resolve(frames.splice(i, 1)[0]!);
        waiters.push(check);
      };
      setTimeout(() => reject(new Error(`timed out; frames: ${JSON.stringify(frames.map((f) => f.type))}`)), timeout).unref();
      check();
    });
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  const opened = new Promise((r) => ws.once('open', r));
  const send = (msg: unknown) => ws.send(JSON.stringify(msg));
  return { ws, frames, next, closed, opened, send };
}

const logged = (type: string, threadTitle?: string) => (f: Frame) =>
  f.type === type && typeof f.cursor === 'string' && (threadTitle === undefined || f.data?.object?.title === threadTitle || f.data?.title === threadTitle);

async function setupWorld() {
  const t = { app: srv.app, db: srv.db, deps: srv.deps, config, client: () => new Client(srv.app) } as unknown as ReturnType<typeof makeTestApp>;
  const w = await world(t);
  const token = (userId: number, scopes = READ, extra: { channelIds?: number[] } = {}) =>
    issueCredential(srv.db, { userId, kind: 'pat', scopes: scopes as any, ...extra }).token;
  return { w, token };
}

async function subscribed(token: string, sub: Record<string, unknown>, resume?: string) {
  const c = connect();
  await c.opened;
  c.send({ type: 'auth', token, subscribe: sub, ...(resume ? { resume } : {}) });
  await c.next((f) => f.type === 'ready');
  const ack = await c.next((f) => f.type === 'subscribed');
  return { c, ack };
}

const threadIdOf = (f: Frame) => (f.data?.object?.object === 'thread' ? f.data.object.id : f.data?.threadId ?? null);

test('a dropped socket resumes from its last cursor: what it missed, in order, once, then live', async () => {
  const { w, token } = await setupWorld();
  const bob = token(w.ids.bob);
  const first = await subscribed(bob, { workspaceId: w.ws, types: ['thread.created'] });
  assert.equal(first.ack.data.resumed, false);
  const t1 = await newThread(w.admin, w.pub, { title: 'one' });
  const f1 = await first.c.next(logged('thread.created'));
  assert.equal(threadIdOf(f1), t1.id);
  assert.match(f1.id!, /^evt_/);
  first.c.ws.terminate();
  await first.c.closed;

  const missed = [await newThread(w.admin, w.pub, { title: 'two' }), await newThread(w.admin, w.pub, { title: 'three' })];
  const again = await subscribed(bob, { workspaceId: w.ws, types: ['thread.created'] }, f1.cursor);
  assert.equal(again.ack.data.resumed, true);
  const replayed = [await again.c.next(logged('thread.created')), await again.c.next(logged('thread.created'))];
  assert.deepEqual(replayed.map(threadIdOf), missed.map((m) => m.id));
  const live = await newThread(w.admin, w.pub, { title: 'four' });
  assert.equal(threadIdOf(await again.c.next(logged('thread.created'))), live.id);
  assert.ok(!again.c.frames.some((f) => f.type === 'thread.created' && threadIdOf(f) === t1.id), 'nothing from before the cursor');
  assert.ok(!again.c.frames.some((f) => f.type === 'thread.created' && !f.cursor), 'no live copy beside the logged event');
  again.c.ws.close();
});

test('a resumed socket never receives what its user lost access to while it was away', async () => {
  const { w, token } = await setupWorld();
  const bob = token(w.ids.bob);
  const first = await subscribed(bob, { workspaceId: w.ws });
  const cursor = first.ack.data.cursor as string;
  first.c.ws.terminate();
  await first.c.closed;

  const before = await newThread(w.admin, w.priv, { title: 'while bob was still in' });
  const removed = await w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.admin] });
  assert.equal(removed.status, 200);
  const afterRemoval = await newThread(w.admin, w.priv, { title: 'after bob left' });
  const fence = await newThread(w.admin, w.pub, { title: 'fence' });

  const again = await subscribed(bob, { workspaceId: w.ws }, cursor);
  const f = await again.c.next((x) => logged('thread.created')(x) && threadIdOf(x) === fence.id);
  assert.ok(f);
  const seen = again.c.frames.filter((x) => x.cursor).map(threadIdOf);
  assert.ok(!seen.includes(before.id), 'access is checked at delivery, so the earlier private thread is withheld too');
  assert.ok(!seen.includes(afterRemoval.id), JSON.stringify(again.c.frames.filter((x) => x.cursor && threadIdOf(x) === afterRemoval.id)));

  // And live: a new private thread doesn't reach him, the next public one does.
  const hidden = await newThread(w.admin, w.priv, { title: 'still hidden' });
  const shown = await newThread(w.admin, w.pub, { title: 'shown' });
  await again.c.next((x) => logged('thread.created')(x) && threadIdOf(x) === shown.id);
  assert.ok(!again.c.frames.concat(f).some((x) => x.cursor && threadIdOf(x) === hidden.id));
  again.c.ws.close();
});

test('subscriptions filter by type and channel, and a channel-limited credential stays inside its list', async () => {
  const { w, token } = await setupWorld();
  const narrow = await subscribed(token(w.ids.bob, READ, { channelIds: [w.pub] }), {});
  const typed = await subscribed(token(w.ids.bob), { workspaceId: w.ws, types: ['comment.created'], channelIds: [w.pub] });
  const secret = await newThread(w.admin, w.priv, { title: 'secret' });
  const open = await newThread(w.admin, w.pub, { title: 'open' });
  const comment = await w.admin.post(`/threads/${open.id}/comments`, { content: 'hello' });
  assert.equal(comment.status, 201, JSON.stringify(comment.json));
  const c = await typed.c.next(logged('comment.created'));
  assert.equal(c.data.object.id, comment.json.comment.id);
  assert.ok(!typed.c.frames.some((f) => f.cursor && f.type !== 'comment.created'), 'only the subscribed type');
  await narrow.c.next((x) => logged('thread.created')(x) && threadIdOf(x) === open.id);
  assert.ok(!narrow.c.frames.some((x) => x.cursor && threadIdOf(x) === secret.id), JSON.stringify(narrow.c.frames.filter((x) => x.cursor && threadIdOf(x) === secret.id)));
  narrow.c.ws.close();
  typed.c.ws.close();
});

test('subscribers get the thread, comment and message itself, as the viewer may see it now', async () => {
  const { w, token } = await setupWorld();
  const bob = await subscribed(token(w.ids.bob), { workspaceId: w.ws });
  const thread = await newThread(w.admin, w.pub, { title: 'Projected', content: 'body text' });
  const tf = await bob.c.next((x) => logged('thread.created')(x) && threadIdOf(x) === thread.id);
  assert.equal(tf.data.object.object, 'thread');
  assert.equal(tf.data.object.title, 'Projected');
  const comment = await w.admin.post(`/threads/${thread.id}/comments`, { content: 'a reply' });
  const cf = await bob.c.next(logged('comment.created'));
  assert.equal(cf.data.object.object, 'comment');
  assert.equal(cf.data.object.id, comment.json.comment.id);
  assert.equal(cf.data.object.content, 'a reply');
  const conv = await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] });
  assert.ok(conv.status < 300, JSON.stringify(conv.json));
  const convId = conv.json.conversation.id;
  const msg = await w.admin.post(`/conversations/${convId}/messages`, { content: 'psst' });
  assert.ok(msg.status < 300, JSON.stringify(msg.json));
  const mf = await bob.c.next(logged('message.created'));
  assert.equal(mf.data.object.object, 'message');
  assert.equal(mf.data.object.content, 'psst');
  const cursor = mf.cursor!;
  bob.c.ws.terminate();
  await bob.c.closed;

  // While Bob is away the thread moves into a channel he isn't in. On resume the earlier event
  // still names it (it happened where he could see it), but carries ids only, never the thread.
  const moved = await newThread(w.admin, w.pub, { title: 'Moving out' });
  assert.equal((await w.admin.post('/threads/bulk-move', { threadIds: [moved.id], channelId: w.priv })).status, 200);
  await w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.admin] });
  const fence = await newThread(w.admin, w.pub, { title: 'fence' });
  const again = await subscribed(token(w.ids.bob), { workspaceId: w.ws, types: ['thread.created'] }, cursor);
  await again.c.next((x) => logged('thread.created')(x) && threadIdOf(x) === fence.id);
  const replayed = again.c.frames.find((x) => x.cursor && threadIdOf(x) === moved.id);
  if (replayed) assert.equal(replayed.data.object.title, undefined, JSON.stringify(replayed.data));
  assert.ok(!JSON.stringify(again.c.frames).includes('Moving out'), 'the moved thread\'s title never reaches him');
  again.c.ws.close();
});

test('a cookie session subscribes with a message; bad requests get an error frame; a stale cursor gets resync', async () => {
  const { w, token } = await setupWorld();
  const c = connect({ cookie: w.admin.cookie! });
  await c.next((f) => f.type === 'ready');
  c.send({ type: 'subscribe', workspaceId: w.ws, types: ['not a type!'] });
  assert.equal((await c.next((f) => f.type === 'error')).data.code, 'invalid_subscribe');
  c.send({ type: 'subscribe', workspaceId: w.ws, resume: 'nonsense' });
  assert.equal((await c.next((f) => f.type === 'error')).data.code, 'invalid_cursor');
  c.send({ type: 'subscribe', workspaceId: 999_999 });
  assert.equal((await c.next((f) => f.type === 'error')).data.code, 'not_found');
  c.send({ type: 'subscribe', workspaceId: w.ws, types: ['thread.created'] });
  await c.next((f) => f.type === 'subscribed');
  c.send({ type: 'subscribe', workspaceId: w.ws });
  assert.equal((await c.next((f) => f.type === 'error')).data.code, 'already_subscribed');
  const t = await newThread(w.admin, w.pub, { title: 'cookie' });
  assert.equal(threadIdOf(await c.next(logged('thread.created'))), t.id);
  c.ws.close();

  const log = eventLogFor(srv.db);
  const old = encodeCursor(1);
  setSetting(srv.db, 'events_pruned_through', String(log.highWater()));
  try {
    const stale = await subscribed(token(w.ids.bob), { workspaceId: w.ws }, old);
    const resync = await stale.c.next((f) => f.type === 'resync');
    assert.equal(resync.data.cursor, encodeCursor(log.highWater()));
    stale.c.ws.close();
  } finally {
    setSetting(srv.db, 'events_pruned_through', '0');
  }
});
