import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { decodeCursor } from '../services/event-log.ts';
import { makeTestApp } from '../testing.ts';
import { newThread, world } from './threads.testkit.ts';

type T = ReturnType<typeof makeTestApp>;
const READ = ['events:read', 'threads:read', 'channels:read', 'users:read'];

async function poll(t: T, token: string, ws: number, query = '') {
  const res = await t.app.request(`/api/v1/workspaces/${ws}/events${query}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, json: (await res.json()) as any };
}

const later = (ms: number, fn: () => Promise<unknown>) => new Promise((r) => setTimeout(() => r(fn()), ms));

test('wait holds the poll open until a visible event lands, then answers at once', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const token = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: READ as any }).token;
    const start = (await poll(t, token, w.ws)).json.nextCursor as string;
    const began = Date.now();
    const [res] = await Promise.all([
      poll(t, token, w.ws, `?after=${start}&wait=10&types=thread.created`),
      later(150, () => newThread(w.admin, w.pub, { title: 'Ship it' })),
    ]);
    const took = Date.now() - began;
    assert.equal(res.status, 200);
    assert.equal(res.json.data.length, 1);
    assert.equal(res.json.data[0].type, 'thread.created');
    assert.ok(took >= 150 && took < 5000, `answered after ${took} ms`);
    assert.ok(decodeCursor(res.json.nextCursor)! >= decodeCursor(res.json.data[0].cursor)!);
  } finally {
    t.cleanup();
  }
});

test('events the caller can no longer see never end the wait, and the cursor moves past them', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const token = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: READ as any }).token;
    const start = (await poll(t, token, w.ws)).json.nextCursor as string;
    // Bob leaves the private channel, then a thread lands there while he waits.
    const removed = await w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.admin] });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    const mid = (await poll(t, token, w.ws, `?after=${start}&limit=200`)).json.nextCursor as string;
    const began = Date.now();
    const [res] = await Promise.all([
      poll(t, token, w.ws, `?after=${mid}&wait=1`),
      later(100, () => newThread(w.admin, w.priv, { title: 'After Bob left' })),
    ]);
    const took = Date.now() - began;
    assert.deepEqual(res.json.data, []);
    assert.ok(took >= 900, `gave up after ${took} ms, before the wait ran out`);
    assert.ok(decodeCursor(res.json.nextCursor)! > decodeCursor(mid)!, 'the cursor moved past the hidden event');
  } finally {
    t.cleanup();
  }
});

test('with nothing new, wait times out with an empty page and the same cursor; wait is capped at 30', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const token = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: READ as any }).token;
    const start = (await poll(t, token, w.ws)).json.nextCursor as string;
    const began = Date.now();
    const res = await poll(t, token, w.ws, `?after=${start}&wait=1`);
    assert.ok(Date.now() - began >= 900);
    assert.deepEqual(res.json.data, []);
    assert.equal(res.json.nextCursor, start);
    assert.equal((await poll(t, token, w.ws, '?wait=31')).status, 422);
    const quick = Date.now();
    assert.equal((await poll(t, token, w.ws, `?after=${start}`)).status, 200);
    assert.ok(Date.now() - quick < 900, 'without wait the poll answers at once');
  } finally {
    t.cleanup();
  }
});
