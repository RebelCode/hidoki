import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { all, jsonParse, one, run, tx } from '../../db/db.ts';
import { localHash } from '../../sync/twist/hash.ts';
import { LOCAL_ORIGIN, putMap } from '../../sync/twist/store.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../../testing.ts';
import type { RawResponse, Transport } from './download.ts';
import { backfillLogPath, backfillTwistFiles, CookieRejectedError, rewriteItem, twistFileId, type BackfillOptions } from './files-backfill.ts';

const COOKIE = 'twist_session=fake-session-for-tests';
// The review list without its allow lines, which carry each post's baseline.
const listed = (r: { review: { links: number; posts: string[] } }) => ({ links: r.review.links, posts: r.review.posts });
const BASE = 'https://files.twist.com/';
const url = (name: string) => BASE + 'abc' + name.length + '/as/1/' + encodeURIComponent(name);

const png = (w: number, h: number) => {
  const b = Buffer.alloc(40);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};

type Route = (u: URL, attempt: number) => RawResponse;
const ok = (data: Buffer | string, type = 'application/octet-stream'): RawResponse => ({
  status: 200,
  headers: { 'content-type': type, 'content-length': String(Buffer.byteLength(data)) },
  body: (async function* () {
    yield Buffer.from(data);
  })(),
  destroy: () => {},
});
const status = (code: number, headers: Record<string, string> = {}): RawResponse => ({ status: code, headers, body: (async function* () {})(), destroy: () => {} });

// A fake files.twist.com: answers by path, counts requests and records whether the cookie came along.
function filesHost(routes: Record<string, Route>) {
  const seen: { host: string; path: string; cookie?: string; referer?: string }[] = [];
  const attempts = new Map<string, number>();
  const transport: Transport = async ({ url: u, headers }) => {
    seen.push({ host: u.hostname, path: u.pathname, cookie: headers.Cookie, referer: headers.Referer });
    const n = (attempts.get(u.pathname) ?? 0) + 1;
    attempts.set(u.pathname, n);
    const route = routes[u.hostname + u.pathname];
    if (!route) return status(404);
    return route(u, n);
  };
  return { seen, transport, resolve: async () => ['93.184.216.34'] };
}

async function setup() {
  const t = makeTestApp();
  const { admin, workspace } = await setupAdmin(t);
  const ch = (await admin.post(`/workspaces/${workspace.id}/channels`, { name: 'files' })).json.channel;
  const thread = (await admin.post(`/channels/${ch.id}/threads`, { title: 'Pics', content: 'see below' })).json.thread;
  const comment = (await admin.post(`/threads/${thread.id}/comments`, { content: 'x' })).json.comment;
  const ws = workspace.id as number;
  const opts = (host: ReturnType<typeof filesHost>, extra: Partial<BackfillOptions> = {}): BackfillOptions => ({
    workspaceId: ws, dataDir: t.config.dataDir, publicUrl: 'https://chat.example.com', quotaBytes: null, cookie: COOKIE,
    logPath: backfillLogPath(t.config.dataDir, ws), baseDelayMs: 0, retries: 1,
    // A day ago: posts from fromTwist are older, posts created now are newer.
    inlineBefore: Math.floor(Date.now() / 1000) - 86400,
    downloadOptions: { transport: host.transport, resolve: host.resolve }, ...extra,
  });
  const remote = (name: string, size: number, mime = 'image/png') => ({ url: url(name), fileName: name, mime, size, remote: true });
  const table = { thread: 'threads', comment: 'comments', message: 'conversation_messages' } as const;
  let nextTwistId = 9000;
  const twistIds = new Map<string, number>();
  // The post as Twist sent it: mapped to a Twist id, with the sync baseline at its current state.
  // Posted a month ago unless a test says otherwise, so before the default cutoff below.
  const fromTwist = (kind: keyof typeof table, id: number, fields: { origin?: string; postedAt?: number } = {}) => {
    const { postedAt = Math.floor(Date.now() / 1000) - 30 * 86400, ...mapFields } = fields;
    run(t.db, `UPDATE ${table[kind]} SET posted_at = ? WHERE id = ?`, postedAt, id);
    const row = one<any>(t.db, `SELECT * FROM ${table[kind]} WHERE id = ?`, id);
    const src = twistIds.get(kind + id) ?? ++nextTwistId;
    twistIds.set(kind + id, src);
    tx(t.db, () => putMap(t.db, ws, kind, src, id, { local_hash: localHash(row), ...(mapFields as object) }));
  };
  const setThread = (attachments: object[], content = 'see below') => {
    run(t.db, 'UPDATE threads SET attachments = ?, content = ? WHERE id = ?', JSON.stringify(attachments), content, thread.id);
    fromTwist('thread', thread.id);
  };
  const setComment = (content: string, attachments: object[] = []) => {
    run(t.db, 'UPDATE comments SET content = ?, attachments = ? WHERE id = ?', content, JSON.stringify(attachments), comment.id);
    fromTwist('comment', comment.id);
  };
  const threadRow = () => one<any>(t.db, 'SELECT * FROM threads WHERE id = ?', thread.id);
  const commentRow = () => one<any>(t.db, 'SELECT * FROM comments WHERE id = ?', comment.id);
  // Copies in this thread (the thread and its comments) share an id.
  const fid = (u: string) => twistFileId(ws, 'thread:' + thread.id, u);
  const partFiles = () => {
    const dir = path.join(t.config.dataDir, 'files', String(ws));
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.part'));
  };
  const fileCount = () => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM files WHERE workspace_id = ?', ws)!.n;
  return { t, ws, admin, ch, thread, comment, opts, remote, setThread, setComment, fromTwist, threadRow, commentRow, fid, partFiles, fileCount };
}

