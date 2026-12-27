import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, now, one, openDb, run, tx } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { PNG, sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { comment, newThread, world } from '../routes/threads.testkit.ts';
import { makeTestApp, testConfig } from '../testing.ts';
import { deletedContentReport, eraseDeleted, ERASE_LIMITS } from './erase-deleted.ts';
import { passDays } from './erase-deleted.testkit.ts';
import { storeFile } from './files.ts';
import { postConversationSystemMessage, postThreadSystemMessage } from './system-messages.ts';

const DAY = 86400;
let t: ReturnType<typeof makeTestApp>;
let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => {
  t = makeTestApp();
  w = await world(t);
});
afterEach(() => t.cleanup());

const row = (table: string, id: number | string) => one<any>(t.db, `SELECT * FROM ${table} WHERE id = ?`, id);
const store = (name: string) =>
  storeFile(t.db, t.config, { workspaceId: w.ws, uploader: w.ids.admin, fileName: name, mime: 'image/png', data: Buffer.concat([PNG, Buffer.from(name)]) });
const attachment = (f: { id: string; file_name: string }) => ({ fileId: f.id, title: f.file_name });
const onDisk = (f: { path: string }) => existsSync(path.join(t.config.dataDir, f.path));
const ok = (res: { status: number; json: any }) => {
  assert.ok(res.status < 300, JSON.stringify(res.json));
  return res.json;
};

test('an erased system line keeps only its type and that it was written here, whatever its type carries', async () => {
  const actor = { id: w.ids.admin, name: 'Wombat Person' };
  const thread = await newThread(w.admin, w.pub, { title: 'x', content: 'y' });
  const lines: [string, Record<string, unknown>][] = [
    ['THREAD_CLOSED', {}], ['THREAD_MOVED', { channelId: 1, channelName: 'wombat' }], ['THREAD_PINNED', { channelId: 1, channelName: 'wombat' }],
    ['THREAD_TITLE_UPDATED', { oldTitle: 'wombat', newTitle: 'wombat' }], ['REFERENCE', { channelId: 1, threadId: 2, commentId: 3 }],
    ['GITHUB_ISSUE', { linkId: 4, repo: 'wombat/x', number: 12, url: 'https://github.com/wombat/x/issues/12', title: 'wombat', commentId: 9 }],
    ['NOTION_SAVED', { url: 'https://notion.so/wombat', title: 'wombat', destination: 'wombat' }],
    ['AGENT_DISPATCH_STOPPED', { agentName: 'wombat', reason: 'rate' }], ['A_LATER_TYPE', { anything: 'wombat' }],
  ];
  const comments = lines.map(([type, extra]) => [type, postThreadSystemMessage(t.deps, thread.id, type as never, actor, extra).id] as const);
  const conv = ok(await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] })).conversation;
  const message = postConversationSystemMessage(t.deps, conv.id, 'USER_ADDED', actor, { userId: 2, userName: 'wombat' }).id;
  run(t.db, 'UPDATE conversation_messages SET deleted = 1 WHERE id = ?', message);
  ok(await w.admin.del(`/threads/${thread.id}`));
  await passDays(t.deps, 31);
  for (const [type, id] of comments) assert.deepEqual(JSON.parse(row('comments', id).system_message), { type, native: true });
  assert.deepEqual(JSON.parse(row('conversation_messages', message).system_message), { type: 'USER_ADDED', native: true });

  const saved = comments.find(([type]) => type === 'NOTION_SAVED')![1];
  run(t.db, 'UPDATE comments SET system_message = ? WHERE id = ?', JSON.stringify({ type: 'NOTION_SAVED', url: 'https://notion.so/wombat' }), saved);
  assert.deepEqual(JSON.parse(row('comments', saved).system_message), { type: 'NOTION_SAVED' }, 'a sync that writes one again is held to the same');
});

test('a transcript still reads a system line that has only its type', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'x', content: 'y' });
  const actor = { id: w.ids.admin, name: 'Ada' };
  for (const type of ['THREAD_MOVED', 'THREAD_TITLE_UPDATED', 'GITHUB_ISSUE', 'NOTION_SAVED']) {
    const c = postThreadSystemMessage(t.deps, thread.id, type as never, actor);
    run(t.db, 'UPDATE comments SET system_message = ? WHERE id = ?', JSON.stringify({ type, native: true }), c.id);
  }
  const posts = ok(await w.admin.get(`/threads/${thread.id}/transcript?format=json`)).posts;
  assert.deepEqual(posts.slice(1).map((p: any) => p.text), ['moved the thread', 'renamed the thread', 'created a GitHub issue', 'saved notes to Notion']);
});

