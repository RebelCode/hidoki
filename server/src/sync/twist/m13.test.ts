import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { all, now, one, openDb, run, tx } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { codeMigrations } from '../../db/migrations/code.ts';
import { insertUser } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { loadTwistDump } from '../../importers/twist/load.ts';
import { sampleDump, writeDump } from '../../importers/twist/testdump.ts';
import { localHash, remoteHash } from './content.ts';
import { syncPair } from './testkit.ts';

const n = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const mapOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT * FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local);
const isPost = (init?: RequestInit) => (init?.method ?? 'GET') === 'POST';
const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');
const held = async (p: any) => (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/quarantine`)).json.items[0];
const review = (p: any, id: number, body: object) => p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${id}`, body);
const outbox = (p: any, kind: string, local: number, op: string) =>
  one<any>(p.a.db, 'SELECT status, error FROM twist_outbox WHERE kind = ? AND local_id = ? AND op = ? ORDER BY id DESC', kind, local, op);
const fileLogged = (p: any, kind: string, local: number) =>
  n(p.a.db, "SELECT count(*) AS n FROM twist_sync_log WHERE level = 'error' AND kind = ? AND local_id = ? AND message LIKE '%file%'", kind, local);

async function upload(p: any, name: string, body = 'hello ' + name) {
  const form = new FormData();
  form.append('workspaceId', String(p.ws));
  form.append('file', new Blob([body], { type: 'text/plain' }), name);
  return (await p.A.admin.req('POST', '/files', form)).json.fileId as string;
}

async function heldComment(opts: { attachments?: boolean } = {}) {
  let dropped = 0;
  const p: any = await syncPair({
    hook: async (path, _init, send) => {
      const res = await send();
      if (path.endsWith('/comments/add') && dropped === 0 && p.arm) {
        dropped++;
        throw timeout();
      }
      return res;
    },
  });
  p.t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'T', content: 'x' })).json.thread;
  await p.cycle();
  p.tw = remoteOf(p, 'thread', p.t.id);
  p.arm = true;
  const attachments = opts.attachments ? [{ fileId: await upload(p, 'note.txt') }] : undefined;
  p.c = (await p.A.admin.post(`/threads/${p.t.id}/comments`, { content: 'held text', ...(attachments ? { attachments } : {}) })).json.comment;
  await p.cycle();
  p.arm = false;
  p.original = one<any>(p.b.db, "SELECT id FROM comments WHERE content = 'held text'").id;
  p.age = (seconds: number) => {
    run(p.a.db, 'UPDATE twist_sends SET created_at = created_at - ?', seconds);
    run(p.b.db, 'UPDATE comments SET posted_at = posted_at - ?', seconds);
  };
  let bump = 0;
  p.rescan = async () => {
    bump += 5;
    run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + bump, p.tw);
    await p.cycle();
  };
  return p;
}

test('m13-1a. a held reply edited in Twist stays a candidate, shows its current text and a link, and is linked by the admin\'s pick', async () => {
  const p = await heldComment();
  await p.rescan();
  await p.twist('comments/update', { id: p.original, content: 'held text, fixed in Twist' });
  await p.rescan();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM comments WHERE content = 'held text, fixed in Twist'"), 0, 'the edited reply was imported as a second local post');
  p.age(300);
  const item = await held(p);
  const cand = item.candidates.find((c: any) => c.id === p.original);
  assert.ok(cand, JSON.stringify(item.candidates));
  assert.equal(cand.content, 'held text, fixed in Twist');
  assert.equal(cand.exact, false);
  assert.ok(cand.creatorName);
  assert.ok(String(cand.url).endsWith(`/a/${p.B.workspace.id}/ch/${p.chB.id}/t/${p.tw}/c/${p.original}`), cand.url);
  const resend = await review(p, item.id, { action: 'resend', confirmNone: true });
  assert.equal(resend.status, 409, JSON.stringify(resend.json));
  const bound = await review(p, item.id, { action: 'bind', twistId: p.original });
  assert.equal(bound.status, 200, JSON.stringify(bound.json));
  assert.equal(remoteOf(p, 'comment', p.c.id), p.original);
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE thread_id = ? AND deleted = 0", p.tw), 1);
  p.cleanup();
});

