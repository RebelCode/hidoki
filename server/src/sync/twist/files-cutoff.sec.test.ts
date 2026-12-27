import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import type { RawResponse, Transport } from '../../importers/twist/download.ts';
import { backfillLogPath, backfillTwistFiles } from '../../importers/twist/files-backfill.ts';
import { syncPair } from './testkit.ts';

const ok = (data: string): RawResponse => ({
  status: 200, headers: { 'content-type': 'application/pdf', 'content-length': String(data.length) },
  body: (async function* () { yield Buffer.from(data); })(), destroy: () => {},
});

// A member edits one of their own old Twist posts (posted before --inline-before) in Twist and adds a
// files.twist.com link they could not open. The edit arrives through sync as Twist content, posted_at
// stays old, so the cutoff lets the admin cookie fetch it, and the member can download the copy.
test('R1: editing a pre-cutoff post in Twist after the cutoff gets any link fetched with the cookie', async () => {
  const p = await syncPair();
  const t = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Old notes', content: 'nothing here' }, p.benToken)).json.id;
  assert.equal((await p.cycle()).ok, true);
  const local = one<{ local_id: number }>(p.a.db, "SELECT local_id FROM import_id_map WHERE source = 'twist' AND kind = 'thread' AND source_id = ?", t)!.local_id;
  // The thread is from before the cutoff (as every post on prod is today).
  run(p.a.db, 'UPDATE threads SET posted_at = ? WHERE id = ?', now() - 10 * 86400, local);
  const cutoff = now() - 86400;
  const secret = 'https://files.twist.com/someone-elses/as/1/payroll.pdf';
  const upd = await p.twist('threads/update', { id: t, content: 'see ' + secret }, p.benToken);
  assert.equal(upd.status, 200, JSON.stringify(upd.json));
  assert.equal((await p.cycle()).ok, true);
  const row = one<any>(p.a.db, 'SELECT content, posted_at, last_edited_at FROM threads WHERE id = ?', local);
  assert.ok(row.content.includes(secret), 'the Twist edit arrived');
  assert.ok(row.posted_at < cutoff && (row.last_edited_at ?? 0) > cutoff, 'old post, edited after the cutoff');
  const seen: string[] = [];
  const transport: Transport = async ({ url, headers }) => { seen.push(url.pathname + (headers.Cookie ? ' +cookie' : '')); return ok('%PDF-1.4 SALARIES'); };
  const r = await backfillTwistFiles(p.a.db, {
    workspaceId: p.ws, dataDir: p.a.config.dataDir, publicUrl: 'https://chat.example.com', quotaBytes: null, cookie: 'twist_session=admin',
    logPath: backfillLogPath(p.a.config.dataDir, p.ws), baseDelayMs: 0, retries: 0, inlineBefore: cutoff,
    downloadOptions: { transport, resolve: async () => ['93.184.216.34'] },
  });
  const after = one<any>(p.a.db, 'SELECT content FROM threads WHERE id = ?', local).content as string;
  const link = after.match(/\/api\/v1\/files\/\S+/)?.[0];
  const got = link ? await p.benA.client.get(link) : null;
  console.log(JSON.stringify({ seen, stored: r.stored, status: got?.status }));
  assert.deepEqual(seen, [], 'a link added by an edit after the cutoff must not be fetched with the cookie');
  p.cleanup();
});