test('a clock that jumps ahead erases nothing, says so, and the time it skipped never counts', async (ctx) => {
  const lines: string[] = [];
  ctx.mock.method(console, 'warn', (line: string) => void lines.push(line));
  const thread = await newThread(w.admin, w.pub, { title: 'Keep', content: 'deleted a minute ago' });
  ok(await w.admin.del(`/threads/${thread.id}`));
  const at = now();
  let up = 1000;
  const check = (date: number) => eraseDeleted(t.deps, date, ERASE_LIMITS, (up += 60));
  await check(at);
  for (const ahead of [400 * DAY, 400 * DAY + 60, 401 * DAY, 401 * DAY + 60]) assert.equal((await check(at + ahead)).threads, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^Erasing deleted content paused: the clock went from .* to .*/);
  await check(at + 60);
  assert.equal(lines.length, 2, 'putting it right is a jump too');
  assert.equal(row('threads', thread.id).content, 'deleted a minute ago');
  assert.equal((await passDays(t.deps, 28)).threads, 0);
  assert.equal((await passDays(t.deps, 2)).threads, 1, 'control: it goes once 30 days have really passed');
});

test('a server that is never up for two runs within a day still erases, once 30 days have passed on the machine', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'Gone', content: 'c' });
  ok(await w.admin.del(`/threads/${thread.id}`));
  const at = now();
  const visit = (day: number) => eraseDeleted(t.deps, at + day * DAY, ERASE_LIMITS, 1000 + day * DAY);
  for (let day = 0; day < 30; day += 3) assert.equal((await visit(day)).threads, 0, 'day ' + day);
  assert.equal((await visit(30)).threads, 1);
});

test('minutes of uptime count when a machine is off for days in between', async () => {
  const at = now();
  const clock = () => JSON.parse(one<any>(t.db, "SELECT value FROM settings WHERE key = 'erase_clock'").value);
  for (let start = 0; start < 5; start++) {
    if (start) run(t.db, "UPDATE settings SET value = json_set(value, '$.boot', 'an earlier start') WHERE key = 'erase_clock'");
    for (let s = 0; s <= 300; s += 30) await eraseDeleted(t.deps, at + start * 2 * DAY + s, ERASE_LIMITS, 20 + s);
  }
  assert.equal(clock().clock, at + 5 * 300);
});

for (const [name, restart] of [['', false], [' at each start of the machine', true]] as const) {
  test(`a clock that swings by about a day${name} brings no erase forward`, async () => {
    const thread = await newThread(w.admin, w.pub, { title: 'Keep', content: 'c' });
    ok(await w.admin.del(`/threads/${thread.id}`));
    const at = now();
    // Ahead by 20 hours, by 40, and back.
    for (let n = 0; n < 100; n++) {
      if (restart) run(t.db, "UPDATE settings SET value = json_set(value, '$.boot', 'an earlier start') WHERE key = 'erase_clock'");
      const done = await eraseDeleted(t.deps, at + n * 60 + (n % 3) * 20 * 3600, ERASE_LIMITS, 1000 + n * 60);
      assert.equal(done.threads, 0, 'run ' + n);
    }
    assert.equal((await passDays(t.deps, 28)).threads, 0);
    assert.equal((await passDays(t.deps, 3)).threads, 1, 'control: it goes once the time has passed');
  });
}

