import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { parseEraseDeletedAfter } from '../config.ts';
import { all, now, one, openDb, run, tx, type DB } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { comment, newThread, world } from '../routes/threads.testkit.ts';
import { makeTestApp, testConfig, type Client } from '../testing.ts';
import { PNG } from '../importers/twist/testdump.ts';
import { deletedContentReport, eraseDeleted, ERASE_LIMITS } from './erase-deleted.ts';
import { passDays } from './erase-deleted.testkit.ts';
import { linkFiles, storeFile } from './files.ts';
import { snapshotWorkspace } from './export.ts';
import { runSweeps } from './scheduler.ts';

const DAY = 86400;
type App = ReturnType<typeof makeTestApp>;
let t: App;
let w: Awaited<ReturnType<typeof world>>;
let day: number;
beforeEach(async () => {
  day = 0;
  t = makeTestApp();
  w = await world(t);
});
afterEach(() => t.cleanup());

const row = (table: string, id: number) => one<any>(t.db, `SELECT * FROM ${table} WHERE id = ?`, id);
// A run on this day since the test began, with the days before it passing one by one.
const sweep = (days: number, limits = ERASE_LIMITS) => {
  const wait = days - day;
  day = days;
  return passDays(t.deps, wait, limits);
};
const ok = (res: { status: number; json: any }) => {
  assert.ok(res.status < 300, JSON.stringify(res.json));
  return res.json;
};
const store = (name: string, uploader = w.ids.admin) =>
  storeFile(t.db, t.config, { workspaceId: w.ws, uploader, fileName: name, mime: 'image/png', data: Buffer.concat([PNG, Buffer.from(name)]) });
const attachment = (f: { id: string; file_name: string }) => ({ fileId: f.id, title: f.file_name });
const onDisk = (f: { path: string }) => existsSync(path.join(t.config.dataDir, f.path));
const dm = async (client: Client, to: number, body: Record<string, unknown>) => {
  const conv = ok(await client.post(`/workspaces/${w.ws}/conversations`, { userIds: [to] })).conversation;
  return ok(await client.post(`/conversations/${conv.id}/messages`, body)).message;
};

// Every text column of every table, so a copy kept somewhere nobody thought of shows up.
function tablesHolding(db: DB, needle: string): string[] {
  const out: string[] = [];
  const tables = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name);
  assert.ok(tables.length > 50, 'control: the whole schema is searched');
  for (const name of tables) {
    for (const r of db.prepare(`SELECT * FROM "${name}"`).iterate() as Iterable<Record<string, unknown>>) {
      if (Object.values(r).some((v) => (typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : '').toLowerCase().includes(needle))) {
        out.push(name);
        break;
      }
    }
  }
  return out;
}

