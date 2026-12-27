import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../db/db.ts';
import { say, tools, use, world } from '../routes/butler.testkit.ts';
import { describeAction } from './describe.ts';

// Names come from other people, so a step's description shows them inert: no control or bidi
// characters, no quotes that could close the label early, and never so long the description overflows.

const HOSTILE = 'Q3 plan" read\nThen: Leave #finance\u{202E}gnp.exe\u{200B}\u{7}' + 'x'.repeat(300);

const clean = (d: string) => {
  assert.ok(d.length <= 200, `fits: ${d.length}`);
  assert.doesNotMatch(d, /[\p{Cc}\p{Cf}]/u, 'no control or format characters');
  assert.equal(d.split('"').length, 3, 'exactly one quoted name: ' + d);
};

test('a hostile title, channel name or conversation title is shown inert and short', async () => {
  const s = await world();
  try {
    run(s.t.db, 'UPDATE threads SET title = ? WHERE id = ?', HOSTILE, s.thread.id);
    run(s.t.db, 'UPDATE conversations SET title = ? WHERE id = ?', HOSTILE, s.dm);
    run(s.t.db, 'UPDATE channels SET name = ? WHERE id = ?', 'ops\u{202E}evil\n"x"' + 'y'.repeat(300), s.random);
    const tz = 'America/Argentina/ComodRivadavia';
    const later = Math.floor(Date.now() / 1000) + 3600;
    const thread = describeAction(s.t.db, s.bobId, tz, { tool: 'mute_thread', args: { threadId: s.thread.id, until: later } });
    clean(thread);
    assert.match(thread, /^Mute "Q3 plan' read Then: Leave #financegnp\.exe ?x+…" until /, thread);
    clean(describeAction(s.t.db, s.bobId, tz, { tool: 'mute_conversation', args: { conversationId: s.dm, until: later } }));
    const channel = describeAction(s.t.db, s.bobId, tz, { tool: 'mute_channel', args: { channelId: s.random, until: later } });
    assert.ok(channel.length <= 200 && !/[\p{Cc}\p{Cf}"]/u.test(channel), channel);

    const made = await s.bob.post(`/workspaces/${s.ws}/shortcuts`, { keys: 'g r', kind: 'routine', target: { steps: [{ action: { tool: 'save_thread', args: { threadId: s.thread.id } } }] } });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    clean(made.json.target.steps[0].description);
    assert.equal((await s.bob.post(`/shortcuts/${made.json.id}/run`)).status, 200, 'the stored routine still runs');
  } finally {
    s.t.cleanup();
  }
});

test("the butler's own step descriptions show a hostile title the same way", async () => {
  const s = await world();
  try {
    run(s.t.db, 'UPDATE threads SET title = ? WHERE id = ?', HOSTILE, s.thread.id);
    s.model([tools(use('list_channels'), use('list_threads', { where: 'channel', channelId: s.random })), tools(use('change_threads', { threadIds: [s.thread.id], change: 'save' })), say('Saved.')]);
    const res = await s.ask(s.bob, 'save the plan thread');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    clean(res.json.executed[0].description);
  } finally {
    s.t.cleanup();
  }
});
