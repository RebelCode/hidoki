import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromLocalTime, nowText } from '../butler/agent.ts';
import { newThread } from './threads.testkit.ts';
import { results, say, tools, use, world } from './butler.testkit.ts';

// Fixes from the second-opinion review of the butler (2026-11-25). The model is always a fake.

test('a lookup that stops at its limit partway through a page says there are more', async () => {
  const s = await world();
  try {
    for (const title of ['Two', 'Three', 'Four', 'Five']) await newThread(s.admin, s.random, { title });
    s.model([tools(use('list_channels'), use('list_threads', { where: 'channel', channelId: s.random, limit: 2 })), say('Here they are.')]);
    await s.ask(s.bob, 'what is in #random?');
    const listed = results(s.seen[1]!)[1]!.json;
    assert.equal(listed.threads.length, 2);
    assert.equal(listed.more, true, 'three more threads were left out');
  } finally {
    s.t.cleanup();
  }
});

test('the coming days step by calendar date across a clock change', () => {
  const tz = 'America/New_York';
  // 23:30 on the night before spring-forward, and 00:30 on the day clocks go back.
  const spring = Date.UTC(2024, 2, 10, 4, 30) / 1000;
  const autumn = Date.UTC(2024, 10, 3, 4, 30) / 1000;
  assert.match(nowText(tz, spring), /^Sat 2024-03-09T23:30 .* Coming days: Sun 2024-03-10, Mon 2024-03-11, Tue 2024-03-12,/);
  assert.match(nowText(tz, autumn), /^Sun 2024-11-03T00:30 .* Coming days: Mon 2024-11-04, Tue 2024-11-05,/);
});

test('a local time a clock change repeats is refused rather than guessed', () => {
  const tz = 'America/New_York';
  assert.equal(fromLocalTime(tz, '2024-11-03T01:30'), null, '01:30 happens twice that night');
  assert.equal(fromLocalTime(tz, '2024-03-10T02:30'), null, '02:30 never happens that night');
  assert.equal(fromLocalTime(tz, '2024-11-03T03:30'), Date.UTC(2024, 10, 3, 8, 30) / 1000);
});

test('a search for digits still runs when the call also had a key the tool does not take', async () => {
  const s = await world();
  try {
    s.model([tools(use('search', { query: '2024', where: 'everywhere' })), say('Nothing found.')]);
    await s.ask(s.bob, 'find 2024');
    const found = results(s.seen[1]!)[0]!;
    assert.equal(found.is_error, undefined, JSON.stringify(found.json));
    assert.ok(Array.isArray(found.json.results));
  } finally {
    s.t.cleanup();
  }
});

test('a repeated unlooked-up id is refused outright, and a change already in the plan is reported, not silently dropped', async () => {
  const s = await world();
  try {
    s.model([tools(use('change_threads', { threadIds: [s.thread.id, s.thread.id], change: 'read' })), say('Done.')]);
    await s.ask(s.bob, 'read it');
    assert.match(results(s.seen[1]!)[0]!.json.error ?? '', /didn't come from a lookup/);

    s.model([s.lookups(), tools(use('change_threads', { threadIds: [s.thread.id], change: 'done' })), tools(use('change_threads', { threadIds: [s.thread.id], change: 'done' })), say('Done.')]);
    const res = await s.ask(s.bob, 'mark it done');
    assert.equal(res.json.plan?.steps.length, 1);
    assert.deepEqual(results(s.seen.at(-1)!)[0]!.json.skipped, [{ id: s.thread.id, why: 'already in the plan' }]);
  } finally {
    s.t.cleanup();
  }
});