test('m13-1b. edited before any read, next to an identical second reply: both are listed and the admin links the one they pick', async () => {
  const p = await heldComment();
  await p.twist('comments/update', { id: p.original, content: 'held text (edited)' });
  const dup = (await p.twist('comments/add', { thread_id: p.tw, content: 'held text' })).json.id;
  await p.rescan();
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM comments WHERE thread_id = ? AND deleted = 0", p.t.id), 1, 'nothing by the sender in the send window is imported while the send is held');
  p.age(300);
  const item = await held(p);
  assert.deepEqual(item.candidates.map((c: any) => c.id).sort(), [p.original, dup].sort());
  assert.deepEqual(item.candidates.find((c: any) => c.id === dup).exact, true);
  const bound = await review(p, item.id, { action: 'bind', twistId: p.original });
  assert.equal(bound.status, 200, JSON.stringify(bound.json));
  assert.equal(remoteOf(p, 'comment', p.c.id), p.original);
  await p.cycle();
  assert.ok(one<any>(p.a.db, "SELECT local_id FROM import_id_map WHERE kind = 'comment' AND source_id = ?", dup), 'the other reply comes in once the send is settled');
  p.cleanup();
});

test('m13-1c. resend needs the admin to confirm no Twist post is this one, and every listed post ruled out', async () => {
  const p = await heldComment();
  await p.twist('comments/update', { id: p.original, content: 'something else' });
  p.age(300);
  const item = await held(p);
  const bare = await review(p, item.id, { action: 'resend' });
  assert.equal(bare.status, 400, JSON.stringify(bare.json));
  assert.equal(bare.json.error.code, 'confirm_none');
  const unreviewed = await review(p, item.id, { action: 'resend', confirmNone: true });
  assert.equal(unreviewed.status, 409, JSON.stringify(unreviewed.json));
  assert.equal(unreviewed.json.error.code, 'unreviewed_candidates');
  const ok = await review(p, item.id, { action: 'resend', confirmNone: true, ruledOut: [p.original] });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'held text' AND deleted = 0"), 1);
  p.cleanup();
});

test('m13-1d. a confirmed send whose post was edited in Twist can still be linked', async () => {
  const p = await heldComment();
  run(p.a.db, 'UPDATE twist_sends SET twist_id = ?, candidates = ?', p.original, JSON.stringify([p.original]));
  await p.twist('comments/update', { id: p.original, content: 'edited after the confirmed send' });
  p.age(300);
  const item = await held(p);
  const bound = await review(p, item.id, { action: 'bind', twistId: p.original });
  assert.equal(bound.status, 200, JSON.stringify(bound.json));
  p.cleanup();
});

test('m13-3a. a file removed while the first send is in flight is logged as unsent, not dropped', async () => {
  let p: any;
  p = await syncPair({
    hook: async (path, init, send) => {
      if (p?.arm && isPost(init) && path.endsWith('/comments/add')) {
        p.arm = false;
        assert.equal((await p.A.admin.patch(`/comments/${p.c.id}`, { content: 'with file', attachments: [] })).status, 200);
      }
      return send();
    },
  });
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Files', content: 'x' })).json.thread;
  await p.cycle();
  const fileId = await upload(p, 'note.txt');
  p.c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'with file', attachments: [{ fileId }] })).json.comment;
  p.arm = true;
  await p.cycle();
  await p.cycle();
  assert.equal(p.arm, false, 'the edit raced the send');
  const tw = remoteOf(p, 'comment', p.c.id);
  assert.equal(JSON.parse(one<any>(p.b.db, 'SELECT attachments FROM comments WHERE id = ?', tw).attachments).length, 1);
  assert.equal(outbox(p, 'comment', p.c.id, 'update').status, 'failed');
  assert.ok(fileLogged(p, 'comment', p.c.id) >= 1);
  p.cleanup();
});