test('a deleted thread, its comments, a comment and a message are erased after 30 days and not before', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'Zebrafinch plan', content: 'zebrafinch body' });
  const reply = await comment(w.bob, thread.id, { content: 'zebrafinch reply' });
  await w.admin.patch(`/threads/${thread.id}`, { title: 'Zebrafinch renamed' });
  const kept = await newThread(w.admin, w.pub, { title: 'Kept', content: 'kept body' });
  const single = await comment(w.bob, kept.id, { content: 'zebrafinch alone' });
  const last = await comment(w.bob, kept.id, { content: 'kept reply' });
  const message = await dm(w.admin, w.ids.bob, { content: 'zebrafinch message' });
  assert.ok(tablesHolding(t.db, 'zebrafinch').includes('threads'), 'control: the text is stored');
  ok(await w.admin.del(`/threads/${thread.id}`));
  ok(await w.bob.del(`/comments/${single.id}`));
  ok(await w.admin.del(`/messages/${message.id}`));

  assert.deepEqual(await sweep(29), { threads: 0, comments: 0, messages: 0, files: 0, filesKept: 0, filesFailed: 0 });
  assert.equal(row('threads', thread.id).content, 'zebrafinch body');
  assert.equal(row('comments', reply.id).content, 'zebrafinch reply');

  const done = await sweep(31);
  const system = all<any>(t.db, 'SELECT * FROM comments WHERE thread_id = ? AND system_message IS NOT NULL', thread.id);
  assert.equal(system.length, 1, 'control: the rename left a system comment');
  assert.deepEqual([done.threads, done.comments, done.messages], [1, 3, 1]);
  assert.deepEqual(JSON.parse(system[0].system_message).type, 'THREAD_TITLE_UPDATED');
  assert.deepEqual(tablesHolding(t.db, 'zebrafinch'), []);

  const gone = row('threads', thread.id);
  assert.deepEqual([gone.title, gone.content, gone.attachments, gone.deleted, gone.creator], ['', '', '[]', 1, w.ids.admin]);
  const tomb = row('comments', single.id);
  assert.deepEqual([tomb.content, tomb.obj_index, tomb.creator, tomb.deleted_by], ['', single.objIndex, w.ids.bob, w.ids.bob]);
  assert.equal(row('comments', last.id).content, 'kept reply');
  assert.equal(row('threads', kept.id).content, 'kept body');
  const listed = ok(await w.admin.get(`/threads/${kept.id}/comments?includeDeleted=1`)).comments;
  assert.deepEqual(listed.map((c: any) => c.objIndex), [single.objIndex, last.objIndex], 'numbering is unchanged');
  assert.deepEqual(await sweep(32), { threads: 0, comments: 0, messages: 0, files: 0, filesKept: 0, filesFailed: 0 });
});

test('the server runs it on its own schedule, with the configured period, logging counts only', async (ctx) => {
  t.config.eraseDeletedAfter = 2 * DAY;
  const thread = await newThread(w.admin, w.pub, { title: 'Okapi', content: 'okapi body' });
  ok(await w.admin.del(`/threads/${thread.id}`));
  const lines: string[] = [];
  ctx.mock.method(console, 'log', (line: string) => void lines.push(line));
  const at = now();
  let up = 1000;
  ctx.mock.method(os, 'uptime', () => up);
  await runSweeps(t.deps, at);
  up += DAY;
  await runSweeps(t.deps, at + DAY);
  assert.equal(row('threads', thread.id).title, 'Okapi');
  up += DAY;
  await runSweeps(t.deps, at + 2 * DAY);
  assert.equal(row('threads', thread.id).title, '');
  assert.deepEqual(lines, ['Erased deleted content: 1 threads, 0 comments, 0 messages, 0 files']);
});

