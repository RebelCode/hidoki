import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one } from '../db/db.ts';
import * as ratelimit from '../ratelimit.ts';
import { seedInbox } from '../routes/bulk.testkit.ts';
import { makeTestApp } from '../testing.ts';
import { seed } from './twist.testkit.ts';

const unread = (t: ReturnType<typeof makeTestApp>, userId: number, channelId: number) => one<{ n: number }>(t.db,
  `SELECT count(*) AS n FROM threads t LEFT JOIN thread_user_state s ON s.thread_id = t.id AND s.user_id = ?
   WHERE t.channel_id = ? AND t.deleted = 0 AND coalesce(s.last_read_obj_index, -1) < t.last_obj_index`, userId, channelId)!.n;

async function markAllRead(t: ReturnType<typeof makeTestApp>, token: string, channelId: number) {
  const res = await t.app.request('/api/v3/threads/mark_all_read', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ channel_id: String(channelId) }).toString(),
  });
  return { status: res.status, retryAfter: res.headers.get('retry-after'), json: (await res.json()) as any };
}

test('a legacy token marks two busy channels read in full, one write each', async () => {
  const t = makeTestApp({ twistCompat: true });
  try {
    const s = await seed(t);
    const other = (await s.admin.post(`/workspaces/${s.ws}/channels`, { name: 'Busy', public: true })).json.channel.id as number;
    for (const ch of [s.channel.id as number, other]) {
      const template = (await s.bobClient.post(`/channels/${ch}/threads`, { title: 'x', content: 'y' })).json.thread.id as number;
      seedInbox(t.db, template, ch, s.ada, 150);
    }
    assert.ok(unread(t, s.ada, s.channel.id) > 100 && unread(t, s.ada, other) > 100);
    assert.equal((await markAllRead(t, s.adminToken, s.channel.id)).status, 200);
    assert.equal((await markAllRead(t, s.adminToken, other)).status, 200);
    assert.equal(unread(t, s.ada, s.channel.id), 0);
    assert.equal(unread(t, s.ada, other), 0);
  } finally {
    t.cleanup();
  }
});

test('a rate-limited mark_all_read answers 429 with Retry-After and changes nothing', async () => {
  const t = makeTestApp({ twistCompat: true });
  try {
    const s = await seed(t);
    const other = (await s.admin.post(`/workspaces/${s.ws}/channels`, { name: 'Busy', public: true })).json.channel.id as number;
    for (const ch of [s.channel.id as number, other]) {
      const template = (await s.bobClient.post(`/channels/${ch}/threads`, { title: 'x', content: 'y' })).json.thread.id as number;
      seedInbox(t.db, template, ch, s.ada, 3);
    }
    ratelimit.apiLimits(t.deps).policies.pat.write = { quota: 1, windowSec: 60 };
    assert.equal((await markAllRead(t, s.adminToken, s.channel.id)).status, 200);
    const refused = await markAllRead(t, s.adminToken, other);
    assert.equal(refused.status, 429);
    assert.equal(refused.json.error_code, 429);
    assert.ok(Number(refused.retryAfter) > 0, 'Retry-After is forwarded');
    assert.equal(unread(t, s.ada, other), 4, 'nothing in the refused channel was marked');
  } finally {
    t.cleanup();
  }
});