// A machine whose date is off by some hours and that restarts, checked once an hour. Each step is hours
// that pass, or a restart; `off` sets how far the date is off from then on. A restart with an uptime is a move to
// another host that has been up for that long.
type Step = { hours: number; off?: number } | { restart: true; off: number; boot?: string; up?: number };
for (const [name, start, repeat] of [
  ['was 22 hours behind for 22 hours and is right again after a restart', [{ hours: 22, off: -22 }, { restart: true, off: 0 }], []],
  ['is 22 hours behind for 22 hours and right again after a restart, every 44 hours', [], [{ hours: 22, off: -22 }, { restart: true, off: 0 }, { hours: 22 }]],
  ['is 22 hours ahead after a restart', [{ restart: true, off: 22 }], []],
  ['is 22 hours ahead on a host up for longer that the database was moved to', [{ hours: 1 }, { restart: true, off: 22, up: 400 * DAY }], []],
  ['is right but the last run was on a host up for less that had no boot id', [{ hours: 1 }, { restart: true, off: 0, boot: '', up: 400 * DAY }], []],
  ['is right and the database moves to a host up for longer every day', [], [{ hours: 23 }, { restart: true, off: 0, boot: '', up: 400 * DAY }]],
] as [string, Step[], Step[]][]) {
  test(`nothing is erased before 30 days have really passed when the date ${name}`, async () => {
    const thread = await newThread(w.admin, w.pub, { title: 'Gone', content: 'c' });
    ok(await w.admin.del(`/threads/${thread.id}`));
    const at = now();
    let [real, up, off] = [0, 1000, 0];
    const check = async () => (await eraseDeleted(t.deps, at + real + off * 3600, ERASE_LIMITS, up)).threads === 1;
    const take = async (step: Step): Promise<boolean> => {
      off = step.off ?? off;
      if ('restart' in step) {
        run(t.db, "UPDATE settings SET value = json_set(value, '$.boot', ?) WHERE key = 'erase_clock'", step.boot ?? 'an earlier start');
        [real, up] = [real + 60, step.up ?? 60];
        return check();
      }
      for (let h = 0; h < step.hours; h++) {
        [real, up] = [real + 3600, up + 3600];
        if (await check()) return true;
      }
      return false;
    };
    let gone = await check();
    for (const step of start) gone ||= await take(step);
    while (!gone && real < 40 * DAY) for (const step of repeat.length ? repeat : [{ hours: 1 }]) gone ||= await take(step);
    assert.ok(gone, 'control: it goes in the end');
    assert.ok(real >= 30 * DAY && real < 31 * DAY, `erased after ${(real / DAY).toFixed(2)} days`);
  });
}

test('without an uptime no time counts, whatever the date says', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'Keep', content: 'c' });
  ok(await w.admin.del(`/threads/${thread.id}`));
  const at = now();
  for (let h = 0; h <= 40 * 24; h += 12) assert.equal((await eraseDeleted(t.deps, at + h * 3600)).threads, 0);
  assert.equal((await passDays(t.deps, 29)).threads, 0);
  assert.equal((await passDays(t.deps, 1)).threads, 1, 'control: it goes once an uptime has shown 30 days');
});

test('a file taken out of a template or recurring thread gets the full period, even when its last post is due', async () => {
  const names = ['edited', 'deleted', 'recurring', 'still'] as const;
  const f = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await store(n + '.png')]))) as Record<(typeof names)[number], Awaited<ReturnType<typeof store>>>;
  const link = (n: (typeof names)[number]) => `![](/api/v1/files/${f[n].id}/x.png)`;
  const template = async (n: (typeof names)[number]) => ok(await w.admin.post(`/channels/${w.pub}/templates`, { name: n, title: n, content: link(n) })).id as number;
  const [edited, deleted] = [await template('edited'), await template('deleted')];
  await template('still');
  run(t.db, `INSERT INTO recurring_threads (workspace_id, channel_id, author_id, title, content, rule, timezone, starts_at, next_at, created_at, updated_at)
    VALUES (?, ?, ?, 'R', ?, '{}', 'UTC', 0, NULL, 0, 0)`, w.ws, w.pub, w.ids.admin, link('recurring'));
  const post = await newThread(w.admin, w.pub, { title: 'A', content: '', attachments: names.map((n) => attachment(f[n])) });
  ok(await w.admin.del(`/threads/${post.id}`));
  await passDays(t.deps, 29);
  ok(await w.admin.patch(`/templates/${edited}`, { content: 'nothing now' }));
  ok(await w.admin.del(`/templates/${deleted}`));
  run(t.db, 'DELETE FROM recurring_threads');
  const first = await passDays(t.deps, 2);
  assert.deepEqual([first.threads, first.files], [1, 0], 'control: the post is erased');
  assert.equal((await passDays(t.deps, 27)).files, 0);
  assert.equal((await passDays(t.deps, 2)).files, 3);
  assert.deepEqual(names.map((n) => onDisk(f[n])), [false, false, false, true]);
});