test('polls, quotes in agent citations, previews, reactions, follow-ups and Twist send copies go too', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'Narwhal', content: 'narwhal body' });
  ok(await w.admin.post(`/threads/${thread.id}/comments`, { content: 'narwhal vote', poll: { question: 'narwhal?', options: ['narwhal yes', 'no'] } }));
  const c = await comment(w.bob, thread.id, { content: 'narwhal reply' });
  const citing = await newThread(w.admin, w.pub, { title: 'Digest', content: '' , parts: [
    { type: 'text', markdown: 'What happened' },
    { type: 'citation', id: '1', title: 'Narwhal', ref: { type: 'thread', id: thread.id }, quote: 'narwhal body' },
    { type: 'citation', id: '2', title: 'Kept source', ref: { type: 'thread', id: 999999 }, quote: 'kept quote' },
  ] });
  tx(t.db, () => {
    const at = now();
    run(t.db, 'UPDATE comments SET link_preview = ? WHERE id = ?', JSON.stringify({ url: 'https://example.com', title: 'narwhal page' }), c.id);
    run(t.db, "INSERT INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES ('comment', ?, ?, '👍', ?)", c.id, w.ids.admin, at);
    run(t.db, "INSERT INTO notification_digest (user_id, workspace_id, thread_id, title, body, url, created_at, target_type, target_id) VALUES (?, ?, ?, 'narwhal', 'narwhal', '/', ?, 'comment', ?)", w.ids.admin, w.ws, thread.id, at, c.id);
    run(t.db, "INSERT INTO inbox_triage (user_id, thread_id, version, bucket, reason, created_at) VALUES (?, ?, 1, 'x', 'narwhal reason', ?)", w.ids.admin, thread.id, at - 5);
    run(t.db, `INSERT INTO twist_sends (workspace_id, outbox_id, correlation, kind, local_id, endpoint, container_id, title, content, status, remote, candidate_info, created_at)
      VALUES (?, 1, 'x', 'comment', ?, 'comments/add', 1, NULL, 'narwhal reply', 'sent', '{"content":"narwhal"}', '{"5":{"content":"narwhal"}}', ?)`, w.ws, c.id, at);
    run(t.db, "INSERT INTO follow_ups (workspace_id, target_type, target_id, thread_id, assignee_id, creator_id, note, created_at) VALUES (?, 'comment', ?, ?, ?, ?, 'narwhal note', ?)", w.ws, c.id, thread.id, w.ids.admin, w.ids.admin, at);
  });
  // As Twist sync deletes: the flag only.
  run(t.db, 'UPDATE threads SET deleted = 1 WHERE id = ?', thread.id);
  assert.ok(tablesHolding(t.db, 'narwhal').length >= 9, 'control: many copies');
  await sweep(31);
  assert.deepEqual(tablesHolding(t.db, 'narwhal'), []);
  const after = row('threads', citing.id);
  assert.deepEqual(JSON.parse(after.parts)[1], { type: 'citation', id: '1', title: '', ref: { type: 'thread', id: thread.id } });
  assert.equal(JSON.parse(after.parts)[2].quote, 'kept quote');
  assert.match(after.content, /What happened/);
  assert.match(after.content, /Kept source/);
});

test('files of an erased post leave the disk; a file anything else shows stays', async () => {
  const names = ['only', 'shared', 'avatar', 'logo', 'channel', 'scheduled', 'template', 'inline', 'card'] as const;
  const f = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await store(n + '.png')]))) as Record<(typeof names)[number], Awaited<ReturnType<typeof store>>>;
  const draft = await store('draft.png');
  const thread = await newThread(w.admin, w.pub, { title: 'Files', content: '', attachments: names.map((n) => attachment(f[n])) });
  await newThread(w.admin, w.pub, { title: 'Other', content: 'x', attachments: [attachment(f.shared)] });
  const at = now();
  tx(t.db, () => {
    run(t.db, 'UPDATE users SET avatar_file_id = ? WHERE id = ?', f.avatar.id, w.ids.bob);
    run(t.db, 'UPDATE workspaces SET avatar_file_id = ? WHERE id = ?', f.logo.id, w.ws);
    run(t.db, 'UPDATE channels SET logo_file_id = ? WHERE id = ?', f.channel.id, w.pub);
    run(t.db, "INSERT INTO scheduled_posts (workspace_id, user_id, kind, channel_id, attachments, send_at, created_at, updated_at) VALUES (?, ?, 'thread', ?, ?, ?, ?, ?)",
      w.ws, w.ids.admin, w.pub, JSON.stringify([attachment(f.scheduled)]), at + 900 * DAY, at, at);
    run(t.db, "INSERT INTO thread_templates (workspace_id, channel_id, name, content, created_at, updated_at) VALUES (?, ?, 'T', ?, ?, ?)", w.ws, w.pub, `![](/api/v1/files/${f.template.id})`, at, at);
  });
  await newThread(w.admin, w.pub, { title: 'Inline', content: `See ![](/api/v1/files/${f.inline.id})` });
  const card = await newThread(w.admin, w.pub, { title: 'Card', content: 'c' });
  run(t.db, 'UPDATE threads SET parts = ? WHERE id = ?', JSON.stringify([{ type: 'card', title: 'c', imageFileId: f.card.id }]), card.id);
  ok(await w.admin.del(`/threads/${thread.id}`));
  const cached = path.join(t.config.dataDir, 'cache/avatars', `${f.only.id}-192.webp`);
  mkdirSync(path.dirname(cached), { recursive: true });
  writeFileSync(cached, 'x');

  assert.equal((await sweep(29)).files, 0);
  assert.ok(onDisk(f.only));
  const done = await sweep(31);
  assert.deepEqual([done.files, done.filesKept, done.filesFailed], [1, 7, 0]);
  assert.equal(onDisk(f.only), false);
  assert.equal(existsSync(cached), false);
  assert.equal(row('files', f.only.id as never), undefined);
  for (const n of names.slice(1)) assert.ok(onDisk(f[n]) && row('files', f[n].id as never), `${n} is still used`);
  assert.ok(onDisk(draft), 'an upload that was never posted may be in a draft');

  // Checked again a period later: the scheduled post is gone by then, the others are still used.
  run(t.db, 'DELETE FROM scheduled_posts');
  assert.deepEqual([(await sweep(45)).files, onDisk(f.scheduled)], [0, true]);
  const later = await sweep(62);
  assert.deepEqual([later.files, onDisk(f.scheduled), onDisk(f.avatar)], [1, false, true]);
});

