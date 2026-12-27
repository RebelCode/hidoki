import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fillByIndex } from '../../importers/twist/export.ts';
import { now, one, run, tx } from '../../db/db.ts';
import { count, syncedChat } from './history.testkit.ts';
import { putMap } from './store.ts';

const whole = (n: number) => Array.from({ length: n }, (_, i) => 'm' + i);

test('a wrongly empty answer loses nothing: the posts are read with the next question', async () => {
  const c = await syncedChat(2000);
  c.lose(300, 800);
  let empty = 1;
  c.state.hook = async (_from, _to, send) => (empty-- > 0 ? Response.json([]) : send());
  await c.cycle(4);
  assert.ok(empty < 0, 'control: one answer was empty');
  assert.deepEqual(c.contents(), whole(2000));
  assert.equal(c.history().absent, '[]');
  c.p.cleanup();
});

for (const [name, answer] of [
  ['empty', () => []],
  ['cut short to the post after the hole', (rows: any[]) => rows.slice(-1)],
  ['cut short to the post before the hole', (rows: any[]) => rows.filter((r) => r.obj_index < 300).slice(-1)],
] as const) {
  test(`answers that stay ${name} are reported as missing and asked for again, soon and then weekly`, async () => {
    const c = await syncedChat(2000);
    c.lose(300, 800);
    let cut = true;
    c.state.hook = async (_from, _to, send) => (cut ? Response.json(answer(await (await send()).json() as any[])) : send());
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      c.due();
      await c.cycle(3);
      assert.deepEqual(await c.missing(), [501, 501], 'on the account and the admin screen');
      waits.push(c.history().next_at - now());
    }
    assert.ok(waits[0]! > 0 && waits[0]! <= 600, 'soon: ' + waits[0]);
    assert.ok(waits.every((w, i) => i === 0 || w >= waits[i - 1]! - 60), 'then less often: ' + waits);
    assert.ok(waits.at(-1)! > 6 * 86400 && waits.at(-1)! <= 7 * 86400, 'down to weekly: ' + waits.at(-1));
    const before = c.asked.length;
    await c.cycle(2);
    assert.equal(c.asked.length, before, 'and not in between');
    cut = false;
    c.due();
    await c.cycle(4);
    assert.deepEqual(c.contents(), whole(2000));
    assert.deepEqual(await c.missing(), [0, 0]);
    c.p.cleanup();
  });
}

test('answers cut to a few posts still bring everything', async () => {
  const c = await syncedChat(700);
  c.lose(100, 260);
  c.state.hook = async (_from, _to, send) => Response.json((await (await send()).json() as any[]).slice(-7));
  for (let i = 0; i < 12; i++) await c.cycle();
  assert.deepEqual(c.contents(), whole(700));
  c.p.cleanup();
});

test('a stretch deleted in Twist is settled when posts from both sides come back together, however long it is', async () => {
  const gone = (i: number) => (i >= 300 && i < 1500) || i === 1700;
  const c = await syncedChat(2000, { skip: gone });
  assert.deepEqual(c.contents(), whole(2000).filter((_, i) => !gone(i)));
  assert.equal(c.history().absent, '[[300,1499],[1700,1700]]');
  assert.equal(c.history().status, 'done');
  assert.deepEqual(await c.missing(), [0, 0]);
  c.p.cleanup();
});

test('a hole next to a post deleted in Twist since is settled by the posts around that one', async () => {
  const c = await syncedChat(600);
  run(c.p.b.db, 'UPDATE conversation_messages SET deleted = 1 WHERE conversation_id = ? AND obj_index BETWEEN 200 AND 211', c.conv);
  c.lose(205, 206);
  await c.cycle(3);
  assert.equal(c.history().status, 'done');
  assert.equal(c.history().absent, '[[205,206]]');
  c.p.cleanup();
});

test("posts missing at a chat's start stay reported, since nothing older shows they were deleted", async () => {
  const c = await syncedChat(200, { skip: (i) => i < 3 });
  assert.deepEqual(await c.missing(), [3, 3]);
  assert.equal(c.history().absent, '[]');
  assert.ok(c.history().next_at > now());
  assert.equal(count(c.db, "SELECT count(*) AS n FROM twist_sync_log WHERE message LIKE 'Twist doesn''t return the first 3 posts%'"), 1);
  c.p.cleanup();
});

test('holes close to each other are asked for together', async () => {
  const c = await syncedChat(450);
  for (const i of [40, 90, 140, 190, 240, 290, 340]) c.lose(i, i);
  await c.cycle(3);
  assert.deepEqual(c.contents(), whole(450));
  assert.equal(c.asked.length, 2, 'the server standing in for Twist returns 200 at a time: ' + JSON.stringify(c.asked));
  c.p.cleanup();
});