test('copies attachments and text links into storage, repoints the posts and links the files', async () => {
  const s = await setup();
  const image = png(640, 480);
  const doc = Buffer.from('%PDF-1.4 hello');
  s.setThread([
    s.remote('shot.png', image.length),
    { url: 'https://example.com/page', fileName: 'A page', mime: 'text/html', size: 0, title: 'A page' },
    s.remote('inline.png', image.length),
    s.remote('notes.pdf', doc.length, 'application/pdf'),
  ]);
  s.setComment(`Look ![shot](${url('inline.png')}) and ${url('notes.pdf')}.`);
  const host = filesHost({
    ['files.twist.com' + new URL(url('shot.png')).pathname]: () => ok(image, 'image/png'),
    ['files.twist.com' + new URL(url('inline.png')).pathname]: () => ok(image, 'image/png'),
    ['files.twist.com' + new URL(url('notes.pdf')).pathname]: () => ok(doc, 'application/pdf'),
  });
  const r = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.equal(r.urls, 3);
  assert.equal(r.stored, 3);
  assert.equal(r.failed, 0);
  assert.equal(r.rewritten, 2);
  assert.deepEqual(listed(r), { links: 0, posts: [] });
  assert.ok(host.seen.length === 3 && host.seen.every((x) => x.cookie === COOKIE));

  const atts = jsonParse<any[]>(s.threadRow().attachments, []);
  const id = s.fid(url('shot.png'));
  assert.equal(atts[0].fileId, id);
  assert.equal(atts[0].url, '/api/v1/files/' + id + '/shot.png');
  assert.equal(atts[0].remote, undefined);
  assert.deepEqual([atts[0].width, atts[0].height, atts[0].mime], [640, 480, 'image/png']);
  assert.equal(atts[1].url, 'https://example.com/page', 'a link preview elsewhere is left alone');
  const f = one<any>(s.t.db, 'SELECT * FROM files WHERE id = ?', id);
  assert.deepEqual(readFileSync(path.join(s.t.config.dataDir, f.path)), image);

  const inlineId = s.fid(url('inline.png'));
  const pdfId = s.fid(url('notes.pdf'));
  assert.equal(s.commentRow().content, `Look ![shot](/api/v1/files/${inlineId}/inline.png) and https://chat.example.com/api/v1/files/${pdfId}/notes.pdf.`);
  const refs = all<any>(s.t.db, 'SELECT file_id, target_type, target_id FROM file_refs ORDER BY target_type, file_id').map((x) => x.target_type + ':' + x.file_id);
  assert.deepEqual(refs.sort(), ['comment:' + inlineId, 'comment:' + pdfId, 'thread:' + id, 'thread:' + inlineId, 'thread:' + pdfId].sort());
  assert.deepEqual(s.partFiles(), []);
  assert.equal(one<any>(s.t.db, 'SELECT count(*) AS n FROM files WHERE unlinked_at IS NOT NULL').n, 0, 'none of them waits to be erased');

  // The file serves to a member through the normal files route.
  const res = await s.t.app.request(atts[0].url, { headers: { authorization: 'Bearer ' + (await setupToken(s)) } });
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), image);
  s.t.cleanup();
});

async function setupToken(s: Awaited<ReturnType<typeof setup>>) {
  const login = await s.t.client().post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
  return login.json.token as string;
}

test('without a cookie the run asks files.twist.com from twist.com, and the Referer never follows a redirect', async () => {
  const s = await setup();
  const img = png(7, 9);
  s.setThread([s.remote('a.png', img.length)]);
  const host = filesHost({
    ['files.twist.com' + new URL(url('a.png')).pathname]: () => status(302, { location: 'https://cdn.example.net/a.png?Signature=x' }),
    'cdn.example.net/a.png': () => ok(img, 'image/png'),
  });
  const r = await backfillTwistFiles(s.t.db, s.opts(host, { cookie: undefined }));
  assert.equal(r.stored, 1);
  assert.deepEqual(host.seen.map((x) => [x.host, x.referer ?? null, x.cookie ?? null]),
    [['files.twist.com', 'https://twist.com/', null], ['cdn.example.net', null, null]]);
});

test('an .html upload of unknown size that the file CDN served is stored, a page from twist.com is not', async () => {
  const s = await setup();
  const page = '<!DOCTYPE html><html><body>Report</body></html>';
  s.setThread([{ ...s.remote('report.html', 0, 'text/html'), size: undefined }]);
  const host = filesHost({
    ['files.twist.com' + new URL(url('report.html')).pathname]: () => status(302, { location: 'https://d327di8piakhpb.cloudfront.net/report.html?Signature=x' }),
    'd327di8piakhpb.cloudfront.net/report.html': () => ok(page, 'text/html'),
  });
  const r = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([r.stored, r.failed], [1, 0]);

  // Control: the same page from any other host is taken for a login page.
  const s2 = await setup();
  s2.setThread([{ ...s2.remote('report.html', 0, 'text/html'), size: undefined }]);
  const other = filesHost({
    ['files.twist.com' + new URL(url('report.html')).pathname]: () => status(302, { location: 'https://idp.example.net/authorize' }),
    'idp.example.net/authorize': () => ok(page, 'text/html'),
  });
  await assert.rejects(backfillTwistFiles(s2.t.db, s2.opts(other)), CookieRejectedError);
});