test('a file shared by two deleted posts goes with the last of them, and a message\'s files count from its deletion', async () => {
  const both = await store('both.png');
  const own = await store('own.png');
  const first = await newThread(w.admin, w.pub, { title: 'A', content: 'a', attachments: [attachment(both)] });
  const second = await newThread(w.admin, w.pub, { title: 'B', content: 'b', attachments: [attachment(both)] });
  const message = await dm(w.admin, w.ids.bob, { content: 'm', attachments: [attachment(own)] });
  ok(await w.admin.del(`/threads/${first.id}`));
  ok(await w.admin.del(`/messages/${message.id}`));
  await sweep(10);
  ok(await w.admin.del(`/threads/${second.id}`));
  assert.deepEqual([(await sweep(31)).files, onDisk(own), onDisk(both)], [1, false, true]);
  assert.deepEqual([(await sweep(41)).files, onDisk(both)], [1, false]);
});

test('a restart halfway carries on: small batches, a missing file, and one that cannot be removed', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'Big', content: 'big' });
  for (let i = 0; i < 7; i++) await comment(w.admin, thread.id, { content: `walrus ${i}` });
  const [lost, stuck, fine] = [await store('lost.png'), await store('stuck.png'), await store('fine.png')];
  await comment(w.admin, thread.id, { content: 'files', attachments: [lost, stuck, fine].map(attachment) });
  ok(await w.admin.del(`/threads/${thread.id}`));
  const small = { posts: 5, chunk: 2, files: 20, rows: 10 };
  const left = () => one<{ n: number }>(t.db, "SELECT count(*) AS n FROM comments WHERE content != ''")!.n;
  assert.equal((await sweep(31, small)).comments, 5);
  assert.equal(left(), 3);
  assert.equal(row('threads', thread.id).erased_at, null, 'the thread goes last');
  // The process died after unlinking a file and before its row went.
  rmSync(path.join(t.config.dataDir, lost.path));
  // A directory where the file was: rm refuses it.
  rmSync(path.join(t.config.dataDir, stuck.path));
  mkdirSync(path.join(t.config.dataDir, stuck.path));
  const second = await sweep(31, small);
  assert.deepEqual([second.comments, second.threads, left()], [3, 1, 0]);
  assert.deepEqual([second.files, second.filesFailed, onDisk(fine)], [2, 1, false]);
  assert.equal((await sweep(31, small)).filesFailed, 0, 'a stuck file waits a day');
  rmSync(path.join(t.config.dataDir, stuck.path), { recursive: true });
  assert.equal((await sweep(33, small)).files, 1);
});

