import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { undoFor } from '../butler/actions.ts';
import { capture, world } from '../routes/threads.testkit.ts';
import { sweepReminders } from './saved-items.ts';

// Undo of Done on a thread a reminder brought back.

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  const make = async (fired: boolean) => {
    const id = (await w.bob.post(`/channels/${w.pub}/threads`, { title: 'Launch plan', content: 'Shipping Friday' })).json.thread.id as number;
    if (fired) {
      assert.equal((await w.admin.put(`/saved-items/thread/${id}`, { remindAt: now() + 3600 })).status, 200);
      run(t.db, 'UPDATE saved_items SET remind_at = ? WHERE target_id = ?', now() - 1, id);
      assert.equal(sweepReminders(t.deps), 1);
    }
    return id;
  };
  const row = async (id: number, filter = 'active') => ((await w.admin.get(`/workspaces/${w.ws}/inbox?filter=${filter}`)).json.threads as any[]).find((x) => x.id === id);
  const act = async (id: number, action: string, body?: unknown) => assert.equal((await w.admin.post(`/threads/${id}/${action}`, body)).status, 200);
  const bulk = async (body: unknown) => assert.equal((await w.admin.post(`/workspaces/${w.ws}/inbox/bulk`, body)).status, 200);
  return { t, w, events, make, row, act, bulk };
}

test('Undo of Done brings back the Reminder label and reason, one thread and several, and nothing fires again', async () => {
  const s = await setup();
  try {
    const [a, b, plain] = [await s.make(true), await s.make(true), await s.make(false)];
    const had = async (id: number) => (await s.row(id)).reminderAt as number;
    const [ra, rb] = [await had(a), await had(b)];
    assert.ok(ra > 0 && rb > 0);
    await new Promise((r) => setTimeout(r, 30));
    s.events.clear();

    await s.act(a, 'done');
    assert.equal((await s.row(a, 'done')).reminderAt, null);
    await s.act(a, 'undone', { reminderAt: ra });
    const back = await s.row(a);
    assert.deepEqual([back.done, back.reminderAt, back.triage.reason, back.triage.bucket], [false, ra, 'reminder', 'needs_you']);

    await s.bulk({ threadIds: [a, b, plain], action: 'done' });
    assert.deepEqual([(await s.row(a, 'done')).reminderAt, (await s.row(b, 'done')).reminderAt], [null, null]);
    await s.bulk({ threadIds: [a, b, plain], action: 'undone', reminders: [{ threadId: a, reminderAt: ra }, { threadId: b, reminderAt: rb }, { threadId: plain, reminderAt: ra }] });
    assert.deepEqual([(await s.row(a)).triage.reason, (await s.row(b)).triage.reason], ['reminder', 'reminder']);
    assert.deepEqual([(await s.row(a)).reminderAt, (await s.row(b)).reminderAt], [ra, rb]);
    assert.equal((await s.row(plain)).reminderAt, null, 'a thread with no fired reminder gets no label');

    assert.equal(sweepReminders(s.t.deps, now() + 86_400), 0, 'the reminder does not fire again');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(s.events.sent.filter((e) => e.event.type === 'notification').length, 0, 'and pushes nothing');
  } finally {
    s.t.cleanup();
  }
});

test("a thread marked not done without Undo, or after its item was completed, stays without the label", async () => {
  const s = await setup();
  try {
    const [a, b, c] = [await s.make(true), await s.make(true), await s.make(true)];
    const had = (await s.row(a)).reminderAt as number;
    // As the released apps send it: no body, and a bulk call with just the threads and the action.
    await s.act(a, 'done');
    await s.act(a, 'undone', undefined);
    await s.bulk({ threadIds: [b], action: 'done' });
    await s.bulk({ threadIds: [b], action: 'undone' });
    for (const id of [a, b]) assert.deepEqual([(await s.row(id)).done, (await s.row(id)).reminderAt], [false, null]);
    const raw = await s.t.app.request(`/api/v1/threads/${a}/undone`, { method: 'POST', headers: { cookie: s.w.admin.cookie!, 'x-requested-with': 'hidoki' } });
    assert.equal(raw.status, 200, 'a call with no body at all works');

    await s.act(c, 'done');
    assert.equal((await s.w.admin.put(`/saved-items/thread/${c}`, { state: 'completed' })).status, 200);
    await s.act(c, 'undone', { reminderAt: had });
    assert.equal((await s.row(c)).reminderAt, null);
  } finally {
    s.t.cleanup();
  }
});

test('Mark all done clears the label too, and the assistant can undo its own Done', async () => {
  const s = await setup();
  try {
    const id = await s.make(true);
    const had = (await s.row(id)).reminderAt as number;
    const dispatch = async (c: { method: string; path: string; body?: unknown }) => {
      const r = await s.w.admin.req(c.method, c.path, c.body);
      return { status: r.status, body: r.json.thread ?? r.json };
    };
    assert.deepEqual(await undoFor(dispatch as never, { tool: 'mark_thread_done', args: { threadId: id } }), { tool: 'mark_thread_not_done', args: { threadId: id, reminderAt: had } });
    assert.equal((await s.w.admin.post(`/workspaces/${s.w.ws}/inbox/mark-all-done`)).status, 200);
    assert.equal(one<{ r: number | null }>(s.t.db, 'SELECT reminder_at AS r FROM thread_user_state WHERE thread_id = ? AND user_id = ?', id, s.w.ids.admin)!.r, null);
    await s.act(id, 'undone');
    assert.equal((await s.row(id)).reminderAt, null);
  } finally {
    s.t.cleanup();
  }
});