import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, run } from '../db/db.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';
import { linkFiles, storedMime } from './files.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const upload = (data: string, name: string, type: string, workspaceId: number) => {
  const f = new FormData();
  f.append('workspaceId', String(workspaceId));
  f.append('file', new Blob([data], { type }), name);
  return f;
};

test("an upload claiming to be an image isn't stored or served as one unless its bytes are", async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const up = await admin.req('POST', '/files', upload('<html><script>alert(1)</script></html>', 'x.png', 'image/png', ws.id));
  assert.equal(up.status, 201);
  assert.equal(up.json.mime, 'application/octet-stream');
  const got = await admin.req('GET', up.json.url);
  assert.match(got.res.headers.get('content-disposition')!, /^attachment/);
  assert.equal(got.res.headers.get('content-type'), 'application/octet-stream');
});

test('files stored before the fix are served by what the row can prove, whatever its case', async () => {
  const { admin, user, workspace: ws } = await setupAdmin(t);
  const rel = 'files/legacy';
  mkdirSync(path.join(t.config.dataDir, 'files'), { recursive: true });
  writeFileSync(path.join(t.config.dataDir, rel), '<b>hi</b>');
  run(t.db, "INSERT INTO files (id, workspace_id, uploader, file_name, mime, size, sha256, created_at, path) VALUES ('legacyhtml', ?, ?, 'a.html', 'Text/HTML', 9, 'a', 0, ?), ('legacypng', ?, ?, 'b.png', 'image/png', 9, 'b', 0, ?)",
    ws.id, user.id, rel, ws.id, user.id, rel);
  const thread = (await admin.post(`/channels/${ws.defaultChannelId}/threads`, { title: 'T', content: 'x' })).json.thread;
  linkFiles(t.db, 'thread', thread.id, ['legacyhtml', 'legacypng'], user.id);
  const html = await admin.req('GET', '/files/legacyhtml/a.html');
  assert.equal(html.res.headers.get('content-type'), 'application/octet-stream');
  const png = await admin.req('GET', '/files/legacypng/b.png');
  assert.match(png.res.headers.get('content-disposition')!, /^attachment/, 'no sniffed size, so not inline');
});

test('imported files go through the same MIME rules', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mime-import-'));
  try {
    const dumpDir = path.join(root, 'dump');
    const d = sampleDump();
    d.files['https://files.example.com/x.html'] = { path: 'files/x.html', size: 9, mime: 'Text/HTML', fileName: 'x.html' };
    d.files['https://files.example.com/fake.png'] = { path: 'files/fake.png', size: 9, mime: 'image/png', fileName: 'fake.png' };
    writeDump(dumpDir, d);
    writeFileSync(path.join(dumpDir, 'files/x.html'), '<b>hi</b>');
    writeFileSync(path.join(dumpDir, 'files/fake.png'), '<b>hi</b>');
    await loadTwistDump(t.db, { dumpDir, dataDir: t.config.dataDir, publicUrl: t.config.publicUrl });
    const byName = Object.fromEntries(all<{ file_name: string; mime: string }>(t.db, 'SELECT file_name, mime FROM files').map((r) => [r.file_name, r.mime]));
    assert.equal(byName['x.html'], 'text/html');
    assert.equal(byName['fake.png'], 'application/octet-stream');
    assert.equal(byName['a.png'], 'image/png');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GIF and WebP signatures are matched on the raw bytes, high bit included', () => {
  const pad = Buffer.alloc(16);
  assert.equal(storedMime('image/gif', null, Buffer.concat([Buffer.from('GIF89a'), pad])), 'image/gif', 'control: the real signature');
  assert.equal(storedMime('image/gif', null, Buffer.concat([Buffer.from([0xc7, 0xc9, 0xc6, 0xb8]), pad])), 'application/octet-stream');
  assert.equal(storedMime('image/webp', null, Buffer.concat([Buffer.from([0xd2, 0xc9, 0xc6, 0xc6, 0, 0, 0, 0, 0xd7, 0xc5, 0xc2, 0xd0]), pad])), 'application/octet-stream');
});