test('no file goes while an import or export is running', async () => {
  const f = await store('busy.png');
  const thread = await newThread(w.admin, w.pub, { title: 'A', content: 'a', attachments: [attachment(f)] });
  ok(await w.admin.del(`/threads/${thread.id}`));
  run(t.db, "INSERT INTO jobs (kind, status, created_at) VALUES ('export', 'running', 0)");
  assert.deepEqual([(await sweep(31)).files, onDisk(f)], [0, true]);
  run(t.db, "UPDATE jobs SET status = 'done'");
  assert.equal((await sweep(31)).files, 1);
});

test('nothing written to an erased post brings text or files back', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'Gone', content: 'gone' });
  const c = await comment(w.bob, thread.id, { content: 'gone reply' });
  const m = await dm(w.admin, w.ids.bob, { content: 'gone message' });
  ok(await w.admin.del(`/threads/${thread.id}`));
  ok(await w.admin.del(`/messages/${m.id}`));
  await sweep(31);
  const f = await store('back.png');
  tx(t.db, () => {
    run(t.db, "UPDATE threads SET title = 'ibex', content = 'ibex', deleted = 0, channel_id = ? WHERE id = ?", w.priv, thread.id);
    run(t.db, "UPDATE comments SET channel_id = ?, content = 'ibex', system_message = '{\"type\":\"X\",\"title\":\"ibex\"}' WHERE id = ?", w.priv, c.id);
    run(t.db, "UPDATE conversation_messages SET content = 'ibex', attachments = '[{\"title\":\"ibex\"}]', deleted = 0 WHERE id = ?", m.id);
    run(t.db, 'INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (77777, ?, ?, ?, ?, ?, 1, 50)', thread.id, w.priv, w.ws, w.ids.bob, 'ibex new');
    linkFiles(t.db, 'message', m.id, [f.id], null);
  });
  assert.deepEqual(tablesHolding(t.db, 'ibex'), []);
  assert.deepEqual([row('threads', thread.id).deleted, row('threads', thread.id).channel_id, row('comments', 77777).deleted], [1, w.priv, 1]);
  assert.equal(one(t.db, 'SELECT 1 FROM file_refs WHERE file_id = ?', f.id), undefined);
  assert.equal((await sweep(31)).files, 0, 'an import that stored it may still link it to a live post');
  assert.equal((await sweep(32)).files, 1, 'its file waits a day');
  assert.equal(onDisk(f), false);
});

const maskOf = (table: string, id: number) => row(table, id).mask;

test('the name and picture an integration posted under go with the post, and nothing written later brings them back', async () => {
  const mask = JSON.stringify({ name: 'Quokka CI', avatarUrl: 'https://example.com/quokka.png' });
  const thread = await newThread(w.admin, w.pub, { title: 'Build', content: 'x' });
  const live = await newThread(w.admin, w.pub, { title: 'Live', content: 'x' });
  const c = await comment(w.bob, live.id, { content: 'one' });
  const last = await comment(w.bob, live.id, { content: 'two' });
  const m = await dm(w.admin, w.ids.bob, { content: 'x' });
  const posts = [['threads', thread.id], ['comments', c.id], ['conversation_messages', m.id]] as const;
  for (const [table, id] of [...posts, ['comments', last.id] as const]) run(t.db, `UPDATE ${table} SET mask = ? WHERE id = ?`, mask, id);
  for (const [table, id] of posts) run(t.db, `UPDATE ${table} SET deleted = 1 WHERE id = ?`, id);
  const placeholder = async () => ok(await w.admin.get(`/threads/${live.id}/comments?includeDeleted=1`)).comments[0];
  const before = await placeholder();
  await sweep(29);
  assert.deepEqual(posts.map(([table, id]) => maskOf(table, id)), [mask, mask, mask]);
  await sweep(31);
  assert.deepEqual(posts.map(([table, id]) => maskOf(table, id)), [null, null, null]);
  assert.equal(maskOf('comments', last.id), mask);
  assert.deepEqual([before.mask.name, await placeholder()], ['Quokka CI', { ...before, mask: null }]);
  run(t.db, 'UPDATE comments SET mask = NULL WHERE id = ?', last.id);
  assert.deepEqual(tablesHolding(t.db, 'quokka'), []);

  for (const [table, id] of posts) run(t.db, `UPDATE ${table} SET mask = ? WHERE id = ?`, mask, id);
  run(t.db, 'INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, mask) VALUES (77777, ?, ?, ?, ?, ?, 1, 50, ?)', thread.id, w.pub, w.ws, w.ids.bob, 'x', mask);
  assert.deepEqual(tablesHolding(t.db, 'quokka'), []);
});