test('stops at once when files.twist.com answers with its login page', async () => {
  const s = await setup();
  s.setThread([s.remote('a.png', 40), s.remote('b.png', 40)]);
  const before = s.threadRow().attachments;
  const loginHost = filesHost({
    ['files.twist.com' + new URL(url('a.png')).pathname]: () => status(302, { location: 'https://twist.com/login?next=/x' }),
    ['files.twist.com' + new URL(url('b.png')).pathname]: () => status(302, { location: 'https://twist.com/login?next=/x' }),
    'twist.com/login': () => ok('<!DOCTYPE html><html><body>Log in</body></html>', 'text/html; charset=utf-8'),
  });
  await assert.rejects(backfillTwistFiles(s.t.db, s.opts(loginHost)), CookieRejectedError);
  assert.equal(loginHost.seen.filter((x) => x.host === 'files.twist.com').length, 1, 'only the first file was tried');
  assert.equal(loginHost.seen.find((x) => x.host === 'twist.com')?.cookie, undefined, 'the cookie never leaves files.twist.com');
  assert.equal(s.threadRow().attachments, before);
  assert.equal(s.fileCount(), 0);
  assert.deepEqual(s.partFiles(), []);
  const log = JSON.parse(readFileSync(backfillLogPath(s.t.config.dataDir, s.ws), 'utf8'));
  assert.equal(log.failures['thread:' + s.thread.id + ' ' + url('a.png')].reason, 'login-page');
  assert.ok(!JSON.stringify(log).includes('fake-session'), 'the log never holds the cookie');

  // An HTML page served straight back (no redirect) is caught too.
  const htmlHost = filesHost({ ['files.twist.com' + new URL(url('a.png')).pathname]: () => ok('<html><head><title>Twist</title></head></html>', 'text/html') });
  await assert.rejects(backfillTwistFiles(s.t.db, s.opts(htmlHost)), CookieRejectedError);
  assert.equal(s.fileCount(), 0);
  s.t.cleanup();
});

test('a size that differs from what Twist reported fails that file and leaves the post alone', async () => {
  const s = await setup();
  s.setThread([s.remote('short.png', 999)]);
  const before = s.threadRow().attachments;
  const host = filesHost({ ['files.twist.com' + new URL(url('short.png')).pathname]: () => ok(png(1, 1), 'image/png') });
  const r = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.equal(r.stored, 0);
  assert.equal(r.failed, 1);
  assert.deepEqual(r.failureReasons, { 'size-mismatch': 1 });
  assert.equal(r.rewritten, 0);
  assert.equal(s.threadRow().attachments, before);
  assert.equal(s.fileCount(), 0);
  assert.deepEqual(s.partFiles(), []);
  const log = JSON.parse(readFileSync(backfillLogPath(s.t.config.dataDir, s.ws), 'utf8'));
  assert.match(log.failures['thread:' + s.thread.id + ' ' + url('short.png')].detail, /999 bytes, got 40/);
  s.t.cleanup();
});

test('resumes after a partial run: stored files are not fetched again and failures are retried', async () => {
  const s = await setup();
  const image = png(2, 2);
  s.setThread([s.remote('one.png', 40), s.remote('two.png', 40), s.remote('three.png', 40)]);
  const flaky = { down: true };
  const host = filesHost({
    ['files.twist.com' + new URL(url('one.png')).pathname]: () => ok(image, 'image/png'),
    ['files.twist.com' + new URL(url('two.png')).pathname]: () => (flaky.down ? status(503) : ok(image, 'image/png')),
    ['files.twist.com' + new URL(url('three.png')).pathname]: () => ok(image, 'image/png'),
  });
  const first = await backfillTwistFiles(s.t.db, s.opts(host, { limit: 2, concurrency: 1 }));
  assert.deepEqual([first.attempted, first.stored, first.failed], [2, 1, 1]);
  assert.deepEqual(first.failureReasons, { http503: 1 });
  assert.equal(host.seen.filter((x) => x.path.includes('two.png')).length, 2, 'a 503 is retried before it counts as failed');
  const partial = jsonParse<any[]>(s.threadRow().attachments, []);
  assert.deepEqual(partial.map((a) => !!a.fileId), [true, false, false], 'the post points at what is stored so far');

  flaky.down = false;
  host.seen.length = 0;
  const second = await backfillTwistFiles(s.t.db, s.opts(host));
  // one.png is already repointed, so the scan no longer counts it.
  assert.deepEqual([second.urls, second.attempted, second.stored, second.failed], [2, 2, 2, 0]);
  assert.deepEqual(host.seen.map((x) => decodeURIComponent(x.path.split('/').pop()!)).sort(), ['three.png', 'two.png']);
  assert.ok(jsonParse<any[]>(s.threadRow().attachments, []).every((a) => a.fileId));
  const log = JSON.parse(readFileSync(backfillLogPath(s.t.config.dataDir, s.ws), 'utf8'));
  assert.deepEqual(log.failures, {}, 'a retried success clears its failure');
  assert.equal(log.runs.length, 2);
  s.t.cleanup();
});

test('inline links: markdown targets go relative, bare links absolute, other Twist links untouched', async () => {
  const s = await setup();
  const image = png(3, 3);
  const a = url('a.png');
  const content = `![a](${a}) twice ![again](${a} "title"), bare ${a}, list [doc](${a}), app link https://twist.com/a/1/ch/2 and unknown https://files.twist.com/zzz/as/1/missing.png`;
  s.setThread([s.remote('a.png', image.length)]);
  s.setComment(content);
  const host = filesHost({ ['files.twist.com' + new URL(a).pathname]: () => ok(image, 'image/png') });
  const r = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([r.urls, r.stored, r.failed, r.rewritten], [2, 1, 1, 2]);
  assert.deepEqual(r.failureReasons, { http404: 1 }, 'the unknown link is tried, and its failure leaves it as it was');
  assert.deepEqual(listed(r), { links: 0, posts: [] });
  assert.equal(host.seen.filter((x) => x.path.includes('a.png')).length, 1);
  assert.equal(host.seen.filter((x) => x.path.includes('a.png')).length, 1, 'one download for a URL used several times');
  const link = '/api/v1/files/' + s.fid(a) + '/a.png';
  assert.equal(s.commentRow().content,
    `![a](${link}) twice ![again](${link} "title"), bare https://chat.example.com${link}, list [doc](${link}), app link https://twist.com/a/1/ch/2 and unknown https://files.twist.com/zzz/as/1/missing.png`);
  s.t.cleanup();
});

