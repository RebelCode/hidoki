import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import { codeMigrations } from '../../db/migrations/code.ts';
import { syncPair } from './testkit.ts';

async function twistUpload(p: any, name: string) {
  const res = await p.b.app.request('/api/v3/attachments/upload', {
    method: 'POST', headers: { authorization: 'Bearer ' + p.B.token },
    body: (() => { const f = new FormData(); f.append('file_name', name); f.append('file', new Blob(['v1'], { type: 'application/pdf' }), name); return f; })(),
  });
  return res.json();
}

const stored = (p: any, sql: string) => JSON.parse(one<any>(p.a.db, sql)!.attachments) as any[];

test('a reply made in Twist with an uploaded file keeps the upload mark the file backfill needs', async () => {
  const p: any = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Files', content: 'x' })).json.thread;
  await p.cycle();
  const tw = one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE source = 'twist' AND kind = 'thread' AND local_id = ?", t.id)!.source_id;
  const att = await twistUpload(p, 'report.pdf');
  await p.twist('comments/add', { thread_id: tw, content: 'see report', attachments: [att] });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
  assert.equal((await p.cycle()).ok, true);
  const list = stored(p, "SELECT attachments FROM comments WHERE content = 'see report'");
  assert.equal(list.length, 1);
  assert.equal(list[0].remote, true, JSON.stringify(Object.keys(list[0])));
  assert.equal(list[0].fileName, 'report.pdf');
});

test('migration 63 marks Twist uploads on posts the sync brought over, and leaves links and local posts alone', async () => {
  const p: any = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Files', content: 'x' })).json.thread;
  await p.cycle();
  const tw = one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE source = 'twist' AND kind = 'thread' AND local_id = ?", t.id)!.source_id;
  await p.twist('comments/add', { thread_id: tw, content: 'from twist' });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
  assert.equal((await p.cycle()).ok, true);
  const c = one<any>(p.a.db, "SELECT id FROM comments WHERE content = 'from twist'")!.id;
  assert.equal(one<any>(p.a.db, "SELECT origin FROM import_id_map WHERE source = 'twist' AND kind = 'comment' AND local_id = ?", c)!.origin, 'twist');
  const upload = { url: 'https://files.twist.com/a/as/1/one.png', fileName: 'one.png', mime: 'image/png', size: 10 };
  const link = { url: 'https://files.twist.com/a/as/1/page', fileName: 'page', mime: 'text/html', size: 0 };
  const other = { url: 'https://example.com/two.png', fileName: 'two.png', mime: 'image/png', size: 10 };
  run(p.a.db, 'UPDATE comments SET attachments = ? WHERE id = ?', JSON.stringify([upload, link, other]), c);
  // Control: the thread was written here, so its map row is local and its attachment stays unmarked.
  run(p.a.db, 'UPDATE threads SET attachments = ? WHERE id = ?', JSON.stringify([upload]), t.id);

  codeMigrations.find((m) => m.version === 63)!.up(p.a.db, {});

  const list = stored(p, `SELECT attachments FROM comments WHERE id = ${c}`);
  assert.deepEqual(list.map((a) => a.remote === true), [true, false, false]);
  assert.equal(stored(p, `SELECT attachments FROM threads WHERE id = ${t.id}`)[0].remote, undefined);
  codeMigrations.find((m) => m.version === 63)!.up(p.a.db, {});
  assert.deepEqual(stored(p, `SELECT attachments FROM comments WHERE id = ${c}`), list, 'running it again changes nothing');
});