test("an export doesn't call posts gone on an empty answer", async () => {
  const rows = Array.from({ length: 900 }, (_, i) => ({ id: i + 1, obj_index: i, posted_ts: i }));
  const listed = { rows: rows.filter((r) => r.obj_index < 100 || r.obj_index > 700), complete: false, reason: 'cut' };
  const client = (empty: number) => ({ get: async (_path: string, p: any) => (empty-- > 0 ? [] : rows.filter((r) => r.obj_index >= p.from_obj_index && r.obj_index <= p.to_obj_index).slice(-p.limit)) as any });
  const never = await fillByIndex(client(1e9), 'message', 1, listed);
  assert.deepEqual([never.complete, never.reason], [false, 'cut']);
  const once = await fillByIndex(client(1), 'message', 1, listed);
  assert.deepEqual([once.complete, once.rows.length], [true, 900]);
});

// Twist returns a deleted message as a row marked deleted. The server standing in for it leaves them out.
async function withTombstones(c: Awaited<ReturnType<typeof syncedChat>>, from: number, to: number, send: () => Promise<Response>) {
  const rows = await (await send()).json() as any[];
  const have = new Set(rows.map((r) => r.obj_index));
  const newest = rows.at(-1);
  const low = Math.max(from, rows.length === 200 ? rows[0].obj_index : from);
  for (let i = low; newest && i <= to; i++) if (!have.has(i)) rows.push({ ...newest, id: 5_000_000 + i, obj_index: i, content: '', deleted: true });
  return Response.json(rows.sort((a, b) => a.obj_index - b.obj_index));
}

for (const [name, returned] of [['returned as deleted rows', true], ['left out', false]] as const) {
  test(`a hole among messages deleted in Twist is filled and the chat ends whole when those are ${name}`, async () => {
    const c = await syncedChat(900);
    // Still here, but deleted in Twist: 60 on each side of the hole, and some in it.
    run(c.p.b.db, 'UPDATE conversation_messages SET deleted = 1 WHERE conversation_id = ? AND (obj_index BETWEEN 340 AND 399 OR obj_index BETWEEN 420 AND 479 OR obj_index IN (405, 406, 411))', c.conv);
    c.lose(400, 419);
    if (returned) c.state.hook = (from, to, send) => withTombstones(c, from, to, send);
    await c.cycle(3);
    assert.equal(c.history().status, 'done');
    assert.equal(c.history().absent, '[[405,406],[411,411]]');
    assert.deepEqual(c.contents(), whole(900).filter((_, i) => ![405, 406, 411].includes(i)));
    assert.deepEqual(await c.missing(), [0, 0]);
    const asked = c.asked.length;
    c.due();
    await c.cycle(3);
    assert.equal(c.asked.length, asked, 'and nothing is asked again');
    c.p.cleanup();
  });
}

test("a hole whose neighbours aren't in Twist any more, however far away, ends as missing and is asked for weekly", async () => {
  const c = await syncedChat(1400);
  run(c.p.b.db, 'UPDATE conversation_messages SET deleted = 1 WHERE conversation_id = ? AND obj_index BETWEEN 300 AND 1000', c.conv);
  c.lose(600, 699);
  for (let read = 0; read < 12; read++) {
    c.due();
    const before = c.asked.length;
    await c.cycle(3);
    assert.ok(c.asked.length - before <= 4, 'asked ' + (c.asked.length - before) + ' times in one read');
    assert.equal(c.history().status, 'waiting');
    assert.deepEqual(await c.missing(), [100, 100]);
  }
  assert.ok(c.history().next_at - now() > 6 * 86400);
  c.p.cleanup();
});

test('a post deleted here is no neighbour: the next one that is not deleted is', async () => {
  const c = await syncedChat(600);
  run(c.p.b.db, 'UPDATE conversation_messages SET deleted = 1 WHERE conversation_id = ? AND obj_index IN (299, 310)', c.conv);
  c.lose(300, 309);
  run(c.db, "UPDATE conversation_messages SET deleted = 1 WHERE content IN ('m299', 'm310')");
  await c.cycle(3);
  assert.deepEqual(c.asked[0]!.map((i) => i === 311 || i <= 298), [true, true], JSON.stringify(c.asked));
  assert.equal(c.asked.length, 1);
  assert.equal(c.history().status, 'done');
  c.p.cleanup();
});

test("messages deleted at a chat's start are settled when Twist returns them as deleted rows", async () => {
  const c = await syncedChat(200, { skip: (i) => i < 3 });
  c.state.hook = (from, to, send) => withTombstones(c, from, to, send);
  c.due();
  await c.cycle(2);
  assert.equal(c.history().absent, '[[0,2]]');
  assert.deepEqual(await c.missing(), [0, 0]);
  c.p.cleanup();
});

// A chat of 700 messages with none of them here, whose messages Twist answers with as rows of this kind.
async function emptyChat(deleted: boolean) {
  const c = await syncedChat(700, { skip: () => true });
  assert.equal(c.contents().length, 0, 'control: nothing came over');
  c.state.hook = async (from, to) => Response.json(Array.from({ length: Math.min(500, to - from + 1) }, (_, n) => to - n).reverse()
    .map((i) => ({ id: 5_000_000 + i, obj_index: i, conversation_id: c.conv, creator: c.p.benB.user.id, content: '', posted_ts: now() - 9e6 + i, deleted })));
  c.asked.length = 0;
  c.due();
  return c;
}