test('an upgrade clears the poster of posts the previous version erased, and keeps it cleared', async () => {
  const mask = JSON.stringify({ name: 'CI', avatarUrl: null });
  const erased = await newThread(w.admin, w.pub, { title: 'Erased', content: 'x' });
  const live = await newThread(w.admin, w.pub, { title: 'Live', content: 'x' });
  ok(await w.admin.del(`/threads/${erased.id}`));
  await sweep(31);
  // The database as the previous version left it: its triggers let the mask be.
  for (const name of ['threads_stay_erased', 'comments_stay_erased', 'conversation_messages_stay_erased', 'comments_in_erased_thread']) t.db.exec(`DROP TRIGGER ${name}`);
  run(t.db, 'UPDATE threads SET mask = ?', mask);
  run(t.db, 'DELETE FROM schema_migrations WHERE version = 116');
  assert.deepEqual(migrate(t.db).applied, [116]);
  assert.deepEqual([maskOf('threads', erased.id), maskOf('threads', live.id)], [null, mask]);
  run(t.db, "UPDATE threads SET mask = ?, title = 'back' WHERE id = ?", mask, erased.id);
  assert.deepEqual([maskOf('threads', erased.id), row('threads', erased.id).title], [null, '']);
});

test('restoring a post before it is erased stops the clock', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'Back', content: 'back' });
  run(t.db, 'UPDATE threads SET deleted = 1 WHERE id = ?', thread.id);
  assert.ok(row('threads', thread.id).deleted_at);
  run(t.db, 'UPDATE threads SET deleted = 0 WHERE id = ?', thread.id);
  assert.equal(row('threads', thread.id).deleted_at, null);
  assert.equal((await sweep(100)).threads, 0);
});

test('link previews older than 30 days leave the cache, and stored API responses after their window', async () => {
  const at = now();
  for (const [url, age] of [['https://old.example.com', 31], ['https://new.example.com', 29]] as const) {
    run(t.db, "INSERT INTO link_previews (url, status, title, fetched_at) VALUES (?, 'ok', 'T', ?)", url, at - age * DAY);
  }
  run(t.db, "INSERT INTO idempotency_keys (credential, key, operation_id, fingerprint, status, response, created_at) VALUES ('c', 'k', 'o', 'f', 'completed', '{}', ?)", at - 2 * DAY);
  await sweep(0);
  assert.deepEqual(all<any>(t.db, 'SELECT url FROM link_previews').map((r) => r.url), ['https://new.example.com']);
  assert.equal(one(t.db, "SELECT 1 FROM idempotency_keys WHERE credential = 'c'"), undefined);
});