test('inline images with Twist size hints fetch the original once and share the attachment copy', async () => {
  const s = await setup();
  const image = png(800, 600);
  const a = url('hint.png');
  s.setThread([s.remote('hint.png', image.length)], `![hint.png](${a}?width=800&height=600)`);
  s.setComment(`small ![x](${a}?width=200&height=150) again`);
  const host = filesHost({ ['files.twist.com' + new URL(a).pathname]: (u) => (u.search ? status(400) : ok(image, 'image/png')) });
  const r = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([r.urls, r.stored, r.failed, r.rewritten], [1, 1, 0, 2]);
  assert.equal(host.seen.length, 1, 'one download, without the size hints');
  const link = '/api/v1/files/' + s.fid(a) + '/hint.png';
  assert.equal(s.threadRow().content, `![hint.png](${link})`);
  assert.equal(jsonParse<any[]>(s.threadRow().attachments, [])[0].fileId, s.fid(a));
  assert.equal(s.commentRow().content, `small ![x](${link}) again`);
  s.t.cleanup();
});

test('only links as Twist sent them are fetched: posts written or changed in Hidoki are left alone', async () => {
  const s = await setup();
  const image = png(6, 6);
  const post = async (title: string, content: string) => (await s.admin.post(`/channels/${s.ch.id}/threads`, { title, content })).json.thread.id as number;
  // Each post below carries an upload attachment and a link to it, so only where it came from stops the fetch.
  const withUpload = async (title: string, name: string) => {
    const id = await post(title, `![x](${url(name)})`);
    run(s.t.db, 'UPDATE threads SET attachments = ? WHERE id = ?', JSON.stringify([s.remote(name, image.length)]), id);
    return id;
  };
  // Written in Hidoki, never seen by Twist.
  const local = await withUpload('local', 'local.png');
  // Written in Hidoki and sent to Twist, so it has a Twist id.
  const sent = await withUpload('sent', 'sent.png');
  s.fromTwist('thread', sent, { origin: LOCAL_ORIGIN });
  // From Twist, then edited here: the edit went out to Twist, so the text is Hidoki's.
  const edited = await withUpload('edited', 'edited.png');
  s.fromTwist('thread', edited);
  run(s.t.db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, payload, status, next_at, created_at) VALUES (?, 'thread', ?, 'update', '{}', 'sent', 0, 0)", s.ws, edited);
  // From Twist with an upload, then its text edited here while sync was off: the attachment is
  // still Twist's, the link added to the text is not, even though it's to the same upload.
  s.setComment('from Twist', [s.remote('kept.png', image.length)]);
  run(s.t.db, 'UPDATE comments SET content = ? WHERE id = ?', `added here ![p](${url('kept.png')})`, s.comment.id);

  const before = (id: number) => one<any>(s.t.db, 'SELECT content, attachments FROM threads WHERE id = ?', id);
  const was = { local: before(local), sent: before(sent), edited: before(edited) };
  const host = filesHost(Object.fromEntries(['local.png', 'sent.png', 'edited.png', 'kept.png']
    .map((n) => ['files.twist.com' + new URL(url(n)).pathname, () => ok(image, 'image/png')])));
  const dry = await backfillTwistFiles(s.t.db, s.opts(host, { dryRun: true }));
  const review = { links: 7, posts: ['thread:' + local, 'thread:' + sent, 'thread:' + edited, 'comment:' + s.comment.id] };
  assert.equal(dry.urls, 1);
  assert.deepEqual(listed(dry), review);
  const r = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([r.urls, r.stored, r.rewritten], [1, 1, 1]);
  assert.deepEqual(listed(r), review);
  assert.deepEqual(host.seen.map((x) => decodeURIComponent(x.path.split('/').pop()!)), ['kept.png']);
  assert.deepEqual({ local: before(local), sent: before(sent), edited: before(edited) }, was);
  assert.equal(jsonParse<any[]>(s.commentRow().attachments, [])[0].fileId, s.fid(url('kept.png')));
  assert.equal(s.commentRow().content, `added here ![p](${url('kept.png')})`, 'the text edited here keeps its link');
  s.t.cleanup();
});

test('a Twist upload in a private conversation and in a channel gets a hard-linked copy each; a newer bare link gets nothing', async () => {
  const s = await setup();
  const image = png(7, 7);
  const bob = await inviteUser(s.t, s.admin, s.ws, 'bob@example.com');
  const carol = await inviteUser(s.t, s.admin, s.ws, 'carol@example.com');
  const conv = (await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [bob.user.id], content: 'just us' })).json.conversation;
  const msg = one<any>(s.t.db, 'SELECT id FROM conversation_messages WHERE conversation_id = ?', conv.id).id as number;
  const secret = url('secret.png');
  run(s.t.db, 'UPDATE conversation_messages SET attachments = ? WHERE id = ?', JSON.stringify([s.remote('secret.png', image.length)]), msg);
  s.fromTwist('message', msg);
  // The same file attached in a channel thread too.
  s.setThread([s.remote('secret.png', image.length)], `also here ![secret](${secret})`);
  // A channel thread that links it after the cutoff: listed for review, not fetched.
  const pasted = (await s.admin.post(`/channels/${s.ch.id}/threads`, { title: 'pasted', content: `look ![secret](${secret})` })).json.thread.id as number;
  s.fromTwist('thread', pasted, { postedAt: Math.floor(Date.now() / 1000) - 60 });
  const host = filesHost({ ['files.twist.com' + new URL(secret).pathname]: () => ok(image, 'image/png') });
  const r = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([r.urls, r.copies, r.downloads, r.linked, r.stored, r.storedBytes, r.failed, r.rewritten], [1, 2, 1, 1, 2, image.length, 0, 2]);
  assert.deepEqual(listed(r), { links: 1, posts: ['thread:' + pasted] });
  assert.equal(host.seen.length, 1, 'downloaded once, hard-linked for the second audience');
  assert.equal(one<any>(s.t.db, 'SELECT content FROM threads WHERE id = ?', pasted).content, `look ![secret](${secret})`);

  const convCopy = twistFileId(s.ws, 'conversation:' + conv.id, secret);
  const channelCopy = s.fid(secret);
  assert.notEqual(convCopy, channelCopy);
  assert.equal(jsonParse<any[]>(one<any>(s.t.db, 'SELECT attachments FROM conversation_messages WHERE id = ?', msg).attachments, [])[0].fileId, convCopy);
  assert.equal(s.threadRow().content, `also here ![secret](/api/v1/files/${channelCopy}/secret.png)`);
  const inode = (id: string) => statSync(path.join(s.t.config.dataDir, one<any>(s.t.db, 'SELECT path FROM files WHERE id = ?', id).path)).ino;
  assert.equal(inode(convCopy), inode(channelCopy), 'one set of bytes on disk');
  const refs = (id: string) => all<any>(s.t.db, 'SELECT target_type, target_id FROM file_refs WHERE file_id = ?', id).map((x) => x.target_type + ':' + x.target_id);
  assert.deepEqual(refs(convCopy), ['message:' + msg]);
  assert.deepEqual(refs(channelCopy), ['thread:' + s.thread.id]);

  const get = (c: typeof bob.client, id: string) => c.get(`/api/v1/files/${id}/secret.png`).then((x) => x.status);
  assert.equal(await get(carol.client, channelCopy), 200, 'carol sees the channel post, so its copy');
  assert.equal(await get(carol.client, convCopy), 404, 'but not the conversation copy');
  assert.equal(await get(bob.client, convCopy), 200);
  s.t.cleanup();
});

