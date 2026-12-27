import assert from 'node:assert/strict';
import dnsPromises from 'node:dns/promises';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { all, jsonParse, now, one, run } from '../../db/db.ts';
import { downloadToFile, type RawResponse, type Transport } from '../../importers/twist/download.ts';
import { twistFileId } from '../../importers/twist/files-backfill.ts';
import { passDays } from '../../services/erase-deleted.testkit.ts';
import { canReadFile, filePath, getFile } from '../../services/files.ts';
import { toTwistContent } from './content.ts';
import { localHash } from './hash.ts';
import { MAX_ATTEMPTS, planTwistFiles, TwistFileCopier } from './files.ts';
import { syncPair } from './testkit.ts';

// Nothing here may reach the network: sockets and DNS refuse, and every download goes through the
// stub files host below. The first test shows the block holds.
mock.method(net.Socket.prototype, 'connect', function () {
  throw new Error('network blocked in tests');
});
mock.method(dnsPromises, 'lookup', async () => {
  throw new Error('network blocked in tests');
});
syncBuiltinESMExports();

const PUBLIC_IP = '93.184.216.34';

function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(40);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

const answer = (status: number, data: Buffer, type = 'image/png'): RawResponse => ({
  status, headers: { 'content-type': type, 'content-length': String(data.length) },
  body: (async function* () { if (data.length) yield data; })(), destroy: () => {},
});

// A stand-in for files.twist.com: path -> bytes. fail(path) can answer a status instead. read lists
// the paths whose body was read, past the headers.
function filesHost(files: Record<string, Buffer>, fail: (p: string) => number | null = () => null) {
  const seen: { path: string; search: string; cookie: string | null; referer: string | null }[] = [];
  const read: string[] = [];
  const transport: Transport = async ({ url, headers }) => {
    if (url.hostname !== 'files.twist.com') throw new Error('unexpected host ' + url.hostname);
    seen.push({ path: url.pathname, search: url.search, cookie: headers.Cookie ?? null, referer: headers.Referer ?? null });
    const status = fail(url.pathname);
    if (status) return answer(status, Buffer.alloc(0), 'text/plain');
    const data = files[url.pathname];
    const res = data && !url.search ? answer(200, data) : answer(404, Buffer.alloc(0), 'text/plain');
    const body = res.body;
    return { ...res, body: (async function* () { read.push(url.pathname); yield* body; })() };
  };
  return { seen, read, transport };
}

const T = 'https://files.twist.com';

async function setup(config: Record<string, unknown> = {}) {
  const p = await syncPair({ config });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Files', content: 'x' })).json.thread;
  assert.equal((await p.cycle()).ok, true);
  const tw = one<{ source_id: number }>(p.a.db, "SELECT source_id FROM import_id_map WHERE source = 'twist' AND kind = 'thread' AND local_id = ?", t.id)!.source_id;
  const copier = new TwistFileCopier(p.a.deps, { retries: 0, baseDelayMs: 0 });
  const use = (host: ReturnType<typeof filesHost>) => {
    copier.options.downloadOptions = { transport: host.transport, resolve: async () => [PUBLIC_IP] };
  };
  // A reply written in Twist, then read by the sync. Each one moves the thread past the last read.
  let bump = 5;
  const reply = async (content: string, attachments: object[] = [], token = p.B.token) => {
    const res = await p.twist('comments/add', { thread_id: tw, content, attachments }, token);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + (bump += 5), tw);
    const cycle = await p.cycle();
    assert.equal(cycle.ok, true, String(cycle.error));
    const local = one<{ local_id: number }>(p.a.db, "SELECT local_id FROM import_id_map WHERE source = 'twist' AND kind = 'comment' AND source_id = ?", res.json.id)!.local_id;
    return { twistId: res.json.id as number, id: local };
  };
  const comment = (id: number) => one<any>(p.a.db, 'SELECT * FROM comments WHERE id = ?', id)!;
  const jobs = () => all<any>(p.a.db, 'SELECT * FROM twist_file_jobs');
  return { p, t, tw, copier, use, reply, comment, jobs };
}

const upload = (url: string, data: Buffer, name: string) => ({ url, file_name: name, file_size: data.length, underlying_type: 'image/png' });