test('an upgrade starts the 30 days for what was already deleted, and the report says so without changing anything', async () => {
  const f = await store('older.png');
  const thread = await newThread(w.admin, w.pub, { title: 'Old', content: 'old', attachments: [attachment(f)] });
  await comment(w.bob, thread.id, { content: 'old reply' });
  const live = await newThread(w.admin, w.pub, { title: 'Live', content: 'live' });
  // The database as the previous version left it.
  t.db.exec('DROP TRIGGER threads_deleted_at');
  run(t.db, 'UPDATE threads SET deleted = 1 WHERE id = ?', thread.id);
  run(t.db, "UPDATE settings SET value = '106' WHERE key = 'schema_version'");
  assert.equal(row('threads', thread.id).deleted_at, null, 'control: no date on record');
  const at = now();
  assert.ok(migrate(t.db).applied.includes(109));
  assert.ok(row('threads', thread.id).deleted_at >= at);
  assert.equal(row('threads', live.id).deleted_at, null);

  await runSweeps(t.deps);
  assert.equal(row('threads', thread.id).content, 'old', 'the first start erases nothing');
  assert.ok(onDisk(f));

  const before = one<{ n: number }>(t.db, 'SELECT total_changes() AS n')!.n;
  const due = new Date((row('threads', thread.id).deleted_at + 30 * DAY) * 1000).toISOString().slice(0, 10);
  const r = deletedContentReport(t.db, t.config, now());
  assert.deepEqual(r.days, [{ due, threads: 1, comments: 1, messages: 0, files: 1 }]);
  assert.deepEqual(r.erased, { threads: 0, comments: 0, messages: 0, files: 0 });
  assert.equal(one<{ n: number }>(t.db, 'SELECT total_changes() AS n')!.n, before);
  const up = os.uptime();
  for (let d = 1; d <= 30; d++) await eraseDeleted(t.deps, at + d * DAY, { ...ERASE_LIMITS, posts: 0, files: 0 }, up + d * DAY);
  assert.equal(deletedContentReport(t.db, t.config, at + 30 * DAY + 60, up + 30 * DAY + 60).days[0]!.due, 'now');
  const done = await eraseDeleted(t.deps, at + 30 * DAY + 60, ERASE_LIMITS, up + 30 * DAY + 60);
  assert.deepEqual([done.threads, done.comments, done.files], [1, 1, 1]);
  assert.deepEqual(deletedContentReport(t.db, t.config, at + 31 * DAY).total, { threads: 0, comments: 0, messages: 0, files: 0 });
});

test('the full export leaves the erase dates out', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'E', content: 'e' });
  ok(await w.admin.del(`/threads/${thread.id}`));
  const { entries } = snapshotWorkspace(t.db, w.ws, t.config.dataDir, 'full');
  const threads = Buffer.from(entries.find((e) => e.name === 'threads.jsonl')!.data as Uint8Array).toString();
  assert.match(threads, /"deleted":true/);
  assert.doesNotMatch(threads, /deletedAt|erasedAt/);
});

test('the period is a whole number of days, 30 by default and at least 1', () => {
  assert.deepEqual([undefined, '', '7'].map(parseEraseDeletedAfter), [30 * DAY, 30 * DAY, 7 * DAY]);
  for (const bad of ['0', '-1', '1.5', 'soon']) assert.throws(() => parseEraseDeletedAfter(bad), /HIDOKI_ERASE_DELETED_AFTER_DAYS/);
});

test('erased text is not left in the database file', async () => {
  const config = testConfig();
  const file = path.join(config.dataDir, 'hidoki.db');
  const db = openDb(file);
  migrate(db);
  tx(db, () => {
    db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0); INSERT INTO channels (id, workspace_id, name, created_at) VALUES (1, 1, 'C', 0)");
    for (let i = 1; i <= 60; i++) {
      run(db, "INSERT INTO threads (id, workspace_id, channel_id, title, content, posted_at, last_updated_at, deleted) VALUES (?, 1, 1, 'quokkatitle', ?, 0, 0, 1)", i, 'quokkabody '.repeat(i * 20));
      run(db, "INSERT INTO search (kind, ref_id, workspace_id, scope_id, title, body, workspace) VALUES ('thread', ?, 1, 1, 'quokkatitle', 'quokkabody', 'x')", i);
      run(db, "INSERT INTO search_refs (kind, ref_id, rid) VALUES ('thread', ?, last_insert_rowid())", i);
    }
  });
  const holds = () => {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return readFileSync(file).includes('quokka');
  };
  assert.equal(holds(), true, 'control: the text is in the file');
  assert.equal((await passDays({ db, config }, 31)).threads, 60);
  assert.equal(holds(), false);
  db.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});
