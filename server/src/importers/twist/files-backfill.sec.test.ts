import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one, run, tx } from '../../db/db.ts';
import { localHash } from '../../sync/twist/hash.ts';
import { putMap } from '../../sync/twist/store.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../../testing.ts';
import type { RawResponse, Transport } from './download.ts';
import { DEFAULT_INLINE_BEFORE, backfillLogPath, backfillTwistFiles, type BackfillOptions } from './files-backfill.ts';

const COOKIE = 'twist_session=admin-session';
const ok = (data: Buffer | string, type = 'application/octet-stream'): RawResponse => ({
  status: 200, headers: { 'content-type': type, 'content-length': String(Buffer.byteLength(data)) },
  body: (async function* () { yield Buffer.from(data); })(), destroy: () => {},
});
const redirect = (location: string): RawResponse => ({ status: 302, headers: { location }, body: (async function* () {})(), destroy: () => {} });

function host(routes: Record<string, () => RawResponse>) {
  const seen: { host: string; path: string; cookie?: string }[] = [];
  const transport: Transport = async ({ url, headers }) => {
    seen.push({ host: url.hostname, path: url.pathname, cookie: headers.Cookie });
    const r = routes[url.hostname + url.pathname];
    return r ? r() : { status: 404, headers: {}, body: (async function* () {})(), destroy: () => {} };
  };
  return { seen, transport, resolve: async () => ['93.184.216.34'] };
}

const BEFORE_CUTOFF = Date.parse(DEFAULT_INLINE_BEFORE) / 1000 - 86400;
let nextTwist = 50000;
async function world() {
  const t = makeTestApp();
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const ch = (await admin.post(`/workspaces/${ws}/channels`, { name: 'general-ish' })).json.channel;
  const bob = await inviteUser(t, admin, ws, 'bob@example.com');
  await admin.post(`/channels/${ch.id}/members`, { userIds: [bob.user.id] }).catch(() => {});
  const fromTwist = (table: string, kind: 'thread' | 'comment', id: number) => {
    const row = one<any>(t.db, `SELECT * FROM ${table} WHERE id = ?`, id);
    tx(t.db, () => putMap(t.db, ws, kind, ++nextTwist, id, { local_hash: localHash(row) }));
  };
  const opts = (h: ReturnType<typeof host>, extra: Partial<BackfillOptions> = {}): BackfillOptions => ({
    workspaceId: ws, dataDir: t.config.dataDir, publicUrl: 'https://chat.example.com', quotaBytes: null, cookie: COOKIE,
    logPath: backfillLogPath(t.config.dataDir, ws), baseDelayMs: 0, retries: 0,
    downloadOptions: { transport: h.transport, resolve: h.resolve }, ...extra,
  });
  return { t, ws, admin, ch, bob, fromTwist, opts };
}

// F1: a member who can post in Twist (not in Hidoki) pastes a files.twist.com link they could not open
// themselves (a file from a DM of the cookie owner, another Twist workspace, a channel they left).
// The text is "as Twist sent it", so the admin's cookie fetches it and the poster's audience can read it.
test('F1: a link written in Twist by a member is not fetched with the admin cookie, and is listed for review', async () => {
  const w = await world();
  const secret = 'https://files.twist.com/other-ws/as/1/admins-dm-payroll.pdf';
  const th = (await w.admin.post(`/channels/${w.ch.id}/threads`, { title: 'hi', content: 'x' })).json.thread;
  // Simulate bob posting this in the Twist app: content arrives via sync, mapped, baseline = current.
  run(w.t.db, 'UPDATE threads SET content = ?, creator = ? WHERE id = ?', 'look ' + secret, w.bob.user.id, th.id);
  w.fromTwist('threads', 'thread', th.id);
  const h = host({ 'files.twist.com/other-ws/as/1/admins-dm-payroll.pdf': () => ok('%PDF-1.4 SALARIES', 'application/pdf') });
  const r = await backfillTwistFiles(w.t.db, w.opts(h));
  // Desired: bob must not get bytes the cookie owner could see and bob could not.
  assert.equal(r.stored, 0);
  assert.equal(h.seen.length, 0, 'nothing was fetched with the admin cookie for a link bob wrote');
  assert.deepEqual([r.review.links, r.review.posts], [1, ['thread:' + th.id]]);
  assert.equal(one<any>(w.t.db, 'SELECT content FROM threads WHERE id = ?', th.id).content, 'look ' + secret);
  w.t.cleanup();
});

// F2: per-audience copies are full byte copies with no total budget, and the sync limit counts URLs,
// not copies. One Twist URL linked from N threads becomes N full copies in one pass.
test('F2: one URL linked from many threads makes a full copy per thread in a single limited sync pass', async () => {
  const w = await world();
  const u = 'https://files.twist.com/big/as/1/video.bin';
  const blob = Buffer.alloc(256 * 1024, 7);
  const N = 30;
  for (let i = 0; i < N; i++) {
    const th = (await w.admin.post(`/channels/${w.ch.id}/threads`, { title: 't' + i, content: 'x' })).json.thread;
    run(w.t.db, 'UPDATE threads SET attachments = ? WHERE id = ?', JSON.stringify([{ url: u, fileName: 'video.bin', mime: 'application/octet-stream', size: blob.length, remote: true }]), th.id);
    // Posted before the cutoff: a newer post isn't fetched at all.
    run(w.t.db, 'UPDATE threads SET posted_at = ? WHERE id = ?', BEFORE_CUTOFF, th.id);
    w.fromTwist('threads', 'thread', th.id);
  }
  const h = host({ 'files.twist.com/big/as/1/video.bin': () => ok(blob) });
  const r = await backfillTwistFiles(w.t.db, w.opts(h, { limit: 1, concurrency: 1 }));
  console.log('downloads', h.seen.length, 'stored', r.stored, 'bytes', r.storedBytes);
  assert.equal(h.seen.length, 1);
  assert.ok(r.storedBytes <= blob.length * 2, `limit 1 still wrote ${r.stored} copies, ${r.storedBytes} bytes`);
  w.t.cleanup();
});