test('m13-3b. linking a held send keeps the baseline of what was sent and records the files Twist holds', async () => {
  const p = await heldComment({ attachments: true });
  assert.equal((await p.A.admin.patch(`/comments/${p.c.id}`, { content: 'held text', attachments: [] })).status, 200);
  p.age(300);
  const item = await held(p);
  assert.equal((await review(p, item.id, { action: 'bind', twistId: p.original })).status, 200);
  const remote = (await p.b.app.request('/api/v3/comments/getone?id=' + p.original, { headers: { authorization: 'Bearer ' + p.B.token } }).then((r: Response) => r.json()) as any).comment;
  assert.equal(remote.attachments.length, 1);
  assert.equal(mapOf(p, 'comment', p.c.id).remote_hash, remoteHash(remote));
  await p.cycle();
  assert.equal(outbox(p, 'comment', p.c.id, 'update').status, 'failed');
  assert.ok(fileLogged(p, 'comment', p.c.id) >= 1);
  p.cleanup();
});

async function importedReply() {
  const p: any = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Imported', content: 'x' })).json.thread;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  const res = await p.b.app.request('/api/v3/attachments/upload', {
    method: 'POST', headers: { authorization: 'Bearer ' + p.B.token },
    body: (() => { const f = new FormData(); f.append('file_name', 'report.pdf'); f.append('file', new Blob(['v1'], { type: 'application/pdf' }), 'report.pdf'); return f; })(),
  });
  const att = await res.json();
  await p.twist('comments/add', { thread_id: tw, content: 'see report', attachments: [att] });
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
  await p.cycle();
  p.c = one<any>(p.a.db, "SELECT * FROM comments WHERE content = 'see report'");
  assert.ok(p.c, 'the Twist reply came in');
  return p;
}

test('m13-4a. a same-named replacement file on a reply with no baseline is logged as unsent', async () => {
  const p = await importedReply();
  run(p.a.db, "UPDATE import_id_map SET local_hash = NULL WHERE kind = 'comment' AND local_id = ?", p.c.id);
  const fileId = await upload(p, 'report.pdf', 'v2');
  assert.equal((await p.A.admin.patch(`/comments/${p.c.id}`, { content: 'see report, updated', attachments: [{ fileId }] })).status, 200);
  await p.cycle();
  assert.equal(outbox(p, 'comment', p.c.id, 'update').status, 'failed');
  assert.ok(fileLogged(p, 'comment', p.c.id) >= 1);
  p.cleanup();
});

test('m13-4b. control: a text edit on a reply with no baseline whose files are the same Twist links goes out cleanly', async () => {
  const p = await importedReply();
  run(p.a.db, "UPDATE import_id_map SET local_hash = NULL WHERE kind = 'comment' AND local_id = ?", p.c.id);
  assert.equal((await p.A.admin.patch(`/comments/${p.c.id}`, { content: 'see report, reworded', attachments: JSON.parse(p.c.attachments) })).status, 200);
  await p.cycle();
  assert.equal(outbox(p, 'comment', p.c.id, 'update').status, 'done');
  assert.equal(fileLogged(p, 'comment', p.c.id), 0);
  p.cleanup();
});