test('an .html upload answered with a page is refused as the login page unless Twist\'s size says it is the file', async () => {
  const s = await setup();
  const page = '<!DOCTYPE html><html><body><form action="/login">Log in</form></body></html>';
  s.setThread([s.remote('unknown.html', 0, 'text/html'), s.remote('known.html', Buffer.byteLength(page), 'text/html')]);
  const host = filesHost({
    ['files.twist.com' + new URL(url('unknown.html')).pathname]: () => ok(page, 'text/html'),
    ['files.twist.com' + new URL(url('known.html')).pathname]: () => ok(page, 'text/html'),
  });
  // unknown.html goes first and alone, and a refused first file stops the run.
  await assert.rejects(backfillTwistFiles(s.t.db, s.opts(host)), CookieRejectedError);
  assert.equal(s.fileCount(), 0);
  s.setThread([s.remote('known.html', Buffer.byteLength(page), 'text/html')]);
  const r = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([r.stored, r.failed], [1, 0], 'an .html upload whose size matches Twist\'s is the real file');
  s.t.cleanup();
});

test('a run stops at its byte budget, and --limit counts copies', async () => {
  const s = await setup();
  const big = Buffer.alloc(3000, 1);
  s.setThread([s.remote('one.bin', big.length, 'application/octet-stream'), s.remote('two.bin', big.length, 'application/octet-stream'), s.remote('three.bin', big.length, 'application/octet-stream')]);
  const host = filesHost(Object.fromEntries(['one.bin', 'two.bin', 'three.bin'].map((n) => ['files.twist.com' + new URL(url(n)).pathname, () => ok(big)])));
  const limited = await backfillTwistFiles(s.t.db, s.opts(host, { limit: 1 }));
  assert.deepEqual([limited.attempted, limited.stored], [1, 1]);
  const r = await backfillTwistFiles(s.t.db, s.opts(host, { maxBytes: 4000, concurrency: 1 }));
  assert.deepEqual([r.stored, r.storedBytes, r.failureReasons], [1, big.length, { 'over-budget': 1 }]);
  assert.match(r.stoppedEarly ?? '', /byte budget/);
  assert.equal(s.fileCount(), 2);
  assert.deepEqual(s.partFiles(), []);
  s.t.cleanup();
});

test('inline links in posts Twist created before --inline-before are fetched; newer posts and posts edited here keep theirs for review', async () => {
  const s = await setup();
  const image = png(8, 8);
  const cutoff = Date.parse('2026-11-27T00:00:00Z') / 1000;
  const old = url('old.png');
  const other = url('other.png');
  const edited = url('edited.png');
  const post = async (title: string, content: string, postedAt: number) => {
    const id = (await s.admin.post(`/channels/${s.ch.id}/threads`, { title, content })).json.thread.id as number;
    s.fromTwist('thread', id, { postedAt });
    return id;
  };
  // A pasted image in an old Twist post: no attachment, so only the date clears it.
  s.setThread([], `pasted ![old](${old}?width=8&height=8)`);
  run(s.t.db, 'UPDATE threads SET posted_at = ? WHERE id = ?', cutoff - 86400, s.thread.id);
  // The same file linked again after the cutoff, in the same thread.
  s.setComment(`again ![old](${old})`);
  run(s.t.db, 'UPDATE comments SET posted_at = ? WHERE id = ?', cutoff + 60, s.comment.id);
  // A newer Twist post with its own link.
  const newer = await post('newer', `![o](${other})`, cutoff + 3600);
  // An old Twist post whose text was then edited here.
  const changed = await post('changed', `![e](${edited})`, cutoff - 86400);
  run(s.t.db, 'UPDATE threads SET content = ? WHERE id = ?', `edited here ![e](${edited})`, changed);

  const host = filesHost(Object.fromEntries([old, other, edited].map((u) => ['files.twist.com' + new URL(u).pathname, () => ok(image, 'image/png')])));
  const before = (id: number) => one<any>(s.t.db, 'SELECT content FROM threads WHERE id = ?', id).content;
  const was = { comment: s.commentRow().content, newer: before(newer), changed: before(changed) };
  const review = { links: 3, posts: ['thread:' + newer, 'thread:' + changed, 'comment:' + s.comment.id] };

  // Control: a cutoff before every post fetches nothing.
  const none = await backfillTwistFiles(s.t.db, s.opts(host, { dryRun: true, inlineBefore: cutoff - 2 * 86400 }));
  assert.deepEqual([none.urls, none.review.links], [0, 4]);

  const r = await backfillTwistFiles(s.t.db, s.opts(host, { inlineBefore: cutoff }));
  assert.equal(r.inlineBefore, '2026-11-27T00:00:00.000Z');
  assert.deepEqual([r.urls, r.copies, r.stored, r.failed, r.rewritten], [1, 1, 1, 0, 1]);
  assert.deepEqual(host.seen.map((x) => x.path + (x.cookie ? ' +cookie' : '')), [new URL(old).pathname + ' +cookie'], 'the original, once, without the size hints');
  assert.equal(s.threadRow().content, `pasted ![old](/api/v1/files/${s.fid(old)}/old.png)`);
  assert.deepEqual({ comment: s.commentRow().content, newer: before(newer), changed: before(changed) }, was, 'newer and edited posts keep their links');
  assert.deepEqual(listed(r), review);
  s.t.cleanup();
});