// F3: a 200 HTML login page is stored when the link ends .html and Twist gave no size (every inline link).
test('F3: an inline .html link answered with the login page (200) is stored as the file', async () => {
  const w = await world();
  const th = (await w.admin.post(`/channels/${w.ch.id}/threads`, { title: 'doc', content: 'x' })).json.thread;
  run(w.t.db, 'UPDATE threads SET content = ? WHERE id = ?', 'see https://files.twist.com/d/as/1/report.html', th.id);
  w.fromTwist('threads', 'thread', th.id);
  const h = host({ 'files.twist.com/d/as/1/report.html': () => ok('<!DOCTYPE html><html><body><form action="/login">Log in to Twist</form></body></html>', 'text/html') });
  const r = await backfillTwistFiles(w.t.db, w.opts(h));
  assert.equal(r.stored, 0, 'login page stored as report.html');
  w.t.cleanup();
});

// Control: cookie never leaves files.twist.com across redirects, and http downgrade is refused.
test('control: cookie stripped after a redirect off files.twist.com and not restored on the way back', async () => {
  const w = await world();
  const th = (await w.admin.post(`/channels/${w.ch.id}/threads`, { title: 'r', content: 'x' })).json.thread;
  run(w.t.db, 'UPDATE threads SET content = ? WHERE id = ?', 'a https://files.twist.com/r/as/1/a.bin b https://files.twist.com/r/as/1/b.bin c https://FILES.twist.com/r/as/1/c.bin', th.id);
  w.fromTwist('threads', 'thread', th.id);
  const h = host({
    'files.twist.com/r/as/1/a.bin': () => redirect('https://cdn.attacker.example/x'),
    'cdn.attacker.example/x': () => redirect('https://files.twist.com/r/as/1/back'),
    'files.twist.com/r/as/1/back': () => ok('A'),
    'files.twist.com/r/as/1/b.bin': () => redirect('http://files.twist.com/r/as/1/plain'),
  });
  await backfillTwistFiles(w.t.db, w.opts(h, { concurrency: 1 })).catch(() => {});
  console.log(JSON.stringify(h.seen.map((s) => [s.host, s.path, !!s.cookie])));
  assert.ok(h.seen.filter((s) => s.host !== 'files.twist.com').every((s) => !s.cookie));
  assert.ok(!h.seen.some((s) => s.path === '/r/as/1/back' && s.cookie));
  assert.ok(!h.seen.some((s) => s.path === '/r/as/1/plain'));
  w.t.cleanup();
});

// The control above links inline only, which the backfill no longer fetches. The same redirects
// from upload attachments, so the cookie handling is exercised.
test('control (uploads): cookie stripped after a redirect off files.twist.com and not restored on the way back', async () => {
  const w = await world();
  const th = (await w.admin.post(`/channels/${w.ch.id}/threads`, { title: 'r', content: 'x' })).json.thread;
  const up = (name: string) => ({ url: 'https://files.twist.com/r/as/1/' + name, fileName: name, mime: 'application/octet-stream', size: 1, remote: true });
  run(w.t.db, 'UPDATE threads SET attachments = ? WHERE id = ?', JSON.stringify([up('a.bin'), up('b.bin')]), th.id);
  run(w.t.db, 'UPDATE threads SET posted_at = ? WHERE id = ?', BEFORE_CUTOFF, th.id);
  w.fromTwist('threads', 'thread', th.id);
  const h = host({
    'files.twist.com/r/as/1/a.bin': () => redirect('https://cdn.attacker.example/x'),
    'cdn.attacker.example/x': () => redirect('https://files.twist.com/r/as/1/back'),
    'files.twist.com/r/as/1/back': () => ok('A'),
    'files.twist.com/r/as/1/b.bin': () => redirect('http://files.twist.com/r/as/1/plain'),
  });
  await backfillTwistFiles(w.t.db, w.opts(h, { concurrency: 1 })).catch(() => {});
  assert.ok(h.seen.some((s) => s.host === 'cdn.attacker.example'), 'the redirect chain ran');
  assert.ok(h.seen.some((s) => s.path === '/r/as/1/a.bin' && s.cookie === COOKIE), 'the first hop carried the cookie');
  assert.ok(h.seen.filter((s) => s.host !== 'files.twist.com').every((s) => !s.cookie));
  assert.ok(!h.seen.some((s) => s.path === '/r/as/1/back' && s.cookie));
  assert.ok(!h.seen.some((s) => s.path === '/r/as/1/plain'));
  w.t.cleanup();
});
