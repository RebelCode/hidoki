import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from './auth/credentials.ts';
import { apiLimits } from './ratelimit.ts';
import { makeTestApp } from './testing.ts';
import { newThread, world } from './routes/threads.testkit.ts';

// A batch's size-based cost: only for a known credential, counted up to the route's maximum, never
// read from an oversized body, and never charged to a window other callers share.

const meter = (res: Response, name = 'default') => {
  const m = new RegExp(`"${name}";a=(\\d+);w=\\d+;c=(\\d+)`).exec(res.headers.get('ratelimit') ?? '');
  return m ? { a: Number(m[1]), c: Number(m[2]) } : undefined;
};
const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

test("an unauthenticated batch costs the route's fixed 1, however long its array", async () => {
  const t = makeTestApp();
  try {
    const res = await t.app.request('/api/v1/threads/bulk-move', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' }, body: JSON.stringify({ threadIds: ids(500), channelId: 1 }),
    });
    assert.ok(res.status === 401 || res.status === 403, 'refused before any credential: ' + res.status);
    assert.deepEqual(meter(res), { a: 599, c: 1 }, res.headers.get('ratelimit') ?? 'no header');
  } finally {
    t.cleanup();
  }
});

test("a signed-in batch is counted up to the route's maximum, and a padded body costs the maximum unparsed", async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const token = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['threads:write'] }).token;
    const post = (body: string) => t.app.request('/api/v1/threads/bulk-move', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body,
    });
    const threads = [await newThread(w.admin, w.pub), await newThread(w.admin, w.pub)].map((x) => x.id);
    const control = await post(JSON.stringify({ threadIds: threads, channelId: w.priv }));
    assert.equal(control.status, 200);
    assert.equal(meter(control)!.c, 2, 'control: two threads cost two');

    const over = await post(JSON.stringify({ threadIds: ids(1000), channelId: w.pub }));
    assert.equal(over.status, 422, 'past the schema limit: ' + over.status);
    assert.equal(meter(over)!.c, 200, 'counted no further than the 200 the route accepts');

    const padded = await post(JSON.stringify({ threadIds: threads, channelId: w.pub }) + ' '.repeat(70_000));
    assert.equal(meter(padded)!.c, 200, 'a body past the limit is charged the maximum');
  } finally {
    t.cleanup();
  }
});

test("a full store's shared windows charge the fixed cost, not a batch's size", async () => {
  const t = makeTestApp();
  try {
    const l = apiLimits(t.deps);
    l.capacity(1);
    const spend = (partition: string) => l.meters('pat', partition, null, { write: false, search: false }, 1).forEach((m) => m.take());
    spend('u:1');
    spend('u:2');
    const own = l.meters('pat', 'u:1', null, { write: false, search: false }, 50, 1).find((m) => m.name === 'default')!;
    assert.equal(own.cost, 50, 'control: an owner with its own window pays the batch size');
    const shared = l.meters('pat', 'u:3', null, { write: false, search: false }, 50, 1).find((m) => m.name === 'default')!;
    assert.equal(shared.cost, 1);
  } finally {
    t.cleanup();
  }
});
