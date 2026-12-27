import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all } from '../../db/db.ts';
import { findShort } from './history-store.ts';
import { count, syncedChat } from './history.testkit.ts';

// Runs something while noting what the rest of the server could see each time it got a turn.
async function watching<T>(work: () => Promise<T> | T, look: () => number): Promise<number[]> {
  const seen: number[] = [];
  let on = true;
  const turn = () => {
    if (!on) return;
    seen.push(look());
    setImmediate(turn);
  };
  setImmediate(turn);
  await work();
  on = false;
  return seen;
}

test('looking for holes gives the server a turn between small parts of a long chat', async () => {
  const c = await syncedChat(12_000);
  c.lose(500, 509);
  const seen = await watching(() => findShort(c.db, c.p.ws), () => 1);
  assert.ok(seen.length >= 5, 'turns: ' + seen.length);
  assert.equal(c.history().missing, 10);
  assert.equal(c.history().status, 'open');
  c.p.cleanup();
});

test('old posts are written a few at a time, and a chat is never seen half renumbered', async () => {
  const c = await syncedChat(1200);
  c.lose(300, 899);
  const id = c.local();
  const kept = all<{ id: number }>(c.db, 'SELECT id FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', id).map((r) => r.id);
  const known = new Set(kept);
  let bad = '';
  const seen = await watching(() => c.cycle(4), () => {
    const rows = all<{ id: number; content: string; pos: number }>(c.db, 'SELECT id, content, obj_index AS pos FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', id);
    if (rows.some((r) => r.pos < 0) || rows.some((r, i) => i > 0 && Number(r.content.slice(1)) <= Number(rows[i - 1]!.content.slice(1)))) bad = 'out of order with ' + rows.length;
    if (rows.filter((r) => known.has(r.id)).some((r, i) => r.id !== kept[i])) bad = 'a message that was here moved past another';
    const last = count(c.db, 'SELECT last_obj_index AS n FROM conversations WHERE id = ?', id);
    if (last !== rows.at(-1)!.pos) bad = 'last position ' + last + ' is not ' + rows.at(-1)!.pos;
    const read = count(c.db, 'SELECT last_read_obj_index AS n FROM conversation_users WHERE conversation_id = ? AND user_id = ?', id, c.p.benA.user.id);
    if (read !== last) bad = 'read up to ' + read + ' of ' + last;
    return rows.length;
  });
  assert.equal(bad, '');
  assert.equal(c.contents().length, 1200);
  const sizes = [...new Set(seen)];
  assert.ok(sizes.length > 50, 'control: the writing was watched, in ' + sizes.length + ' parts');
  const steps = sizes.slice(1).map((n, i) => n - sizes[i]!);
  assert.ok(Math.max(...steps) <= 10, 'written at once: ' + Math.max(...steps));
  c.p.cleanup();
});

test('a repair stopped between two writes carries on without moving anything twice', async () => {
  const c = await syncedChat(900);
  c.lose(100, 499);
  const id = c.local();
  // The disk refuses one of the writes.
  c.db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON conversation_messages WHEN NEW.content = 'm250' BEGIN SELECT RAISE(ABORT, 'stopped'); END");
  await c.cycle(2);
  const part = c.contents().length;
  assert.ok(part > 500 && part < 900, 'part of it is here: ' + part);
  assert.equal(c.history().renumbered, 1);
  c.db.exec('DROP TRIGGER stop');
  c.due();
  await c.cycle(4);
  assert.deepEqual(c.contents(), Array.from({ length: 900 }, (_, i) => 'm' + i));
  assert.equal(c.history().renumbered, 1);
  assert.deepEqual(all<{ p: number }>(c.db, 'SELECT obj_index AS p FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', id).map((r) => r.p), Array.from({ length: 900 }, (_, i) => i));
  c.p.cleanup();
});
