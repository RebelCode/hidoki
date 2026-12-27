import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dnsPromises from 'node:dns/promises';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { mock, test } from 'node:test';
import sharp from 'sharp';
import type { Config } from '../../config.ts';
import { all, now, one, run, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import type { RawResponse, Transport } from '../../importers/twist/download.ts';
import { loadTwistDump } from '../../importers/twist/load.ts';
import { sampleDump, writeDump, type Dump } from '../../importers/twist/testdump.ts';
import { ERASE_LIMITS } from '../../services/erase-deleted.ts';
import { passDays } from '../../services/erase-deleted.testkit.ts';
import { snapshotWorkspace } from '../../services/export.ts';
import { storeFile } from '../../services/files.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../../testing.ts';
import { MAX_ATTEMPTS, queueTwistFiles, TwistFileCopier } from './files.ts';
import { syncedChat } from './history.testkit.ts';
import { syncPair } from './testkit.ts';

// The picture an integration's post from Twist shows for its poster. Nothing here may reach the
// network: sockets and DNS refuse, and downloads go through the stub files.twist.com below.
mock.method(net.Socket.prototype, 'connect', function () {
  throw new Error('network blocked in tests');
});
mock.method(dnsPromises, 'lookup', async () => {
  throw new Error('network blocked in tests');
});
syncBuiltinESMExports();

const MARK = 'https://files.twist.com/abc/as/217108/Mark%20Zahra%20Profile%20Pic.jpg';
const OTHER = 'https://files.twist.com/def/as/9/other.png';
const ELSEWHERE = 'https://example.com/ci.png';

const PHOTO = await sharp({ create: { width: 600, height: 400, channels: 3, background: '#c63' } })
  .withExif({ IFD0: { Copyright: 'metadata-marker' } }).jpeg().toBuffer();
assert.ok(PHOTO.includes('metadata-marker'), 'control: the photo Twist has carries metadata');

const LOGIN = Buffer.from('<!doctype html><html><body>Log in</body></html>');

// Serves a file to a request with a twist.com Referer and sends anything else to the login page, as Twist does.
function filesHost(serve: (url: string) => { status?: number; data?: Buffer; type?: string } | undefined = () => ({ data: PHOTO, type: 'image/jpeg' })) {
  const seen: string[] = [];
  const cookies: string[] = [];
  const answer = (status: number, data: Buffer, type: string, location?: string): RawResponse => ({
    status, headers: { 'content-type': type, 'content-length': String(data.length), ...(location ? { location } : {}) },
    body: (async function* () { if (data.length) yield data; })(), destroy: () => {},
  });
  const transport: Transport = async ({ url, headers }) => {
    if (url.pathname === '/login') return answer(200, LOGIN, 'text/html');
    seen.push(url.href);
    if (headers.Cookie) cookies.push(headers.Cookie);
    if (!headers.Referer?.startsWith('https://twist.com/')) return answer(302, Buffer.alloc(0), 'text/html', 'https://twist.com/login');
    const r = serve(url.href);
    return answer(r?.status ?? (r?.data ? 200 : 404), r?.data ?? Buffer.alloc(0), r?.type ?? 'text/plain');
  };
  return { seen, cookies, options: { transport, resolve: async () => ['93.184.216.34'] } };
}

const integration = (avatar_url: string) => ({ type: 'USER_MASK', mask_type: 'integration', poster: 'Mark', avatar_url, integration_id: 1, initiator: 501 });

// A public thread with a reply, a thread in a private channel Bob isn't in, and a DM, all by integrations.
function dumpWith(url = MARK, inPrivate = url): Dump {
  const d = sampleDump();
  d.threads[700]!.find((x) => x.id === 1001)!.system_message = integration(url);
  d.comments[1000]!.find((x) => x.id === 2000)!.system_message = integration(url);
  d.threads[701]![0]!.system_message = integration(inPrivate);
  d.messages[3000]![0]!.system_message = integration(url);
  return d;
}

const POSTS = [['threads', 'thread', 1001], ['comments', 'comment', 2000], ['threads', 'thread', 1002], ['conversation_messages', 'message', 4000]] as const;
type Kind = 'thread' | 'comment' | 'message';

async function setup(dump: Dump | null = dumpWith(), config: Partial<Config> = {}) {
  const t = makeTestApp(config);
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const bob = await inviteUser(t, admin, ws, 'bob@example.com');
  const load = (d: Dump) => {
    const dumpDir = mkdtempSync(path.join(t.config.dataDir, 'dump-'));
    writeDump(dumpDir, d);
    return loadTwistDump(t.db, { dumpDir, dataDir: t.config.dataDir, publicUrl: t.config.publicUrl, workspaceId: ws });
  };
  if (dump) await load(dump);
  const copier = new TwistFileCopier(t.deps, { retries: 0, baseDelayMs: 0 });
  const use = (host: ReturnType<typeof filesHost>) => void (copier.options.downloadOptions = host.options);
  const local = (kind: Kind, id: number) => one<{ id: number }>(t.db,
    "SELECT local_id AS id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND source_id = ?", ws, kind, id)!.id;
  const picture = (table: string, id: number) => JSON.parse(one<{ mask: string }>(t.db, `SELECT mask FROM ${table} WHERE id = ?`, id)!.mask).avatarUrl as string;
  const pictures = () => POSTS.map(([table, kind, id]) => picture(table, local(kind, id)));
  return { t, db: t.db, ws, admin, bob: bob.client, load, copier, use, local, picture, pictures };
}

const queue = (db: DB) => all<any>(db, 'SELECT url, attempts, next_at, last_error, gave_up_at FROM twist_mask_pictures ORDER BY url');
const fileOf = (url: string) => /^\/api\/v1\/files\/([^/]+)\//.exec(url)?.[1] ?? '';
const refs = (db: DB, file: string) => all<any>(db, 'SELECT target_type, target_id FROM file_refs WHERE file_id = ?', file).length;

test('posts already here get one stored copy of the picture, fetched once, without its metadata', async () => {
  const s = await setup();
  const host = filesHost();
  s.use(host);
  assert.deepEqual(s.pictures(), [MARK, MARK, MARK, MARK], 'control: the posts point at Twist');
  const baselines = () => all<any>(s.db, 'SELECT kind, source_id, local_hash FROM import_id_map ORDER BY kind, source_id');
  const before = baselines();
  await s.copier.drain();

  const [url, ...rest] = s.pictures();
  assert.match(url!, /^\/api\/v1\/files\/[^/]+\/avatar\?w=192$/, 'the same URL a member photo has, which the apps already load');
  assert.deepEqual(rest, [url, url, url]);
  assert.deepEqual(host.seen, [MARK]);
  assert.deepEqual(host.cookies, []);
  assert.deepEqual(baselines(), before, 'the sync does not see an edit');
  assert.equal(all(s.db, 'SELECT 1 FROM twist_outbox').length, 0);

  const small = await s.bob.get(url!);
  assert.deepEqual([small.status, small.res.headers.get('content-type')], [200, 'image/webp']);
  const full = await s.bob.get(url!.split('?')[0]!);
  const bytes = Buffer.from(await full.res.arrayBuffer());
  assert.equal(full.res.headers.get('content-type'), 'image/jpeg');
  assert.ok(!bytes.includes('metadata-marker'));
  assert.equal((await sharp(bytes).metadata()).exif, undefined);

  const row = one<any>(s.db, 'SELECT * FROM files WHERE id = ?', fileOf(url!));
  assert.deepEqual([row.size, row.sha256, row.workspace_id], [bytes.length, createHash('sha256').update(bytes).digest('hex'), s.ws], 'what a backup checks the file against');

  const shown = (await s.bob.get(`/threads/${s.local('thread', 1001)}`)).json.thread.mask;
  assert.deepEqual(shown, { name: 'Mark', avatarUrl: url });
  await s.copier.drain();
  assert.equal(host.seen.length, 1);
  s.t.cleanup();
});

test('a database from before the upgrade queues each picture on posts from Twist once, and nothing else', async () => {
  const s = await setup(dumpWith(MARK, OTHER));
  const twin = s.local('comment', 2002);
  const say = (table: string, id: number, avatarUrl: string) => run(s.db, `UPDATE ${table} SET mask = ? WHERE id = ?`, JSON.stringify({ name: 'x', avatarUrl }), id);
  // Written here with a webhook, one of them since sent to Twist; and one from Twist with a picture elsewhere.
  const thread = async (title: string) => (await s.admin.post(`/channels/${one<any>(s.db, "SELECT id FROM channels WHERE name = 'General' ORDER BY id DESC").id}/threads`, { title, content: 'x' })).json.thread.id as number;
  const [here, sent] = [await thread('here'), await thread('sent')];
  for (const id of [here, sent]) say('threads', id, 'https://files.twist.com/pasted/as/1/private.png');
  run(s.db, "INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, created, origin) VALUES ('twist', ?, 'thread', 987654, ?, 0, 'hidoki')", s.ws, sent);
  say('comments', twin, ELSEWHERE);
  s.db.exec('DROP TABLE IF EXISTS twist_mask_pictures');
  run(s.db, 'DELETE FROM schema_migrations WHERE version = 115');
  assert.deepEqual(migrate(s.db).applied, [115]);

  const host = filesHost();
  s.use(host);
  await s.copier.drain();
  assert.deepEqual(host.seen.sort(), [MARK, OTHER]);
  assert.equal(s.pictures().filter((u) => fileOf(u)).length, 4);
  for (const id of [here, sent]) assert.equal(s.picture('threads', id), 'https://files.twist.com/pasted/as/1/private.png');
  assert.equal(s.picture('comments', twin), ELSEWHERE);
  assert.deepEqual(queue(s.db), []);
  s.t.cleanup();
});

test('whoever can read a post can load its picture, and nobody else', async () => {
  const s = await setup(dumpWith(MARK, OTHER));
  s.use(filesHost());
  await s.copier.drain();
  const [open, , closed] = s.pictures();
  assert.equal((await s.bob.get(open!)).status, 200);
  assert.equal((await s.admin.get(closed!)).status, 200);
  assert.equal((await s.bob.get(closed!)).status, 404, 'only in a private channel Bob is not in');
  assert.equal((await s.t.client().get(open!)).status, 401);
  const stranger = (await s.admin.post('/workspaces', { name: 'Second' })).json.workspace.id as number;
  const vera = await inviteUser(s.t, s.admin, stranger, 'vera@example.com');
  assert.equal((await vera.client.get(open!)).status, 404);
  s.t.cleanup();
});

test('a mask from Twist cannot open a file here', async () => {
  const s = await setup();
  s.use(filesHost());
  await s.copier.drain();
  const secret = one<{ id: string }>(s.db, "SELECT id FROM files WHERE id NOT LIKE 'tm%' LIMIT 1")!.id;
  const taken = fileOf(s.pictures()[0]!);
  const before = [refs(s.db, secret), refs(s.db, taken)];
  for (const url of [`/api/v1/files/${secret}/avatar?w=192`, `${s.t.config.publicUrl}/api/v1/files/${secret}/avatar?w=192`, `/api/v1/files/${taken}/avatar?w=192`]) {
    const d = dumpWith();
    d.threads[700]!.push({ ...d.threads[700]![1]!, id: 1500, system_message: integration(url) });
    await s.load(d);
    assert.notEqual(s.picture('threads', s.local('thread', 1500)), `/api/v1/files/${secret}/avatar?w=192`);
    assert.deepEqual([refs(s.db, secret), refs(s.db, taken)], before, url);
  }
  s.t.cleanup();
});

test('importing again keeps the copy, and a new post with a known picture has it at once', async () => {
  const s = await setup();
  const host = filesHost();
  s.use(host);
  await s.copier.drain();
  const [url] = s.pictures();
  const d = dumpWith();
  d.threads[700]!.push({ ...d.threads[700]![1]!, id: 1500, title: 'Next day' });
  await s.load(d);
  assert.deepEqual(new Set([...s.pictures(), s.picture('threads', s.local('thread', 1500))]), new Set([url]));
  assert.equal(refs(s.db, fileOf(url!)), 5);
  assert.deepEqual(queue(s.db), []);
  await s.copier.drain();
  assert.equal(host.seen.length, 1);
  s.t.cleanup();
});

test('the login page, a page, a broken image and one over the avatar limit are refused, and tries are limited', async () => {
  const cases: [string, ReturnType<typeof filesHost>, string, boolean][] = [
    ['login', filesHost(() => ({ data: LOGIN, type: 'text/html' })), 'login-page', false],
    ['text', filesHost(() => ({ data: Buffer.from('not an image'), type: 'image/png' })), 'not_an_image', true],
    ['cut short', filesHost(() => ({ data: PHOTO.subarray(0, PHOTO.length / 2), type: 'image/jpeg' })), 'not_an_image', true],
    ['too large', filesHost(() => ({ data: Buffer.concat([PHOTO, Buffer.alloc(5 * 1024 * 1024)]), type: 'image/jpeg' })), 'too-large', true],
    ['gone', filesHost(() => undefined), 'http404', true],
    ['down', filesHost(() => ({ status: 503 })), 'http503', false],
  ];
  for (const [name, host, reason, final] of cases) {
    const s = await setup();
    s.use(host);
    for (let i = 0; i < MAX_ATTEMPTS + 3; i++) {
      await s.copier.drain();
      run(s.db, 'UPDATE twist_mask_pictures SET next_at = 0 WHERE next_at IS NOT NULL');
    }
    assert.equal(host.seen.length, final ? 1 : MAX_ATTEMPTS, name);
    assert.deepEqual(s.pictures(), [MARK, MARK, MARK, MARK], name);
    const [row] = queue(s.db);
    assert.deepEqual([row.last_error, row.next_at], [reason, null], name);
    assert.equal(one<any>(s.db, "SELECT count(*) AS n FROM files WHERE id LIKE 'tm%'").n, 0, name);
    assert.ok(!readdirSync(path.join(s.t.config.dataDir, 'files'), { recursive: true }).some((f) => String(f).endsWith('.part')), name);

    // The next day's post doesn't ask Twist again; one much later does.
    await s.load(dumpWith());
    await s.copier.drain();
    assert.equal(host.seen.length, final ? 1 : MAX_ATTEMPTS, name);
    run(s.db, 'UPDATE twist_mask_pictures SET gave_up_at = gave_up_at - 30 * 86400');
    await s.load(dumpWith());
    s.use(filesHost());
    await s.copier.drain();
    assert.ok(fileOf(s.pictures()[0]!), name);
    s.t.cleanup();
  }
});

test('the daily budget and the workspace quota hold for pictures', async () => {
  const s = await setup(dumpWith(), { twistFileCopyDailyBytes: PHOTO.length - 1 });
  const host = filesHost();
  s.use(host);
  await s.copier.drain();
  const [row] = queue(s.db);
  assert.deepEqual([row.attempts, row.last_error, row.next_at], [0, 'daily-budget', (Math.floor(now() / 86400) + 1) * 86400]);
  assert.equal(s.pictures()[0], MARK);
  s.t.config.twistFileCopyDailyBytes = PHOTO.length;
  run(s.db, 'UPDATE twist_mask_pictures SET next_at = 0');
  await s.copier.drain();
  assert.ok(fileOf(s.pictures()[0]!));
  assert.equal(one<any>(s.db, 'SELECT bytes FROM twist_file_bytes').bytes, PHOTO.length);
  s.t.cleanup();

  const q = await setup(dumpWith(), { workspaceQuotaBytes: 200 });
  q.use(filesHost());
  await q.copier.drain();
  assert.equal(queue(q.db)[0].last_error, 'quota_exceeded');
  assert.equal(q.pictures()[0], MARK);
  q.t.cleanup();
});

test('the copy stays while a post shows it, and goes with the last one or the workspace', async () => {
  const s = await setup();
  s.use(filesHost());
  await s.copier.drain();
  const [url] = s.pictures();
  const file = () => one<{ path: string }>(s.db, 'SELECT path FROM files WHERE id = ?', fileOf(url!));
  const onDisk = path.join(s.t.config.dataDir, file()!.path);
  const variant = path.join(s.t.config.dataDir, 'cache', 'avatars', fileOf(url!) + '-192.webp');
  assert.equal((await s.bob.get(url!)).status, 200);
  assert.ok(existsSync(variant), 'control: a small copy was made');

  const full = snapshotWorkspace(s.db, s.ws, s.t.config.dataDir, { viewerId: one<any>(s.db, "SELECT id FROM users WHERE email = 'bob@example.com'").id });
  assert.ok(full.entries.some((e) => e.name === `files/${fileOf(url!)}/avatar`), "a member's export has it");

  const del = (kind: Kind, table: string, id: number) => run(s.db, `UPDATE ${table} SET deleted = 1 WHERE id = ?`, s.local(kind, id));
  for (const [table, kind, id] of POSTS.slice(1)) del(kind, table, id);
  await passDays(s.t.deps, 70);
  assert.ok(existsSync(onDisk));
  assert.equal((await s.bob.get(url!)).status, 200);

  del('thread', 'threads', 1001);
  await passDays(s.t.deps, 70);
  assert.equal(file(), undefined);
  assert.ok(!existsSync(onDisk) && !existsSync(variant));
  s.t.cleanup();

  const w = await setup();
  w.use(filesHost());
  await w.copier.drain();
  const disk = path.join(w.t.config.dataDir, one<any>(w.db, 'SELECT path FROM files WHERE id = ?', fileOf(w.pictures()[0]!)).path);
  assert.ok(readFileSync(disk).length > 0);
  run(w.db, 'INSERT INTO twist_mask_pictures (workspace_id, url, next_at, created_at) VALUES (?, ?, 0, 0)', w.ws, OTHER);
  assert.equal((await w.admin.post(`/workspaces/${w.ws}/delete`, { password: 'correct horse' })).status, 200);
  assert.ok(!existsSync(disk));
  assert.deepEqual(queue(w.db), []);
  w.t.cleanup();
});

test('a copy stored after every post with the picture was deleted is erased like any other file', async () => {
  const s = await setup();
  s.use(filesHost(() => {
    for (const [table, kind, id] of POSTS) run(s.db, `UPDATE ${table} SET deleted = 1 WHERE id = ?`, s.local(kind, id));
    return { data: PHOTO, type: 'image/jpeg' };
  }));
  await s.copier.drain();
  const files = () => all<any>(s.db, "SELECT id, path FROM files WHERE id LIKE 'tm%'");
  const [file] = files();
  const disk = path.join(s.t.config.dataDir, file.path);
  assert.deepEqual([existsSync(disk), refs(s.db, file.id), queue(s.db)], [true, 0, []], 'control: stored, and no post has it');
  await passDays(s.t.deps, 29);
  assert.equal(files().length, 1);
  await passDays(s.t.deps, 3);
  assert.deepEqual(files(), []);
  assert.ok(!existsSync(disk));
  s.t.cleanup();
});

test('an import after the posts were erased brings back neither the poster nor the picture', async () => {
  for (const copied of [true, false]) {
    const s = await setup();
    const host = filesHost();
    s.use(host);
    if (copied) await s.copier.drain();
    for (const [table, kind, id] of POSTS) run(s.db, `UPDATE ${table} SET deleted = 1 WHERE id = ?`, s.local(kind, id));
    // Erased a day before the file goes, so an import can still find the copy.
    await passDays(s.t.deps, 30, { ...ERASE_LIMITS, files: 0 });
    const state = () => [
      POSTS.map(([table, kind, id]) => one<any>(s.db, `SELECT mask FROM ${table} WHERE id = ?`, s.local(kind, id)).mask), queue(s.db),
      all(s.db, "SELECT 1 FROM file_refs WHERE file_id LIKE 'tm%'").length,
    ];
    assert.deepEqual(state(), [[null, null, null, null], [], 0]);
    assert.equal(all(s.db, "SELECT 1 FROM files WHERE id LIKE 'tm%'").length, copied ? 1 : 0, 'control');
    await s.load(dumpWith());
    await s.copier.drain();
    assert.deepEqual(state(), [[null, null, null, null], [], 0]);
    assert.equal(host.seen.length, copied ? 1 : 0);
    await passDays(s.t.deps, 3);
    assert.equal(all(s.db, "SELECT 1 FROM files WHERE id LIKE 'tm%'").length, 0);
    s.t.cleanup();
  }
});

test('the address of a picture the copier gave up on goes with the last post that shows it', async () => {
  const gaveUp = async () => {
    const s = await setup();
    s.use(filesHost(() => undefined));
    await s.copier.drain();
    assert.ok(queue(s.db)[0].gave_up_at, 'control');
    return s;
  };
  const s = await gaveUp();
  const del = (kind: Kind, table: string, id: number) => run(s.db, `UPDATE ${table} SET deleted = 1 WHERE id = ?`, s.local(kind, id));
  for (const [table, kind, id] of POSTS.slice(1)) del(kind, table, id);
  await passDays(s.t.deps, 31);
  assert.equal(queue(s.db).length, 1, 'a post still shows it');
  del('thread', 'threads', 1001);
  await passDays(s.t.deps, 29);
  assert.equal(queue(s.db).length, 1);
  await passDays(s.t.deps, 3);
  assert.deepEqual(queue(s.db), []);
  s.t.cleanup();

  // Deleting a channel takes its posts at once. One from Twist is linked to it, but its threads can be moved.
  const c = await gaveUp();
  const make = async (name: string) => (await c.admin.post(`/workspaces/${c.ws}/channels`, { name })).json.channel.id as number;
  const [first, last] = [await make('first'), await make('last')];
  const move = (id: number, channel: number) => {
    run(c.db, 'UPDATE threads SET channel_id = ? WHERE id = ?', channel, id);
    run(c.db, 'UPDATE comments SET channel_id = ? WHERE thread_id = ?', channel, id);
  };
  move(c.local('thread', 1001), first);
  move(c.local('thread', 1000), last);
  move(c.local('thread', 1002), last);
  run(c.db, 'UPDATE conversation_messages SET deleted = 1');
  assert.equal((await c.admin.del('/channels/' + first)).status, 200);
  assert.equal(queue(c.db).length, 1);
  assert.equal((await c.admin.del('/channels/' + last)).status, 200);
  assert.deepEqual(queue(c.db), []);
  c.t.cleanup();
});

test('taking the picture out of a post\'s attachments keeps it for the post\'s mask', async () => {
  const s = await setup();
  s.use(filesHost());
  await s.copier.drain();
  const fileId = fileOf(s.pictures()[0]!);
  const me = one<{ id: number }>(s.db, "SELECT id FROM users WHERE email = 'admin@example.com'")!.id;
  const otherId = (await storeFile(s.db, s.t.config, { workspaceId: s.ws, uploader: me, fileName: 'other.jpg', mime: 'image/jpeg', data: PHOTO })).id;
  const linked = (kind: Kind, id: number, file: string) => !!one(s.db, 'SELECT 1 FROM file_refs WHERE file_id = ? AND target_type = ? AND target_id = ?', file, kind, id);
  for (const [table, kind, id, at] of [['threads', 'thread', 1001, 'threads'], ['comments', 'comment', 2000, 'comments'], ['conversation_messages', 'message', 4000, 'messages']] as const) {
    const post = s.local(kind, id);
    run(s.db, `UPDATE ${table} SET creator = ? WHERE id = ?`, me, post);
    const attach = async (ids: string[]) => {
      const res = await s.admin.patch(`/${at}/${post}`, { attachments: ids.map((f) => ({ fileId: f })) });
      assert.equal(res.status, 200, kind + JSON.stringify(res.json));
    };
    await attach([fileId, otherId]);
    assert.ok(linked(kind, post, otherId), kind);
    await attach([]);
    assert.deepEqual([linked(kind, post, fileId), linked(kind, post, otherId)], [true, false], kind);
  }
  s.t.cleanup();
});

test('files on posts are copied while a slow picture downloads', async () => {
  const d = dumpWith();
  const upload = (n: number) => `https://files.twist.com/up/as/1/${n}.png`;
  d.comments[1000]!.find((x) => x.id === 2000)!.content = `![a](${upload(1)})`;
  d.messages[3000]!.find((x) => x.id === 4001)!.content = `![b](${upload(2)})`;
  const s = await setup(d);
  const host = filesHost();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const answer = host.options.transport;
  host.options.transport = async (req) => {
    if (req.url.href === MARK) await held;
    return answer(req);
  };
  s.use(host);
  const content = (table: string, id: number) => one<{ content: string }>(s.db, `SELECT content FROM ${table} WHERE id = ?`, id)!.content;
  const copied = async (table: string, id: number) => {
    for (let i = 0; i < 200 && content(table, id).includes('files.twist.com'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    return content(table, id).includes('/api/v1/files/');
  };
  const [reply, message] = [s.local('comment', 2000), s.local('message', 4001)];
  queueTwistFiles(s.db, s.ws, 'comment', reply, { edited: true });
  const first = s.copier.drain();
  const before = await copied('comments', reply);
  // Queued once the picture is already on its way.
  queueTwistFiles(s.db, s.ws, 'message', message, { edited: true });
  const second = s.copier.drain();
  const during = await copied('conversation_messages', message);
  const waiting = s.pictures()[0];
  release();
  await Promise.all([first, second]);
  assert.deepEqual([before, during, waiting], [true, true, MARK]);
  assert.ok(fileOf(s.pictures()[0]!));
  s.t.cleanup();
});

test('older history the sync fills in gets the picture too', async () => {
  const s = await syncedChat(40);
  const inner = s.p.engine.options.fetch!;
  s.p.engine.options.fetch = (async (input: any, init?: RequestInit) => {
    const res = await inner(input, init) as Response;
    const text = await res.text();
    const body = text.replaceAll('"content":"m10",', `"content":"m10","system_message":${JSON.stringify(integration(MARK))},`).replaceAll(',"system_message":null', '');
    return new Response(body, { status: res.status, headers: res.headers });
  }) as typeof fetch;
  s.lose(5, 15);
  s.due();
  for (let i = 0; i < 10 && !s.contents().includes('m10'); i++) await s.cycle();
  const avatar = () => JSON.parse(one<any>(s.db, "SELECT mask FROM conversation_messages WHERE content = 'm10'").mask).avatarUrl as string;
  assert.equal(avatar(), MARK, 'control');
  await new TwistFileCopier(s.p.a.deps, { retries: 0, baseDelayMs: 0, downloadOptions: filesHost().options }).drain();
  assert.equal((await s.p.benA.client.get(avatar())).status, 200);
  assert.equal(refs(s.db, fileOf(avatar())), 1);
  s.p.cleanup();
});

test('the sync gives new check-ins the copy, does not undo it and sends nothing back', async () => {
  // Twist marks an integration's post in system_message; the fake has no such field, so it's added to the answers.
  const masked = (o: any): any => {
    if (Array.isArray(o)) return o.map(masked);
    if (!o || typeof o !== 'object') return o;
    const out: any = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, masked(v)]));
    return /^Check-in/.test(o.title || o.content || '') ? { ...out, system_message: integration(MARK) } : out;
  };
  const written: string[] = [];
  const p: any = await syncPair({ hook: async (at: string, _init: unknown, send: () => Promise<Response>) => {
    if (/\/(add|update|remove)$/.test(at)) written.push(at);
    const res = await send();
    const text = await res.text();
    return new Response(/^[{[]/.test(text) ? JSON.stringify(masked(JSON.parse(text))) : text, { status: res.status, headers: res.headers });
  } });
  const db = p.a.db as DB;
  const host = filesHost();
  const copier = new TwistFileCopier(p.a.deps, { retries: 0, baseDelayMs: 0, downloadOptions: host.options });
  const cycle = async () => {
    p.engine.options.sweepEvery = 1;
    const r = await p.cycle();
    assert.equal(r.ok, true, r.error);
  };
  const local = (kind: Kind, id: number) => one<any>(db, "SELECT local_id AS id FROM import_id_map WHERE source = 'twist' AND kind = ? AND source_id = ?", kind, id)!.id as number;
  const picture = (table: string, id: number) => JSON.parse(one<any>(db, `SELECT mask FROM ${table} WHERE id = ?`, id).mask).avatarUrl as string;
  const add = async (title: string) => (await p.twist('threads/add', { channel_id: p.chB.id, title, content: 'Today' })).json.id as number;

  const first = await add('Check-in Monday');
  await cycle();
  assert.equal(picture('threads', local('thread', first)), MARK, 'control');
  await copier.drain();
  const url = picture('threads', local('thread', first));
  assert.ok(fileOf(url));

  const sent: any[] = [];
  mock.method(p.a.deps.events, 'toThread', ((original) => function (this: unknown, ...args: any[]) {
    sent.push(args);
    return original.apply(this, args);
  })(p.a.deps.events.toThread));
  const second = await add('Check-in Tuesday');
  const reply = (await p.twist('comments/add', { thread_id: first, content: 'Check-in reply' })).json.id as number;
  assert.equal((await p.twist('threads/update', { id: first, title: 'Check-in Monday', content: 'Today, edited' })).status, 200);
  run(p.b.db, 'UPDATE threads SET last_edited_at = coalesce(last_edited_at, 0) + 5 WHERE id = ?', first);
  await cycle();
  await cycle();
  assert.equal(one<any>(db, 'SELECT content FROM threads WHERE id = ?', local('thread', first)).content, 'Today, edited', 'control: the edit came over');
  assert.deepEqual([picture('threads', local('thread', first)), picture('threads', local('thread', second)), picture('comments', local('comment', reply))], [url, url, url]);
  const created = sent.find(([, type, data]) => type === 'thread.created' && data.id === local('thread', second));
  assert.equal(created?.[2].mask.avatarUrl, url, 'open apps get it with the post');
  assert.equal(refs(db, fileOf(url)), 3);
  await copier.drain();
  assert.deepEqual(host.seen, [MARK]);
  assert.deepEqual(written, []);
  assert.equal(all(db, 'SELECT 1 FROM twist_outbox').length, 0);
  assert.equal((await p.benA.client.get(url)).status, 200);

  // Erased here, the thread and its reply stay without a poster whatever Twist sends, and Twist hears nothing.
  const [thread, comment] = [local('thread', first), local('comment', reply)];
  run(db, 'UPDATE threads SET deleted = 1 WHERE id = ?', thread);
  assert.equal((await passDays(p.a.deps, 31)).threads, 1);
  const masks = () => [one<any>(db, 'SELECT mask FROM threads WHERE id = ?', thread).mask, one<any>(db, 'SELECT mask FROM comments WHERE id = ?', comment).mask];
  assert.deepEqual(masks(), [null, null]);
  await p.twist('threads/update', { id: first, title: 'Check-in Monday', content: 'Today, edited again' });
  await p.twist('comments/update', { id: reply, content: 'Check-in reply edited' });
  await p.twist('comments/add', { thread_id: first, content: 'Check-in reply two' });
  await cycle();
  assert.deepEqual(masks(), [null, null]);
  assert.equal(one<any>(db, 'SELECT count(*) AS n FROM comments WHERE thread_id = ? AND mask IS NOT NULL', thread).n, 0);
  assert.deepEqual([written, all(db, 'SELECT 1 FROM twist_outbox').length, refs(db, fileOf(url))], [[], 0, 1]);
  p.cleanup();
});