test('a chat whose messages are all deleted in Twist is read once and done', async () => {
  const c = await emptyChat(true);
  await c.cycle(5);
  assert.deepEqual(c.asked, [[0, 699], [0, 199]]);
  assert.deepEqual([c.history().status, c.history().absent], ['done', '[[0,699]]']);
  assert.deepEqual(await c.missing(), [0, 0]);
  c.p.cleanup();
});

// Makes the chat a quiet one below 600 others that are all here, with Twist listing 500 at a time and no sweep to ask for the rest.
function belowOthers(c: Awaited<ReturnType<typeof emptyChat>>) {
  const { a, b, engine, ws } = c.p;
  const top = one<{ at: number }>(a.db, 'SELECT conversations_cursor AS at FROM twist_sync')!.at;
  const others = Array.from({ length: 600 }, (_, n) => ({ id: 900_000 + n, user_ids: [], last_active_ts: top - 10 - n, last_obj_index: -1 }));
  run(b.db, 'UPDATE conversations SET last_active_at = ? WHERE id = ?', top - 30 * 86400, c.conv);
  tx(a.db, () => {
    for (const o of others) {
      run(a.db, 'INSERT INTO conversations (id, workspace_id, private, created_at, last_active_at) VALUES (?, ?, 1, ?, ?)', o.id, ws, o.last_active_ts, o.last_active_ts);
      putMap(a.db, ws, 'conversation', o.id, o.id, { origin: 'twist', remote_updated_at: o.last_active_ts });
    }
  });
  const listed: number[][] = [];
  const inner = engine.options.fetch!;
  engine.options.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith('/conversations/get')) return inner(input, init);
    const [limit, older] = ['limit', 'older_than_ts'].map((k) => Number(url.searchParams.get(k) ?? Infinity)) as [number, number];
    for (const k of ['limit', 'older_than_ts']) url.searchParams.delete(k);
    const all = [...others, ...await (await inner(url.toString(), init)).json() as any[]].sort((x, y) => y.last_active_ts - x.last_active_ts);
    const page = all.filter((v) => v.last_active_ts < older).slice(0, limit);
    listed.push(page.map((v) => v.id));
    return Response.json(page);
  }) as typeof fetch;
  return listed;
}

test('a quiet chat with none of its messages here gets them all, though a cycle lists only the busiest ones', async () => {
  const c = await emptyChat(false);
  c.state.hook = null;
  const listed = belowOthers(c);
  const at = now() - 40 * 86400;
  tx(c.p.b.db, () => {
    for (let i = 0; i < 700; i++) {
      run(c.p.b.db, 'INSERT INTO conversation_messages (conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?)',
        c.conv, c.p.B.workspace.id, c.p.benB.user.id, 'm' + i, at + i, i);
    }
  });
  await c.cycle(3);
  assert.ok(listed.length >= 3 && listed.every((ids) => ids.length === 500 && !ids.includes(c.conv)), 'control: no cycle listed it');
  assert.deepEqual(c.contents(), whole(700));
  assert.equal(c.history().status, 'done');
  assert.deepEqual(await c.missing(), [0, 0]);
  c.p.cleanup();
});

test("a quiet chat that can't be read just then doesn't send the conversation list back to its last activity", async () => {
  const c = await emptyChat(false);
  belowOthers(c);
  const inner = c.p.engine.options.fetch!;
  let asked = 0;
  c.p.engine.options.fetch = (async (input: any, init?: RequestInit) =>
    (String(input).includes('/conversations/getone') && ++asked === 3 ? new Response('{"error":"x"}', { status: 400 }) : inner(input, init))) as typeof fetch;
  const cursor = () => one<{ at: number }>(c.p.a.db, 'SELECT conversations_cursor AS at FROM twist_sync')!.at;
  const before = cursor();
  await c.cycle(2);
  assert.ok(asked >= 3, 'control: one answer failed');
  assert.equal(cursor(), before);
  c.p.cleanup();
});

test('a quiet chat whose messages are all deleted in Twist still settles when no cycle lists it', async () => {
  const c = await emptyChat(true);
  const listed = belowOthers(c);
  await c.cycle(3);
  assert.ok(listed.length >= 3 && listed.every((ids) => !ids.includes(c.conv)), 'control: no cycle listed it');
  assert.deepEqual([c.history().status, c.history().absent], ['done', '[[0,699]]']);
  assert.deepEqual(await c.missing(), [0, 0]);
  const asked = c.asked.length;
  c.due();
  await c.cycle(2);
  assert.equal(c.asked.length, asked, 'and is not asked for again');
  c.p.cleanup();
});

test("a chat whose messages the regular pull doesn't bring is reported and asked for less and less often", async () => {
  const c = await emptyChat(false);
  await c.cycle(6);
  assert.equal(c.asked.length, 2);
  assert.equal(c.history().status, 'waiting');
  assert.deepEqual(await c.missing(), [700, 700]);
  c.p.cleanup();
});