test('the test process cannot reach the network', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hidoki-net-'));
  try {
    await assert.rejects(downloadToFile(T + '/x/as/1/a.png', path.join(dir, 'a'), {}), /network blocked/);
    await assert.rejects(downloadToFile(T + '/x/as/1/a.png', path.join(dir, 'b'), { resolve: async () => [PUBLIC_IP] }), /network blocked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a Twist reply with an upload and a pasted screenshot ends up pointing at copies on this server', async () => {
  const s = await setup();
  const report = png(4, 3);
  const shot = png(800, 600);
  const host = filesHost({ '/ann/as/1/report.png': report, '/bo/as/2/shot.png': shot });
  s.use(host);
  const r = await s.reply(`see ![shot.png](${T}/bo/as/2/shot.png?width=800&height=600) above`, [upload(T + '/ann/as/1/report.png', report, 'report.png')]);
  const before = s.comment(r.id);
  assert.ok(before.content.includes(T), 'the pull stores the Twist link first');
  assert.equal(s.jobs().length, 1, 'the pull queued the reply');
  const map = () => ({ ...one<any>(s.p.a.db, "SELECT remote_hash, local_hash FROM import_id_map WHERE source = 'twist' AND kind = 'comment' AND local_id = ?", r.id) });
  const was = map();
  assert.equal(was.local_hash, localHash(before));

  await s.copier.drain();

  const row = s.comment(r.id);
  const att = jsonParse<any[]>(row.attachments, []);
  const reportId = twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/ann/as/1/report.png');
  const shotId = twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/bo/as/2/shot.png');
  assert.equal(att.length, 1);
  assert.equal(att[0].fileId, reportId);
  assert.equal(att[0].url, '/api/v1/files/' + reportId + '/report.png');
  assert.equal(row.content, `see ![shot.png](/api/v1/files/${shotId}/shot.png) above`);
  assert.ok(!row.content.includes('files.twist.com') && !row.attachments.includes('files.twist.com'));
  assert.deepEqual({ ...one<any>(s.p.a.db, 'SELECT size, width, height, mime FROM files WHERE id = ?', shotId) }, { size: shot.length, width: 800, height: 600, mime: 'image/png' });
  assert.equal(s.jobs().length, 0);
  // Fetched once each, with the Referer files.twist.com asks for and never a cookie, without Twist's size hints.
  assert.deepEqual(host.seen.map((x) => [x.path, x.search, x.cookie, x.referer]).sort(),
    [['/ann/as/1/report.png', '', null, 'https://twist.com/'], ['/bo/as/2/shot.png', '', null, 'https://twist.com/']]);
  // A reader of the thread can open the copy.
  const res = await s.p.A.admin.get(`/files/${shotId}/shot.png`);
  assert.equal(res.status, 200);

  // The rewrite moved the sync baseline with it and left Twist's own hash alone, so the next cycle
  // neither pushes it to Twist nor reads it back as a change.
  assert.deepEqual(map(), { remote_hash: was.remote_hash, local_hash: localHash(row) });
  assert.notEqual(map().local_hash, was.local_hash);
  const next = await s.p.cycle();
  assert.equal(next.ok, true, String(next.error));
  assert.deepEqual([next.stats.updated, next.stats.pushed], [0, 0]);
  assert.equal(one(s.p.a.db, "SELECT 1 FROM twist_outbox WHERE kind = 'comment' AND local_id = ?", r.id), undefined);
  assert.ok(one<any>(s.p.b.db, 'SELECT content FROM comments WHERE id = ?', r.twistId)!.content.includes(T + '/bo/as/2/shot.png'), 'Twist keeps its own link');
  assert.equal(s.comment(r.id).content, row.content);
  s.p.cleanup();
});

test('a Twist DM with an upload is copied too', async () => {
  const s = await setup();
  const data = png(2, 2);
  const host = filesHost({ '/cy/as/7/dm.png': data });
  s.use(host);
  const dm = (await s.p.twist('conversations/get_or_create', { workspace_id: s.p.B.workspace.id, user_ids: [s.p.benB.user.id] })).json.id;
  const sent = await s.p.twist('conversation_messages/add', { conversation_id: dm, content: 'for you', attachments: [upload(T + '/cy/as/7/dm.png', data, 'dm.png')] });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  assert.equal((await s.p.cycle()).ok, true);
  const local = one<{ local_id: number }>(s.p.a.db, "SELECT local_id FROM import_id_map WHERE source = 'twist' AND kind = 'message' AND source_id = ?", sent.json.id)!.local_id;
  await s.copier.drain();
  const msg = one<any>(s.p.a.db, 'SELECT * FROM conversation_messages WHERE id = ?', local)!;
  const att = jsonParse<any[]>(msg.attachments, []);
  assert.match(att[0].url, /^\/api\/v1\/files\/tf[0-9a-f]+\/dm\.png$/);
  assert.equal(att[0].fileId, twistFileId(s.p.ws, 'conversation:' + msg.conversation_id, T + '/cy/as/7/dm.png'));
  assert.equal(host.seen.length, 1);
  const next = await s.p.cycle();
  assert.deepEqual([next.ok, next.stats.updated, next.stats.pushed], [true, 0, 0]);
  s.p.cleanup();
});

test('copies are made once: a second drain, a Twist edit and a restart reuse the stored file', async () => {
  const s = await setup();
  const shot = png(10, 10);
  const host = filesHost({ '/bo/as/2/shot.png': shot });
  s.use(host);
  const r = await s.reply(`![shot](${T}/bo/as/2/shot.png)`);
  await s.copier.drain();
  await s.copier.drain();
  assert.equal(host.seen.length, 1);

  // Edited in Twist: the pull brings Twist's text back, with its link, and queues the reply again.
  assert.equal((await s.p.twist('comments/update', { id: r.twistId, content: `edited ![shot](${T}/bo/as/2/shot.png?width=10&height=10)` })).status, 200);
  run(s.p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 60, s.tw);
  assert.equal((await s.p.cycle()).ok, true);
  assert.ok(s.comment(r.id).content.includes(T), 'the edit came back with the Twist link');
  assert.equal(s.jobs().length, 1);

  // A fresh copier, as after a restart, finds the queued reply and reuses the copy.
  const restarted = new TwistFileCopier(s.p.a.deps, { retries: 0, baseDelayMs: 0, downloadOptions: s.copier.options.downloadOptions });
  await restarted.drain();
  const id = twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/bo/as/2/shot.png');
  assert.equal(s.comment(r.id).content, `edited ![shot](/api/v1/files/${id}/shot.png)`);
  assert.equal(host.seen.length, 1, 'no second download');
  assert.equal(one<{ n: number }>(s.p.a.db, 'SELECT count(*) AS n FROM files WHERE id = ?', id)!.n, 1);
  assert.equal(s.jobs().length, 0);
  s.p.cleanup();
});

test('a file that fails stays queued and is copied on a later try; the others go ahead', async () => {
  const s = await setup();
  const a = png(3, 3);
  const b = png(5, 5);
  let down = true;
  const host = filesHost({ '/x/as/1/a.png': a, '/x/as/2/b.png': b }, (p) => (down && p === '/x/as/2/b.png' ? 503 : null));
  s.use(host);
  const r = await s.reply(`![a](${T}/x/as/1/a.png) and ![b](${T}/x/as/2/b.png)`);
  await s.copier.drain();

  const aId = twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/x/as/1/a.png');
  assert.equal(s.comment(r.id).content, `![a](/api/v1/files/${aId}/a.png) and ![b](${T}/x/as/2/b.png)`);
  const [job] = s.jobs();
  assert.equal(job.attempts, 1);
  assert.equal(job.last_error, 'http503');
  assert.ok(job.next_at > now(), 'tried again later, not straight away');
  assert.ok(one(s.p.a.db, "SELECT 1 FROM twist_sync_log WHERE level = 'error' AND message LIKE 'Could not copy 1 Twist file%' AND local_id = ?", r.id));

  const seen = host.seen.length;
  await s.copier.drain();
  assert.equal(host.seen.length, seen, 'not due yet');

  // The partial rewrite kept the baseline: nothing goes to Twist in between.
  const between = await s.p.cycle();
  assert.deepEqual([between.ok, between.stats.updated, between.stats.pushed], [true, 0, 0]);

  down = false;
  run(s.p.a.db, 'UPDATE twist_file_jobs SET next_at = 0');
  await s.copier.drain();
  const bId = twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/x/as/2/b.png');
  assert.equal(s.comment(r.id).content, `![a](/api/v1/files/${aId}/a.png) and ![b](/api/v1/files/${bId}/b.png)`);
  assert.equal(s.jobs().length, 0);
  assert.equal(host.seen.filter((x) => x.path === '/x/as/1/a.png').length, 1);
  s.p.cleanup();
});

test('a file whose post was deleted while it downloaded is erased 30 days later, and one a post shows stays', async () => {
  const s = await setup();
  const kept = await s.reply(`![kept](${T}/x/as/1/kept.png)`);
  const gone = await s.reply(`![gone](${T}/x/as/1/gone.png)`);
  s.use(filesHost({ '/x/as/1/kept.png': png(5, 5), '/x/as/1/gone.png': png(6, 6) }, (p) => {
    if (p.endsWith('gone.png')) run(s.p.a.db, 'UPDATE comments SET deleted = 1 WHERE id = ?', gone.id);
    return null;
  }));
  await s.copier.drain();
  const file = (name: string) => getFile(s.p.a.db, twistFileId(s.p.ws, 'thread:' + s.t.id, `${T}/x/as/1/${name}.png`));
  const refs = (id: string) => all<any>(s.p.a.db, 'SELECT target_id FROM file_refs WHERE file_id = ?', id).map((r) => r.target_id);
  const [shown, loose] = [file('kept')!, file('gone')!];
  const disk = filePath(s.p.a.config, loose);
  assert.deepEqual([existsSync(disk), refs(loose.id), refs(shown.id)], [true, [], [kept.id]], 'control: both stored, one linked');
  await passDays(s.p.a.deps, 29);
  assert.ok(file('gone'));
  await passDays(s.p.a.deps, 3);
  assert.deepEqual([file('gone'), existsSync(disk)], [undefined, false]);
  await passDays(s.p.a.deps, 40);
  assert.ok(existsSync(filePath(s.p.a.config, file('kept')!)));
  s.p.cleanup();
});

test('the workspace quota holds: an over-quota file is refused at its Content-Length and not tried again', async () => {
  const s = await setup({ workspaceQuotaBytes: 10 });
  const host = filesHost({ '/x/as/1/big.png': png(50, 50) });
  s.use(host);
  const r = await s.reply(`![big](${T}/x/as/1/big.png)`);
  await s.copier.drain();
  assert.equal(one(s.p.a.db, "SELECT 1 FROM files WHERE id LIKE 'tf%'"), undefined);
  assert.ok(s.comment(r.id).content.includes(T + '/x/as/1/big.png'));
  assert.deepEqual([host.seen.length, host.read], [1, []], 'asked once, body never read');
  assert.equal(s.jobs().length, 0, 'dropped, not queued again');
  assert.ok(one(s.p.a.db, "SELECT 1 FROM twist_sync_log WHERE message LIKE 'Left 1 Twist file(s) on Twist (quota_exceeded)%' AND local_id = ?", r.id));
  run(s.p.a.db, 'UPDATE twist_file_jobs SET next_at = 0');
  await s.copier.drain();
  assert.equal(host.seen.length, 1);
  s.p.cleanup();
});

test('only Twist uploads and pasted images are fetched: a foreign files.twist.com link stays a link', async () => {
  const s = await setup();
  const ok = png(6, 6);
  const host = filesHost({ '/ben/as/3/ok.png': ok, '/someone/as/9/payroll.pdf': Buffer.from('%PDF-1.4 SALARIES') });
  s.use(host);
  const payroll = T + '/someone/as/9/payroll.pdf';
  const r = await s.reply(`menu ![ok](${T}/ben/as/3/ok.png), bare ${payroll} and [doc](${payroll})`, [], s.p.benToken);
  await s.copier.drain();
  const okId = twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/ben/as/3/ok.png');
  assert.equal(s.comment(r.id).content, `menu ![ok](/api/v1/files/${okId}/ok.png), bare ${payroll} and [doc](${payroll})`);
  assert.deepEqual(host.seen.map((x) => x.path), ['/ben/as/3/ok.png'], 'the payroll link is never fetched');

  // A post written here is never fetched from, even with a pasted-image link.
  const mine = (await s.p.A.admin.post(`/channels/${s.p.chA.id}/threads`, { title: 'Here', content: `![x](${T}/someone/as/9/x.png)` })).json.thread;
  await s.p.cycle();
  await s.copier.drain();
  assert.ok(one<any>(s.p.a.db, 'SELECT content FROM threads WHERE id = ?', mine.id)!.content.includes(T));

  // A Twist post edited here before the copy ran: its text is no longer what Twist sent.
  const edited = await s.reply(`![e](${T}/ben/as/4/e.png)`);
  assert.equal((await s.p.A.admin.patch(`/comments/${edited.id}`, { content: `changed here ![e](${T}/ben/as/4/e.png)` })).status, 200);
  await s.copier.drain();
  assert.ok(!host.seen.some((x) => x.path === '/ben/as/4/e.png'));
  assert.equal(s.jobs().length, 0, 'nothing left to do for it');

  // A link attachment (no upload fields) is refused too.
  const row = s.comment(r.id);
  const withLink = { ...row, attachments: JSON.stringify([{ url: payroll, fileName: 'payroll.pdf', mime: 'text/html', size: 0 }]) };
  run(s.p.a.db, 'UPDATE comments SET attachments = ? WHERE id = ?', withLink.attachments, row.id);
  run(s.p.a.db, "UPDATE import_id_map SET local_hash = ? WHERE source = 'twist' AND kind = 'comment' AND local_id = ?", localHash(withLink), row.id);
  const plan = planTwistFiles(s.p.a.db, s.p.ws, 'comment', withLink);
  assert.deepEqual(plan.wanted.map((w) => w.url), []);
  assert.equal(plan.refused, 3, 'the link attachment and both text links');
  s.p.cleanup();
});

test('old Twist posts read now (history) are left to the backfill', async () => {
  const s = await setup();
  const res = await s.p.twist('comments/add', { thread_id: s.tw, content: `![old](${T}/x/as/1/old.png)` });
  run(s.p.b.db, 'UPDATE comments SET posted_at = ? WHERE id = ?', now() - 60 * 86400, res.json.id);
  run(s.p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, s.tw);
  assert.equal((await s.p.cycle()).ok, true);
  assert.ok(one(s.p.a.db, "SELECT 1 FROM import_id_map WHERE source = 'twist' AND kind = 'comment' AND source_id = ?", res.json.id));
  assert.equal(s.jobs().length, 0);
  s.p.cleanup();
});

const twistText = (s: Awaited<ReturnType<typeof setup>>, twistId: number) =>
  one<{ content: string }>(s.p.b.db, 'SELECT content FROM comments WHERE id = ?', twistId)!.content;

test('an edit made here to a post with copied files sends Twist the original Twist links', async () => {
  const s = await setup();
  const report = png(4, 3);
  const shot = png(8, 8);
  const host = filesHost({ '/ann/as/1/report.png': report, '/bo/as/2/shot.png': shot });
  s.use(host);
  const r = await s.reply(`look ![shot.png](${T}/bo/as/2/shot.png) and ${T}/ann/as/1/report.png`, [upload(T + '/ann/as/1/report.png', report, 'report.png')]);
  await s.copier.drain();
  const pub = s.p.a.deps.config.publicUrl;
  const shotId = twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/bo/as/2/shot.png');
  const reportId = twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/ann/as/1/report.png');
  const copied = s.comment(r.id).content;
  assert.equal(copied, `look ![shot.png](/api/v1/files/${shotId}/shot.png) and ${pub}/api/v1/files/${reportId}/report.png`);

  const edit = async (content: string) => {
    assert.equal((await s.p.A.admin.patch(`/comments/${r.id}`, { content })).status, 200);
    const c = await s.p.cycle();
    assert.equal(c.ok, true, String(c.error));
    return twistText(s, r.twistId);
  };
  assert.equal(await edit(copied.replace('look', 'Look')), `Look ![shot.png](${T}/bo/as/2/shot.png) and ${T}/ann/as/1/report.png`);
  assert.equal(s.comment(r.id).content, copied.replace('look', 'Look'), 'the post here keeps its copies');

  // A copy made before the copy table existed (the backfill on an older version): its origin is read
  // from the post as Twist has it when the edit goes out.
  run(s.p.a.db, 'DELETE FROM twist_file_copies');
  assert.equal(await edit(copied.replace('look', 'LOOK')), `LOOK ![shot.png](${T}/bo/as/2/shot.png) and ${T}/ann/as/1/report.png`);
  assert.equal(one<{ n: number }>(s.p.a.db, 'SELECT count(*) AS n FROM twist_file_copies')!.n, 2);
  // A link whose path runs on into a second file link is replaced once, as a whole.
  const link = { db: s.p.a.db, workspaceId: s.p.ws, twistWorkspaceId: 0, publicUrl: pub };
  assert.equal(toTwistContent(link, `[x](/api/v1/files/${shotId}/shot.png.zip?v=1) ok`, 'thread:' + s.t.id), `[x](${T}/bo/as/2/shot.png) ok`);
  assert.equal(toTwistContent(link, `[x](/api/v1/files/${shotId}/${pub}/api/v1/files/${reportId})`, 'thread:' + s.t.id), `[x](${T}/bo/as/2/shot.png)`);
  s.p.cleanup();
});

test('an edit never sends Twist the original link of a copy from another audience', async () => {
  const s = await setup();
  const data = png(2, 2);
  const host = filesHost({ '/cy/as/7/dm.png': data, '/bo/as/2/shot.png': png(8, 8) });
  s.use(host);
  const dm = (await s.p.twist('conversations/get_or_create', { workspace_id: s.p.B.workspace.id, user_ids: [s.p.benB.user.id] })).json.id;
  const sent = await s.p.twist('conversation_messages/add', { conversation_id: dm, content: `![dm](${T}/cy/as/7/dm.png)` });
  assert.equal(sent.status, 200);
  assert.equal((await s.p.cycle()).ok, true);
  const r = await s.reply(`![shot.png](${T}/bo/as/2/shot.png)`);
  await s.copier.drain();
  const conv = one<{ conversation_id: number }>(s.p.a.db, "SELECT m.conversation_id FROM conversation_messages m JOIN import_id_map i ON i.local_id = m.id AND i.kind = 'message' AND i.source = 'twist' WHERE i.source_id = ?", sent.json.id)!.conversation_id;
  const dmId = twistFileId(s.p.ws, 'conversation:' + conv, T + '/cy/as/7/dm.png');
  assert.ok(getFile(s.p.a.db, dmId), 'the DM copy exists');
  const pasted = s.comment(r.id).content + ` ![x](/api/v1/files/${dmId}/dm.png)`;
  assert.equal((await s.p.A.admin.patch(`/comments/${r.id}`, { content: pasted })).status, 200);
  assert.equal((await s.p.cycle()).ok, true);
  const there = twistText(s, r.twistId);
  assert.ok(there.startsWith(`![shot.png](${T}/bo/as/2/shot.png)`), there);
  assert.ok(!there.includes('/cy/as/7/dm.png'), 'the DM upload stays out of the thread in Twist');
  assert.ok(there.includes(`/api/v1/files/${dmId}/dm.png`));
  s.p.cleanup();
});

test('a file Twist no longer has is asked for once; other files of the post are still retried', async () => {
  const s = await setup();
  let down = true;
  const host = filesHost({ '/x/as/2/b.png': png(5, 5) }, (p) => (down && p === '/x/as/2/b.png' ? 503 : null));
  s.use(host);
  const r = await s.reply(`![a](${T}/x/as/1/gone.png) ![b](${T}/x/as/2/b.png)`);
  await s.copier.drain();
  const [job] = s.jobs();
  assert.deepEqual([job.attempts, job.last_error, JSON.parse(job.skipped)], [1, 'http503', [T + '/x/as/1/gone.png']]);
  assert.ok(one(s.p.a.db, "SELECT 1 FROM twist_sync_log WHERE message LIKE 'Left 1 Twist file(s) on Twist (http404)%' AND local_id = ?", r.id));
  down = false;
  run(s.p.a.db, 'UPDATE twist_file_jobs SET next_at = 0');
  await s.copier.drain();
  assert.equal(s.jobs().length, 0);
  assert.equal(host.seen.filter((x) => x.path === '/x/as/1/gone.png').length, 1, 'the 404 is not asked for again');
  assert.ok(s.comment(r.id).content.startsWith(`![a](${T}/x/as/1/gone.png) ![b](/api/v1/files/`));
  s.p.cleanup();
});

test('a file that keeps failing is dropped after MAX_ATTEMPTS tries with two log lines', async () => {
  const s = await setup();
  const host = filesHost({}, () => 503);
  s.use(host);
  const r = await s.reply(`![a](${T}/x/as/1/a.png)`);
  for (let i = 0; i < MAX_ATTEMPTS + 3; i++) {
    run(s.p.a.db, 'UPDATE twist_file_jobs SET next_at = 0');
    await s.copier.drain();
  }
  assert.equal(s.jobs().length, 0);
  assert.equal(host.seen.length, MAX_ATTEMPTS);
  const lines = all<{ message: string }>(s.p.a.db, "SELECT message FROM twist_sync_log WHERE level = 'error' AND local_id = ? ORDER BY id", r.id).map((l) => l.message);
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0]!, /^Could not copy 1 Twist file/);
  assert.match(lines[1]!, new RegExp(`^Gave up copying 1 Twist file\\(s\\) into this server after ${MAX_ATTEMPTS} tries \\(http503\\)`));
  s.p.cleanup();
});

