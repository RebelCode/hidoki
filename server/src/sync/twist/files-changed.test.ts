import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import type { RawResponse, Transport } from '../../importers/twist/download.ts';
import { backfillLogPath, backfillTwistFiles } from '../../importers/twist/files-backfill.ts';
import { syncPair } from './testkit.ts';

const ok = (): RawResponse => ({
  status: 200, headers: { 'content-type': 'image/png' }, body: (async function* () { yield Buffer.from('89504e470d0a1a0a0000000d49484452000000070000000900', 'hex'); })(), destroy: () => {},
});

test('an edit the sync applies from Twist counts as written when it arrived, even when Twist reports an old edit time', async () => {
  const p = await syncPair();
  const t = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Old notes', content: 'nothing here' }, p.benToken)).json.id;
  assert.equal((await p.cycle()).ok, true);
  const map = () => one<any>(p.a.db, "SELECT local_id, remote_changed_at FROM import_id_map WHERE source = 'twist' AND kind = 'thread' AND source_id = ?", t)!;
  const local = map().local_id as number;
  assert.equal(map().remote_changed_at, null, 'a post as first read has no applied edit');
  const old = now() - 30 * 86400;
  run(p.a.db, 'UPDATE threads SET posted_at = ? WHERE id = ?', old, local);
  const link = 'https://files.twist.com/f/as/1/added.png';
  assert.equal((await p.twist('threads/update', { id: t, content: 'see ' + link }, p.benToken)).status, 200);
  assert.equal((await p.cycle()).ok, true);
  assert.ok(map().remote_changed_at >= now() - 60, 'the sync recorded when it applied the edit');
  // Twist's own edit times say the edit is old.
  run(p.a.db, 'UPDATE threads SET last_edited_at = ? WHERE id = ?', old, local);
  run(p.a.db, "UPDATE import_id_map SET remote_edited_at = ? WHERE source = 'twist' AND kind = 'thread' AND source_id = ?", old, t);

  const seen: string[] = [];
  const transport: Transport = async ({ url }) => { seen.push(url.pathname); return ok(); };
  const opts = {
    workspaceId: p.ws, dataDir: p.a.config.dataDir, publicUrl: 'https://chat.example.com', quotaBytes: null, cookie: 'twist_session=admin',
    logPath: backfillLogPath(p.a.config.dataDir, p.ws), baseDelayMs: 0, retries: 0, inlineBefore: now() - 86400,
    downloadOptions: { transport, resolve: async () => ['93.184.216.34'] },
  };
  const r = await backfillTwistFiles(p.a.db, opts);
  assert.deepEqual(seen, [], 'review-only: the edit arrived after the cutoff');
  assert.deepEqual([r.review.links, r.review.posts], [1, ['thread:' + local]]);

  // Control: with the arrival time gone, the same post counts as old and is fetched.
  run(p.a.db, "UPDATE import_id_map SET remote_changed_at = NULL WHERE source = 'twist' AND kind = 'thread' AND source_id = ?", t);
  await backfillTwistFiles(p.a.db, opts);
  assert.deepEqual(seen, ['/f/as/1/added.png']);
  p.cleanup();
});