function loadedDb() {
  const db = openDb(':memory:');
  migrate(db);
  const root = mkdtempSync(path.join(tmpdir(), 'twist-baseline-'));
  writeDump(path.join(root, 'dump'), sampleDump());
  const owner = tx(db, () => insertUser(db, { email: 'owner@example.com', name: 'Owner', passwordHash: null }));
  const wsId = createWorkspace(db, 'Acme', owner);
  return { db, root, wsId, load: () => loadTwistDump(db, { dumpDir: path.join(root, 'dump'), dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com', workspaceId: wsId }) };
}

const TABLES: Record<string, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };
const baselines = (db: any) => all<any>(db, "SELECT kind, local_id, local_hash FROM import_id_map WHERE kind IN ('thread', 'comment', 'message')")
  .map((m) => ({ ...m, want: localHash(one<any>(db, `SELECT * FROM ${TABLES[m.kind]} WHERE id = ?`, m.local_id)) }));

test('m13-4c. the importer records a baseline for every imported post', async () => {
  const x = loadedDb();
  await x.load();
  const rows = baselines(x.db);
  assert.ok(rows.length >= 5, 'posts imported: ' + rows.length);
  for (const r of rows) assert.equal(r.local_hash, r.want, r.kind + ' ' + r.local_id);
  x.db.close();
  rmSync(x.root, { recursive: true, force: true });
});

test('m13-4d. the backfill gives earlier imports a baseline, except posts with an edit still waiting to go out', async () => {
  const x = loadedDb();
  await x.load();
  run(x.db, "UPDATE import_id_map SET local_hash = NULL WHERE kind IN ('thread', 'comment', 'message')");
  const pending = one<any>(x.db, "SELECT local_id FROM import_id_map WHERE kind = 'comment' LIMIT 1").local_id;
  run(x.db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, payload, status, next_at, created_at) VALUES (?, 'comment', ?, 'update', '{}', 'pending', 0, 0)", x.wsId, pending);
  const m = codeMigrations.find((c) => c.name === 'twist_import_baselines');
  assert.ok(m, 'backfill migration exists');
  m.up(x.db, {});
  const rows = baselines(x.db);
  assert.ok(rows.length >= 5);
  for (const r of rows) assert.equal(r.local_hash, r.kind === 'comment' && r.local_id === pending ? null : r.want, r.kind + ' ' + r.local_id);
  x.db.close();
  rmSync(x.root, { recursive: true, force: true });
});

test('m13-5a. a read through a reply deleted before it reached Twist marks the thread read at its root', async () => {
  const bodies: any[] = [];
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (isPost(init) && path.endsWith('/threads/mark_read')) bodies.push(JSON.parse(String(init!.body)));
      return send();
    },
  });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'R', content: 'x' })).json.thread;
  await p.cycle();
  const c = (await p.benA.client.post(`/threads/${t.id}/comments`, { content: 'short lived' })).json.comment;
  await p.benA.client.post('/threads/' + t.id + '/read');
  assert.equal((await p.benA.client.del(`/comments/${c.id}`)).status, 200);
  await p.cycle();
  assert.deepEqual(bodies.map((b) => b.obj_index), [0]);
  assert.equal(outbox(p, 'thread_state', t.id, 'set').status, 'done');
  p.cleanup();
});

test('m13-5b. a read whose Twist position is unknown waits instead of completing without a write', async () => {
  const bodies: any[] = [];
  const p: any = await syncPair({
    hook: async (path, init, send) => {
      if (isPost(init) && path.endsWith('/threads/mark_read')) bodies.push(JSON.parse(String(init!.body)));
      return send();
    },
  });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'R', content: 'x' })).json.thread;
  const c1 = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'synced' })).json.comment;
  await p.cycle();
  run(p.a.db, "UPDATE import_id_map SET remote_index = NULL WHERE kind = 'comment' AND local_id = ?", c1.id);
  const c2 = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'stays here' })).json.comment;
  run(p.a.db, "UPDATE twist_outbox SET status = 'skipped' WHERE kind = 'comment' AND local_id = ?", c2.id);
  await p.benA.client.post('/threads/' + t.id + '/read');
  await p.cycle();
  assert.equal(bodies.length, 0);
  assert.notEqual(outbox(p, 'thread_state', t.id, 'set').status, 'done');
  p.cleanup();
});