test('the inline cutoff goes by when the text was last written in Twist: an old post edited after the cutoff is review-only', async () => {
  const s = await setup();
  const image = png(9, 9);
  const cutoff = Date.parse('2026-11-27T00:00:00Z') / 1000;
  const day = 86400;
  // Each is an old Twist post as the sync left it: posted before the cutoff, baseline at its current text.
  const post = async (title: string, link: string, times: { edited?: number; remoteEdited?: number }) => {
    const id = (await s.admin.post(`/channels/${s.ch.id}/threads`, { title, content: `![x](${link})` })).json.thread.id as number;
    run(s.t.db, 'UPDATE threads SET last_edited_at = ? WHERE id = ?', times.edited ?? null, id);
    s.fromTwist('thread', id, { postedAt: cutoff - 30 * day });
    if (times.remoteEdited) run(s.t.db, "UPDATE import_id_map SET remote_edited_at = ? WHERE kind = 'thread' AND local_id = ?", times.remoteEdited, id);
    return id;
  };
  // Edited in Twist today to add a link: the edit is after the cutoff.
  const editedAfter = await post('edited after', url('private.png'), { edited: cutoff + 3600 });
  // The same, with the edit time known only from what Twist last reported.
  const reportedAfter = await post('reported after', url('private2.png'), { remoteEdited: cutoff + 60 });
  // Edited in Twist well before the cutoff: still historic.
  const editedBefore = await post('edited before', url('fine.png'), { edited: cutoff - day });
  const host = filesHost(Object.fromEntries(['private.png', 'private2.png', 'fine.png'].map((n) => ['files.twist.com' + new URL(url(n)).pathname, () => ok(image, 'image/png')])));
  const content = (id: number) => one<any>(s.t.db, 'SELECT content FROM threads WHERE id = ?', id).content;

  const r = await backfillTwistFiles(s.t.db, s.opts(host, { inlineBefore: cutoff }));
  assert.deepEqual(host.seen.map((x) => decodeURIComponent(x.path.split('/').pop()!)), ['fine.png']);
  assert.deepEqual([r.urls, r.stored, r.rewritten], [1, 1, 1]);
  assert.deepEqual(listed(r), { links: 2, posts: ['thread:' + editedAfter, 'thread:' + reportedAfter] });
  assert.equal(content(editedAfter), `![x](${url('private.png')})`);
  assert.equal(content(reportedAfter), `![x](${url('private2.png')})`);
  assert.equal(content(editedBefore), `![x](/api/v1/files/${twistFileId(s.ws, 'thread:' + editedBefore, url('fine.png'))}/fine.png)`);

  // The rewrite checks again: a post edited in Twist after the scan cleared it keeps its link.
  const late = await post('edited mid-run', url('fine.png'), {});
  const copy = one<any>(s.t.db, 'SELECT * FROM files WHERE id = ?', twistFileId(s.ws, 'thread:' + editedBefore, url('fine.png')));
  const stored = new Map([['thread:' + late + ' ' + url('fine.png'), copy]]);
  run(s.t.db, 'UPDATE threads SET last_edited_at = ? WHERE id = ?', cutoff + 7200, late);
  const clear = { before: cutoff, allow: new Set<string>() };
  assert.equal(rewriteItem(s.t.db, s.ws, 'thread', late, new Set([url('fine.png')]), stored, 'https://chat.example.com', clear), false);
  assert.equal(content(late), `![x](${url('fine.png')})`);
  s.t.cleanup();
});

test('a cutoff later than now is refused before anything is read or fetched', async () => {
  const s = await setup();
  s.setThread([s.remote('a.png', 40)], `![a](${url('a.png')})`);
  const host = filesHost({});
  await assert.rejects(backfillTwistFiles(s.t.db, s.opts(host, { inlineBefore: Math.floor(Date.now() / 1000) + 3600 })), /in the future/);
  await assert.rejects(backfillTwistFiles(s.t.db, s.opts(host, { dryRun: true, inlineBefore: Math.floor(Date.now() / 1000) + 3600 })), /in the future/);
  assert.equal(host.seen.length, 0);
  assert.equal(existsSync(backfillLogPath(s.t.config.dataDir, s.ws)), false);
  s.t.cleanup();
});