test('a deletion date that is missing, from 1970 or in the future waits the full period from when it was first seen', async () => {
  const ids: number[] = [];
  for (const date of [null, 1000, now() + 900 * DAY]) {
    const thread = await newThread(w.admin, w.pub, { title: 'Keep', content: 'c' });
    ok(await w.admin.del(`/threads/${thread.id}`));
    run(t.db, 'UPDATE threads SET deleted_at = ? WHERE id = ?', date, thread.id);
    ids.push(thread.id);
  }
  // A file let go of while the clock said 1970.
  const f = await store('clock.png');
  run(t.db, 'UPDATE files SET unlinked_at = 1000 WHERE id = ?', f.id);
  assert.deepEqual(await eraseDeleted(t.deps, now()), { threads: 0, comments: 0, messages: 0, files: 0, filesKept: 0, filesFailed: 0 });
  assert.equal(deletedContentReport(t.db, t.config, now()).total.threads, 3);
  assert.equal((await passDays(t.deps, 29)).threads, 0);
  assert.ok(onDisk(f) && ids.every((id) => row('threads', id).content === 'c'));
  const done = await passDays(t.deps, 1);
  assert.deepEqual([done.threads, done.files], [3, 1]);
});

test('a file taken off a live post gets the full period, even when its other post is due', async () => {
  const [attached, card, inline] = [await store('attached.png'), await store('card.png'), await store('inline.png')];
  const link = `![](/api/v1/files/${inline.id}/inline.png)`;
  const due = await newThread(w.admin, w.pub, { title: 'A', content: `${link} ${card.id}`, attachments: [attachment(attached)] });
  const live = await newThread(w.admin, w.pub, { title: 'B', content: link, attachments: [attachment(attached)] });
  run(t.db, 'UPDATE threads SET parts = ? WHERE id = ?', JSON.stringify([{ type: 'card', title: 'c', imageFileId: card.id }]), live.id);
  ok(await w.admin.del(`/threads/${due.id}`));
  await passDays(t.deps, 29);
  ok(await w.admin.patch(`/threads/${live.id}`, { content: 'nothing now', attachments: [] }));
  run(t.db, 'UPDATE threads SET parts = NULL WHERE id = ?', live.id);
  const first = await passDays(t.deps, 2);
  assert.deepEqual([first.threads, first.files], [1, 0], 'control: the other post is erased');
  assert.ok([attached, card, inline].every(onDisk));
  assert.equal((await passDays(t.deps, 27)).files, 0);
  assert.equal((await passDays(t.deps, 2)).files, 3);
});

test('an issue made from an erased comment keeps its link and loses the title, here and in the thread\'s line about it', async () => {
  const thread = await newThread(w.admin, w.pub, { title: 'Live', content: 'c' });
  const c = await comment(w.bob, thread.id, { content: 'capybara' });
  const other = await comment(w.bob, thread.id, { content: 'kept' });
  for (const [n, id] of [[1, c.id], [2, other.id]] as const) {
    run(t.db, `INSERT INTO github_issue_links (workspace_id, thread_id, comment_id, repo, number, url, title, state, checked_at, created_at)
      VALUES (?, ?, ?, 'a/b', ?, 'https://github.com/a/b/issues/1', 'capybara issue', 'open', 0, 0)`, w.ws, thread.id, id, n);
  }
  const line = postThreadSystemMessage(t.deps, thread.id, 'GITHUB_ISSUE', { id: w.ids.admin, name: 'Ada' }, { repo: 'a/b', number: 1, title: 'capybara issue', commentId: c.id }).id;
  run(t.db, `INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, source_type, source_id, thread_id, status, status_text, plan, created_at, updated_at)
    VALUES (?, ?, 'mention', 'k', 'comment', ?, ?, 'completed', 'about capybara', '[{"title":"capybara"}]', 0, 0)`, w.ids.bob, w.ws, c.id, thread.id);
  ok(await w.bob.del(`/comments/${c.id}`));
  await passDays(t.deps, 31);
  assert.deepEqual(all<any>(t.db, 'SELECT number, title FROM github_issue_links ORDER BY number').map((r) => ({ ...r })), [{ number: 1, title: '' }, { number: 2, title: 'capybara issue' }]);
  const sm = JSON.parse(row('comments', line).system_message);
  assert.deepEqual([sm.repo, sm.number, sm.title], ['a/b', 1, undefined]);
  assert.deepEqual({ ...one<any>(t.db, 'SELECT status_text, plan FROM runs') }, { status_text: '', plan: null });
});

