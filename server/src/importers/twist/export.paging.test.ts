import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pagedNewer } from '../../sync/twist/pull.ts';
import { listConversations } from './export-conversations.ts';
import { fillByIndex, pageByTs } from './export.ts';

type Row = Record<string, any>;

const older = (rows: Row[], key: string, before: number | undefined, limit: number) =>
  rows.filter((r) => before === undefined || r[key] < before).sort((a, b) => b[key] - a[key] || b.id - a.id).slice(0, limit);

test('a listing Twist cuts shorter than asked for is not taken as complete', async () => {
  const rows = [...Array.from({ length: 150 }, (_, i) => ({ id: i + 1, ts: 500 })), ...Array.from({ length: 30 }, (_, i) => ({ id: 200 + i, ts: 100 + i }))];
  // Asked for 500, Twist returns 100.
  const r = await pageByTs(async (before) => older(rows, 'ts', before, 100), 'ts', 500);
  assert.equal(r.complete, false);
  assert.equal(r.rows.length, 130, 'and what lies before the full second is still read');
  const fine = await pageByTs(async (before) => older(rows.slice(140), 'ts', before, 100), 'ts', 500);
  assert.deepEqual([fine.complete, fine.rows.length], [true, 40]);
});

test('a listing without times, or one that repeats its last page, ends', async () => {
  const untimed = await pageByTs(async () => [{ id: 1 }, { id: 2 }], 'ts', 500);
  assert.deepEqual([untimed.complete, untimed.rows.length], [true, 2]);
  const repeated = await pageByTs(async () => [{ id: 1, ts: 5 }], 'ts', 500);
  assert.deepEqual([repeated.complete, repeated.rows.length], [true, 1]);
});

test('conversations last active in the same second as the end of a page are listed', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, last_active_ts: 1000 - Math.floor(i / 4) }));
  const client = { get: async (_path: string, p: any) => older(rows, 'last_active_ts', p.older_than_ts, p.limit) as any };
  const all = await listConversations(client, 1, false, 10);
  assert.deepEqual([all.complete, all.rows.length], [true, 25]);
});

test('an export reads a second too full for one page by position', async () => {
  const posts = [...Array.from({ length: 700 }, (_, i) => ({ id: i + 1, obj_index: i, posted_ts: 50 })), ...Array.from({ length: 20 }, (_, i) => ({ id: 1000 + i, obj_index: 700 + i, posted_ts: 60 + i }))]
    .filter((r) => r.obj_index % 50 !== 7);
  const client = { get: async (_path: string, p: any) => posts.filter((r) => r.obj_index >= p.from_obj_index && r.obj_index <= p.to_obj_index).slice(-p.limit) as any };
  const listed = await pageByTs(async (before) => older(posts, 'posted_ts', before, 500), 'posted_ts', 500, 720);
  assert.equal(listed.complete, false, 'control: paging by time is stopped');
  const full = await fillByIndex(client, 'message', 1, listed);
  assert.deepEqual([full.complete, full.rows.length], [true, posts.length]);
  const refused = await fillByIndex({ get: async () => [{ id: 5, obj_index: 99_999 }] as any }, 'message', 1, listed);
  assert.equal(refused.complete, false, "a Twist that can't be read by position leaves it reported short");
});

test('a read that stops at its page limit says so and where', async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, ts: i }));
  const r = await pagedNewer(async (before, limit) => older(rows, 'ts', before, limit), 'ts', -1, { pages: 3 });
  assert.deepEqual([r.complete, r.full], [false, true]);
  const rest = await pagedNewer(async (before, limit) => older(rows, 'ts', before, limit), 'ts', -1, { before: r.stuckAt! });
  assert.equal(new Set([...r.rows, ...rest.rows].map((x) => x.id)).size, 1000);
});