test('an upload in a post written in Twist after the cutoff is listed for review, fetched once allowed, and still refused if edited here', async () => {
  const s = await setup();
  const image = png(10, 10);
  const recent = Math.floor(Date.now() / 1000) - 60;
  // Attached in Twist after the cutoff (s.opts uses a day ago).
  s.setThread([s.remote('late.png', image.length)]);
  s.fromTwist('thread', s.thread.id, { postedAt: recent });
  // Another late post, allowed after review, whose text was then edited here.
  s.setComment(`see ![e](${url('edited.png')})`, [s.remote('edited-att.png', image.length)]);
  s.fromTwist('comment', s.comment.id, { postedAt: recent });
  run(s.t.db, 'UPDATE comments SET content = ? WHERE id = ?', `changed here ![e](${url('edited.png')})`, s.comment.id);
  const host = filesHost(Object.fromEntries(['late.png', 'edited.png', 'edited-att.png'].map((n) => ['files.twist.com' + new URL(url(n)).pathname, () => ok(image, 'image/png')])));
  const paths = () => host.seen.map((x) => decodeURIComponent(x.path.split('/').pop()!)).sort();

  const before = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([before.urls, before.stored], [0, 0]);
  assert.deepEqual(listed(before), { links: 3, posts: ['thread:' + s.thread.id, 'comment:' + s.comment.id] });
  assert.equal(host.seen.length, 0);

  // The review prints an allow line per post, bound to its baseline; a bare key allows nothing.
  const hash = (kind: string, id: number) => one<any>(s.t.db, 'SELECT local_hash FROM import_id_map WHERE kind = ? AND local_id = ?', kind, id).local_hash;
  assert.deepEqual(before.review.allow, ['thread:' + s.thread.id + '@' + hash('thread', s.thread.id), 'comment:' + s.comment.id + '@' + hash('comment', s.comment.id)]);
  const bare = await backfillTwistFiles(s.t.db, s.opts(host, { allowPosts: new Set(['thread:' + s.thread.id, 'comment:' + s.comment.id]) }));
  assert.deepEqual([bare.urls, host.seen.length], [0, 0]);
  const allowPosts = new Set(before.review.allow);
  const r = await backfillTwistFiles(s.t.db, s.opts(host, { allowPosts }));
  assert.equal(r.allowedPosts, 2);
  // The comment's attachment is still as Twist sent it, so it's fetched; its edited text isn't.
  assert.deepEqual(paths(), ['edited-att.png', 'late.png']);
  assert.deepEqual([r.urls, r.stored, r.rewritten], [2, 2, 2]);
  assert.equal(jsonParse<any[]>(s.threadRow().attachments, [])[0].fileId, s.fid(url('late.png')));
  assert.equal(s.commentRow().content, `changed here ![e](${url('edited.png')})`, 'allowed, but edited here: the text keeps its link');
  assert.deepEqual(listed(r), { links: 1, posts: ['comment:' + s.comment.id] });
  s.t.cleanup();
});

test('an allow covers the post as reviewed: after an edit pulled from Twist it no longer matches', async () => {
  const s = await setup();
  const image = png(11, 11);
  const recent = Math.floor(Date.now() / 1000) - 60;
  s.setThread([], `menu ![m](${url('menu.png')})`);
  s.fromTwist('thread', s.thread.id, { postedAt: recent });
  const host = filesHost(Object.fromEntries(['menu.png', 'payroll.pdf'].map((n) => ['files.twist.com' + new URL(url(n)).pathname, () => ok(image, 'image/png')])));
  const reviewed = await backfillTwistFiles(s.t.db, s.opts(host, { dryRun: true }));
  const allowPosts = new Set(reviewed.review.allow);
  assert.equal(allowPosts.size, 1);
  // The author edits it in Twist after the review; the sync applies the edit and moves the baseline.
  s.setThread([], `menu ![m](${url('payroll.pdf')})`);
  s.fromTwist('thread', s.thread.id, { postedAt: recent });
  const r = await backfillTwistFiles(s.t.db, s.opts(host, { allowPosts }));
  assert.deepEqual([r.urls, r.stored, host.seen.length], [0, 0, 0]);
  assert.equal(r.review.allow.length, 1);
  assert.notDeepEqual(new Set(r.review.allow), allowPosts, 'the new state needs a new review');
  s.t.cleanup();
});

test('a second run is a no-op, and the dry run reports without writing', async () => {
  const s = await setup();
  const image = png(4, 4);
  s.setThread([s.remote('x.png', 40), s.remote('y.png', 0)]);
  s.setComment(`![x](${url('x.png')})`);
  const host = filesHost({
    ['files.twist.com' + new URL(url('x.png')).pathname]: () => ok(image, 'image/png'),
    ['files.twist.com' + new URL(url('y.png')).pathname]: () => ok(image, 'image/png'),
  });
  const dry = await backfillTwistFiles(s.t.db, s.opts(host, { dryRun: true, cookie: undefined }));
  assert.deepEqual([dry.items, dry.urls, dry.pending, dry.pendingKnownBytes, dry.pendingUnknownSize, dry.stored], [2, 2, 2, 40, 1, 0]);
  assert.equal(host.seen.length, 0);
  assert.equal(s.fileCount(), 0);
  assert.equal(existsSync(backfillLogPath(s.t.config.dataDir, s.ws)), false);

  const first = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([first.stored, first.rewritten], [2, 2]);
  const after = { thread: s.threadRow(), comment: s.commentRow(), refs: all(s.t.db, 'SELECT * FROM file_refs ORDER BY file_id, target_type') };
  host.seen.length = 0;
  const second = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([second.items, second.pending, second.attempted, second.stored, second.rewritten], [0, 0, 0, 0, 0]);
  assert.equal(host.seen.length, 0);
  assert.deepEqual({ thread: s.threadRow(), comment: s.commentRow(), refs: all(s.t.db, 'SELECT * FROM file_refs ORDER BY file_id, target_type') }, after);
  assert.equal(s.fileCount(), 2);
  s.t.cleanup();
});

test('the sync baseline moves with the rewrite, so the sync does not see an edit made here', async () => {
  const s = await setup();
  const image = png(5, 5);
  s.setThread([s.remote('t.png', 40)], `text ![t](${url('t.png')})`);
  s.setComment('pending edit, never sent', [s.remote('c.png', 40)]);
  tx(s.t.db, () => {
    putMap(s.t.db, s.ws, 'thread', 9001, s.thread.id, { local_hash: localHash(s.threadRow()) });
    // The comment's text baseline is older than its text: an edit made here waits to be sent.
    putMap(s.t.db, s.ws, 'comment', 9002, s.comment.id, { local_hash: localHash({ ...s.commentRow(), content: 'older text' }) });
  });
  const commentTextBaseline = one<any>(s.t.db, "SELECT local_hash FROM import_id_map WHERE kind = 'comment' AND source_id = 9002").local_hash.split(':')[0];
  const host = filesHost({
    ['files.twist.com' + new URL(url('t.png')).pathname]: () => ok(image, 'image/png'),
    ['files.twist.com' + new URL(url('c.png')).pathname]: () => ok(image, 'image/png'),
  });
  const r = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.equal(r.rewritten, 2);
  const mapHash = (kind: string, src: number) => one<any>(s.t.db, 'SELECT local_hash FROM import_id_map WHERE kind = ? AND source_id = ?', kind, src).local_hash;
  assert.equal(mapHash('thread', 9001), localHash(s.threadRow()));
  const [text, files] = mapHash('comment', 9002).split(':');
  assert.equal(text, commentTextBaseline, 'the unsent text edit still shows as unsent');
  assert.equal(files, localHash(s.commentRow()).split(':')[1]);
  s.t.cleanup();
});


