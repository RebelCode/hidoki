import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one } from '../../db/db.ts';
import type { RawResponse, Transport } from '../../importers/twist/download.ts';
import { backfillLogPath, backfillTwistFiles } from '../../importers/twist/files-backfill.ts';
import { syncPair } from './testkit.ts';

const ok = (data: string): RawResponse => ({
  status: 200, headers: { 'content-type': 'application/pdf', 'content-length': String(data.length) },
  body: (async function* () { yield Buffer.from(data); })(), destroy: () => {},
});

// An admin reviews a new post's link and allows thread:<id>. The author then edits the post in Twist
// before the run. The allow key isn't tied to what was reviewed, and the Twist edit keeps provenance,
// so the edited-in link is fetched with the cookie.
test('R2: an allowed post edited in Twist after review gets its new link fetched with the cookie', async () => {
  const p = await syncPair();
  const benign = 'https://files.twist.com/ben/as/1/menu.png';
  const secret = 'https://files.twist.com/someone-elses/as/1/payroll.pdf';
  const t = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Lunch', content: 'menu ' + benign }, p.benToken)).json.id;
  assert.equal((await p.cycle()).ok, true);
  const local = one<{ local_id: number }>(p.a.db, "SELECT local_id FROM import_id_map WHERE source = 'twist' AND kind = 'thread' AND source_id = ?", t)!.local_id;
  const allowPosts = new Set(['thread:' + local]); // reviewed: only the menu link
  assert.equal((await p.twist('threads/update', { id: t, content: 'menu ' + secret }, p.benToken)).status, 200);
  assert.equal((await p.cycle()).ok, true);
  const seen: string[] = [];
  const transport: Transport = async ({ url, headers }) => { seen.push(url.pathname + (headers.Cookie ? ' +cookie' : '')); return ok('%PDF-1.4 SALARIES'); };
  await backfillTwistFiles(p.a.db, {
    workspaceId: p.ws, dataDir: p.a.config.dataDir, publicUrl: 'https://chat.example.com', quotaBytes: null, cookie: 'twist_session=admin',
    logPath: backfillLogPath(p.a.config.dataDir, p.ws), baseDelayMs: 0, retries: 0, allowPosts,
    downloadOptions: { transport, resolve: async () => ['93.184.216.34'] },
  });
  console.log(JSON.stringify(seen));
  assert.ok(!seen.some((s) => s.includes('payroll')), 'a link added after the review must not be fetched');
  p.cleanup();
});