test('one file answered with a login page does not stop the posts queued behind it', async () => {
  const s = await setup();
  const ok = png(3, 3);
  const host = filesHost({ '/x/as/2/a.png': ok, '/x/as/3/b.png': ok, '/x/as/4/c.png': ok });
  const page = Buffer.from('<html><body>sign in</body></html>');
  const transport = host.transport;
  s.copier.options.downloadOptions = {
    resolve: async () => [PUBLIC_IP],
    transport: async (req) => (req.url.pathname === '/x/as/1/bad.png' ? answer(200, page, 'text/html') : transport(req)),
  };
  const bad = await s.reply(`![bad](${T}/x/as/1/bad.png)`);
  const good = [];
  for (const n of ['2/a', '3/b', '4/c']) good.push(await s.reply(`![ok](${T}/x/as/${n}.png)`));
  run(s.p.a.db, 'UPDATE twist_file_jobs SET next_at = 0');
  await s.copier.drain();
  for (const g of good) assert.ok(s.comment(g.id).content.startsWith('![ok](/api/v1/files/'), 'copied');
  const left = s.jobs();
  assert.deepEqual(left.map((j) => [j.local_id, j.attempts, j.last_error]), [[bad.id, 1, 'login-page']]);
  s.p.cleanup();
});

test('one upload in a thread and a DM is downloaded once; each audience gets its own file on the same bytes', async () => {
  const s = await setup();
  const data = Buffer.concat([png(9, 9), Buffer.alloc(4096, 1)]);
  const host = filesHost({ '/x/as/1/same.png': data });
  s.use(host);
  await s.reply(`![same](${T}/x/as/1/same.png)`);
  const dm = (await s.p.twist('conversations/get_or_create', { workspace_id: s.p.B.workspace.id, user_ids: [s.p.benB.user.id] })).json.id;
  const sent = await s.p.twist('conversation_messages/add', { conversation_id: dm, content: `![same](${T}/x/as/1/same.png)` });
  assert.equal(sent.status, 200);
  assert.equal((await s.p.cycle()).ok, true);
  assert.equal(s.jobs().length, 2);
  await s.copier.drain();
  assert.deepEqual(host.read, ['/x/as/1/same.png'], 'one download');
  assert.equal(host.seen.length, 2, 'the second post only asked Twist whether it still serves the file');
  const conv = one<{ conversation_id: number }>(s.p.a.db, "SELECT m.conversation_id FROM conversation_messages m JOIN import_id_map i ON i.local_id = m.id AND i.kind = 'message' AND i.source = 'twist' WHERE i.source_id = ?", sent.json.id)!.conversation_id;
  const inThread = getFile(s.p.a.db, twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/x/as/1/same.png'))!;
  const inDm = getFile(s.p.a.db, twistFileId(s.p.ws, 'conversation:' + conv, T + '/x/as/1/same.png'))!;
  assert.ok(inThread && inDm && inThread.id !== inDm.id);
  const config = s.p.a.deps.config;
  assert.equal(statSync(filePath(config, inThread)).ino, statSync(filePath(config, inDm)).ino, 'a hard link, not a second copy');
  assert.equal(inDm.sha256, inThread.sha256);
  // Each copy opens only where its post lives.
  const members = all<{ user_id: number }>(s.p.a.db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', conv).map((u) => u.user_id);
  const outsider = s.p.catA.user.id;
  assert.ok(!members.includes(outsider));
  assert.equal(canReadFile(s.p.a.db, outsider, inDm), false);
  assert.equal(canReadFile(s.p.a.db, members[0]!, inDm), true);
  s.p.cleanup();
});

test('the daily download budget holds a post until the next UTC day without counting a try', async () => {
  const s = await setup({ twistFileCopyDailyBytes: 50 });
  s.copier.options.concurrency = 1;
  const host = filesHost({ '/x/as/1/a.png': png(3, 3), '/x/as/2/b.png': png(4, 4) });
  s.use(host);
  const a = await s.reply(`![a](${T}/x/as/1/a.png)`);
  const b = await s.reply(`![b](${T}/x/as/2/b.png)`);
  run(s.p.a.db, 'UPDATE twist_file_jobs SET next_at = 0');
  await s.copier.drain();
  assert.ok(s.comment(a.id).content.startsWith('![a](/api/v1/files/'));
  assert.ok(s.comment(b.id).content.includes(T + '/x/as/2/b.png'));
  assert.deepEqual(host.read, ['/x/as/1/a.png'], 'the second file is refused at its Content-Length');
  const day = Math.floor(now() / 86400);
  const [job] = s.jobs();
  assert.deepEqual([job.local_id, job.attempts, job.last_error, job.next_at], [b.id, 0, 'daily-budget', (day + 1) * 86400]);
  assert.equal(one<{ bytes: number }>(s.p.a.db, 'SELECT bytes FROM twist_file_bytes WHERE workspace_id = ? AND day = ?', s.p.ws, day)!.bytes, 40);
  assert.equal(one<{ n: number }>(s.p.a.db, "SELECT count(*) AS n FROM twist_sync_log WHERE message LIKE 'Copying Twist files into this server waits until tomorrow%'")!.n, 1);

  // The next day.
  run(s.p.a.db, 'UPDATE twist_file_bytes SET day = day - 1');
  run(s.p.a.db, 'UPDATE twist_file_jobs SET next_at = 0');
  await s.copier.drain();
  assert.ok(s.comment(b.id).content.startsWith('![b](/api/v1/files/'));
  assert.equal(s.jobs().length, 0);
  s.p.cleanup();
});

test('a large file streams to disk: memory stays flat and its head still gives the image size', async () => {
  const s = await setup();
  const mb = 48;
  const first = Buffer.alloc(1 << 20, 7);
  png(4000, 3000).copy(first);
  const rest = Buffer.alloc(1 << 20, 7);
  s.copier.options.downloadOptions = {
    resolve: async () => [PUBLIC_IP],
    transport: async () => ({
      status: 200, headers: { 'content-type': 'image/png', 'content-length': String(mb << 20) },
      body: (async function* () { yield first; for (let i = 1; i < mb; i++) yield rest; })(), destroy: () => {},
    }),
  };
  const r = await s.reply(`![big](${T}/x/as/1/big.png)`);
  (globalThis as any).gc?.();
  const base = process.memoryUsage().arrayBuffers;
  let peak = base;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); }, 1);
  try {
    await s.copier.drain();
  } finally {
    clearInterval(timer);
  }
  peak = Math.max(peak, process.memoryUsage().arrayBuffers);
  const f = getFile(s.p.a.db, twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/x/as/1/big.png'))!;
  assert.deepEqual([f.size, f.width, f.height, f.mime], [mb << 20, 4000, 3000, 'image/png']);
  assert.ok(s.comment(r.id).content.startsWith('![big](/api/v1/files/'));
  assert.ok(peak - base < 16 << 20, `${Math.round((peak - base) / 1048576)} MiB held while copying a ${mb} MiB file`);
  s.p.cleanup();
});