test('a text link in a post with a poll moves in both places the words are kept', async () => {
  const s = await setup();
  const image = png(10, 10);
  const poll = { question: 'Which day?', options: ['Tuesday', 'Friday'] };
  const c = (await s.admin.post(`/threads/${s.thread.id}/comments`, { content: `Look ![a](${url('polled.png')})`, poll })).json.comment;
  run(s.t.db, 'UPDATE comments SET attachments = ? WHERE id = ?', JSON.stringify([s.remote('polled.png', image.length)]), c.id);
  s.fromTwist('comment', c.id);
  const host = filesHost({ ['files.twist.com' + new URL(url('polled.png')).pathname]: () => ok(image, 'image/png') });
  assert.equal((await backfillTwistFiles(s.t.db, s.opts(host))).rewritten, 1);
  const row = one<any>(s.t.db, 'SELECT content, parts FROM comments WHERE id = ?', c.id);
  const [part] = jsonParse<any[]>(row.parts, []);
  assert.ok(part.text.startsWith('Look ![a](') && !part.text.includes('files.twist.com'), part.text);
  assert.equal(row.content, part.text + '\n\nPoll: Which day?\n- Tuesday\n- Friday');
  s.t.cleanup();
});

test('a pasted image Twist recorded as a link is copied once an admin allows the post, as the image it is', async () => {
  const s = await setup();
  const image = png(320, 200);
  // As the importer stored it: no upload fields, so a link of type text/html and no size.
  const asLink = (name: string) => ({ url: url(name), fileName: url(name), mime: 'text/html', size: 0 });
  s.setThread([asLink('pasted.png'), { url: 'https://example.com/page', fileName: 'A page', mime: 'text/html', size: 0 }]);
  const host = filesHost({ ['files.twist.com' + new URL(url('pasted.png')).pathname]: () => ok(image, 'image/png') });

  // Old enough for the cutoff, which alone doesn't cover it.
  const before = await backfillTwistFiles(s.t.db, s.opts(host));
  assert.deepEqual([before.urls, host.seen.length], [0, 0]);
  assert.deepEqual(listed(before), { links: 1, posts: ['thread:' + s.thread.id] });

  const allowPosts = new Set(before.review.allow);
  // The sync's copier uses allow without anyone having reviewed the post: links stay links there.
  const copy = { id: 'x', file_name: 'pasted.png' } as any;
  assert.equal(rewriteItem(s.t.db, s.ws, 'thread', s.thread.id, new Set([url('pasted.png')]), new Map([['thread:' + s.thread.id + ' ' + url('pasted.png'), copy]]), '', { before: 0, allow: allowPosts }), false);

  const r = await backfillTwistFiles(s.t.db, s.opts(host, { allowPosts }));
  assert.deepEqual([r.urls, r.stored, r.failed, r.rewritten], [1, 1, 0, 1]);
  assert.deepEqual(listed(r), { links: 0, posts: [] });
  const id = s.fid(url('pasted.png'));
  const [a, page] = jsonParse<any[]>(s.threadRow().attachments, []);
  assert.deepEqual(a, { fileId: id, url: '/api/v1/files/' + id + '/pasted.png', fileName: 'pasted.png', mime: 'image/png', size: image.length, width: 320, height: 200 });
  assert.equal(page.url, 'https://example.com/page');
  assert.deepEqual({ ...one<any>(s.t.db, 'SELECT mime, size FROM files WHERE id = ?', id) }, { mime: 'image/png', size: image.length });
  assert.equal((await backfillTwistFiles(s.t.db, s.opts(host))).urls, 0, 'nothing left to do');
  s.t.cleanup();
});

test('a link attachment in an allowed post is copied only as reviewed, with the type it is served as, and never a login page', async () => {
  const s = await setup();
  const doc = Buffer.from('%PDF-1.4 hello');
  const asLink = (name: string) => ({ url: url(name), fileName: name, mime: 'text/html', size: 0 });
  const paths = Object.fromEntries(['a.pdf', 'b.pdf'].map((n) => ['files.twist.com' + new URL(url(n)).pathname, () => ok(doc, 'application/pdf')]));
  const host = filesHost(paths);
  const allowNow = async () => new Set((await backfillTwistFiles(s.t.db, s.opts(host, { dryRun: true }))).review.allow);

  // Changed in Twist after the review, then changed here after it.
  s.setThread([asLink('a.pdf')]);
  const stale = await allowNow();
  s.setThread([asLink('b.pdf')]);
  assert.equal((await backfillTwistFiles(s.t.db, s.opts(host, { allowPosts: stale }))).urls, 0);
  const allowPosts = await allowNow();
  run(s.t.db, 'UPDATE threads SET attachments = ? WHERE id = ?', JSON.stringify([asLink('a.pdf')]), s.thread.id);
  assert.equal((await backfillTwistFiles(s.t.db, s.opts(host, { allowPosts }))).urls, 0);
  assert.equal(host.seen.length, 0);

  s.setThread([asLink('b.pdf')]);
  const login = filesHost({ ['files.twist.com' + new URL(url('b.pdf')).pathname]: () => ok('<html><body>Log in</body></html>', 'text/html') });
  await assert.rejects(backfillTwistFiles(s.t.db, s.opts(login, { allowPosts })), CookieRejectedError);
  assert.equal(s.fileCount(), 0);
  assert.equal((await backfillTwistFiles(s.t.db, s.opts(host, { allowPosts }))).stored, 1);
  assert.equal(jsonParse<any[]>(s.threadRow().attachments, [])[0].mime, 'application/pdf');
  s.t.cleanup();
});