test('checking which files are still used lets requests in, and sees what they post meanwhile', async () => {
  const [gone, taken, edited] = [await store('gone.png'), await store('taken.png'), await store('edited.png')];
  const thread = await newThread(w.admin, w.pub, { title: 'Files', content: '', attachments: [gone, taken, edited].map(attachment) });
  const early = await newThread(w.admin, w.pub, { title: 'Early', content: 'x' });
  tx(t.db, () => {
    for (let i = 0; i < 30_000; i++) {
      run(t.db, "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, attachments) VALUES (?, ?, ?, ?, ?, ?, 0, ?, '[{\"url\":\"https://example.com/a\"}]')",
        100_000 + i, early.id, w.pub, w.ws, w.ids.bob, 'word '.repeat(60), i + 10);
    }
  });
  ok(await w.admin.del(`/threads/${thread.id}`));
  // The text and the due files go in one run: let the text go first, so the turns counted are the check's.
  await passDays(t.deps, 30, { posts: 200, chunk: 20, files: 0, rows: 500 });
  const at = now() + 30 * DAY;
  let turns = 0;
  let working = true;
  const turn = () => {
    turns++;
    if (turns === 3) {
      const link = (f: { id: string }) => `/api/v1/files/${f.id}/x.png`;
      run(t.db, 'UPDATE threads SET content = ? WHERE id = ?', link(edited), early.id);
      run(t.db, "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (5000, ?, ?, ?, ?, ?, 0, 5)", early.id, w.pub, w.ws, w.ids.bob, link(taken));
    }
    if (working) setImmediate(turn);
  };
  setImmediate(turn);
  const done = await eraseDeleted(t.deps, at);
  working = false;
  assert.ok(turns >= 5, `${turns} turns`);
  assert.deepEqual([done.files, done.filesKept], [1, 2]);
  assert.deepEqual([gone, taken, edited].map(onDisk), [false, true, true]);
  assert.equal(one(t.db, 'SELECT 1 FROM erase_watch'), undefined);
});

test('an import from the command line and a file erase in the server cannot trip over each other', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'erase-import-'));
  const config = testConfig({ dataDir: path.join(root, 'data') });
  const dbFile = path.join(root, 'hidoki.db');
  const server = openDb(dbFile);
  migrate(server);
  const cli = openDb(dbFile);
  const dump = path.join(root, 'dump');
  let onFiles: (() => void) | undefined;
  const load = () => loadTwistDump(cli, {
    dumpDir: dump, dataDir: config.dataDir, publicUrl: 'https://chat.example.com',
    onProgress: (p) => void (p.step === 'files' && p.done === p.total && onFiles?.()),
  });
  try {
    const first = sampleDump();
    writeDump(dump, first);
    await load();
    const ref = one<any>(server, "SELECT f.id, f.path, r.target_id FROM file_refs r JOIN files f ON f.id = r.file_id WHERE target_type = 'thread'");
    // The post lost its file over 30 days ago; Twist still lists it, and a new reply uses it too.
    run(server, 'DELETE FROM file_refs WHERE file_id = ?', ref.id);
    run(server, "UPDATE threads SET attachments = '[]' WHERE id = ?", ref.target_id);
    await passDays({ db: server, config }, 30.5, { posts: 200, chunk: 20, files: 0, rows: 500 });
    const at = now() + 30.5 * DAY;
    const again = sampleDump();
    const source = again.threads[700]![0]!;
    again.comments[1000]!.push({ ...again.comments[1000]![0]!, id: 2010, obj_index: 5, content: 'new reply', reactions: {}, attachments: [source.attachments[0]] });
    rmSync(dump, { recursive: true });
    writeDump(dump, again);
    let erase: Promise<{ files: number }> | undefined;
    onFiles = () => void (erase ??= eraseDeleted({ db: server, config }, Math.floor(at)));
    assert.equal((await load()).complete, true);
    assert.equal((await erase!).files, 0);
    assert.ok(existsSync(path.join(config.dataDir, ref.path)));
    assert.ok(one(server, "SELECT 1 FROM file_refs WHERE file_id = ? AND target_type = 'comment'", ref.id));
    assert.deepEqual(all(server, 'PRAGMA foreign_key_check'), []);
  } finally {
    cli.close();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