test('a stored copy is not linked for a new post once Twist stops serving the file', async () => {
  const s = await setup();
  const files: Record<string, Buffer> = { '/x/as/1/same.png': png(9, 9) };
  const host = filesHost(files);
  s.use(host);
  await s.reply(`![same](${T}/x/as/1/same.png)`);
  await s.copier.drain();
  assert.ok(getFile(s.p.a.db, twistFileId(s.p.ws, 'thread:' + s.t.id, T + '/x/as/1/same.png')), 'the thread has its copy');

  delete files['/x/as/1/same.png'];
  const dm = (await s.p.twist('conversations/get_or_create', { workspace_id: s.p.B.workspace.id, user_ids: [s.p.benB.user.id] })).json.id;
  const sent = await s.p.twist('conversation_messages/add', { conversation_id: dm, content: `![same](${T}/x/as/1/same.png)` });
  assert.equal(sent.status, 200);
  assert.equal((await s.p.cycle()).ok, true);
  await s.copier.drain();
  const msg = one<any>(s.p.a.db, "SELECT m.* FROM conversation_messages m JOIN import_id_map i ON i.local_id = m.id AND i.kind = 'message' AND i.source = 'twist' WHERE i.source_id = ?", sent.json.id)!;
  assert.equal(getFile(s.p.a.db, twistFileId(s.p.ws, 'conversation:' + msg.conversation_id, T + '/x/as/1/same.png')), undefined, 'no copy for the DM');
  assert.equal(msg.content, `![same](${T}/x/as/1/same.png)`);
  assert.deepEqual(host.seen.map((x) => x.path), ['/x/as/1/same.png', '/x/as/1/same.png']);
  assert.deepEqual(host.read, ['/x/as/1/same.png'], 'the check read no body');
  assert.equal(s.jobs().length, 0);
  assert.ok(one(s.p.a.db, "SELECT 1 FROM twist_sync_log WHERE message LIKE 'Left 1 Twist file(s) on Twist (http404)%' AND local_id = ?", msg.id));
  s.p.cleanup();
});
