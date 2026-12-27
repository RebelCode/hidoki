import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { inDnd } from '../services/dnd.ts';
import { notifyUsers } from '../services/notify.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('inDnd reads the window and days off in the person\'s timezone, overnight windows included', () => {
  const night = { daily: { start: '22:00', end: '07:00' }, offDays: [] };
  const lunch = { daily: { start: '12:00', end: '13:00' }, offDays: [] };
  const weekend = { daily: null, offDays: [0, 6] };
  // 2026-11-25 is a Wednesday.
  assert.equal(inDnd(night, 'UTC', new Date('2026-11-25T23:30:00Z')), true);
  assert.equal(inDnd(night, 'UTC', new Date('2026-11-25T06:59:00Z')), true);
  assert.equal(inDnd(night, 'UTC', new Date('2026-11-25T07:00:00Z')), false, 'the end minute is outside');
  assert.equal(inDnd(night, 'UTC', new Date('2026-11-25T12:00:00Z')), false);
  assert.equal(inDnd(lunch, 'UTC', new Date('2026-11-25T12:30:00Z')), true);
  assert.equal(inDnd(lunch, 'UTC', new Date('2026-11-25T13:00:00Z')), false);
  assert.equal(inDnd(lunch, 'America/New_York', new Date('2026-11-25T12:30:00Z')), false, '07:30 in New York');
  assert.equal(inDnd(lunch, 'America/New_York', new Date('2026-11-25T17:30:00Z')), true, '12:30 in New York');
  assert.equal(inDnd(weekend, 'UTC', new Date('2026-11-25T12:00:00Z')), false);
  assert.equal(inDnd(weekend, 'UTC', new Date('2026-11-28T12:00:00Z')), true, 'Saturday');
  assert.equal(inDnd(weekend, 'Pacific/Kiritimati', new Date('2026-11-27T12:00:00Z')), true, 'already Saturday at UTC+14');
  assert.equal(inDnd(weekend, 'Not/AZone', new Date('2026-11-28T12:00:00Z')), true, 'a bad timezone falls back to UTC');
});

test('the dnd endpoints validate, set, expose only to the owner, audit and clear the schedule', async () => {
  const w = await world(t);
  assert.equal((await w.bob.get('/auth/me')).json.user.dnd, null);
  for (const bad of [
    { daily: { start: '9:00', end: '17:00' }, offDays: [] },
    { daily: { start: '09:00', end: '09:00' }, offDays: [] },
    { daily: null, offDays: [] },
    { daily: null, offDays: [7] },
    { offDays: [1] },
  ]) assert.equal((await w.bob.put('/me/dnd', bad)).status, 400, JSON.stringify(bad));
  assert.equal((await t.client().put('/me/dnd', { daily: null, offDays: [0] })).status, 401);

  const set = await w.bob.put('/me/dnd', { daily: { start: '22:00', end: '07:00' }, offDays: [6, 0, 6] });
  assert.equal(set.status, 200);
  assert.deepEqual(set.json.user.dnd, { daily: { start: '22:00', end: '07:00' }, offDays: [0, 6] });
  assert.deepEqual((await w.bob.get('/auth/me')).json.user.dnd, set.json.user.dnd);
  assert.equal((await w.cara.get('/auth/me')).json.user.dnd, null);
  const colleagues = await w.cara.get(`/workspaces/${w.ws}/users`);
  assert.equal(JSON.stringify(colleagues.json).includes('offDays'), false, 'colleagues are not told');
  assert.equal(colleagues.status, 200);
  const listed = colleagues.json.users as Record<string, unknown>[];
  assert.ok(listed.some((u) => u.id === w.ids.bob), 'Bob is in the list');
  for (const u of listed) assert.equal('dnd' in u, false, `user ${u.id} carries no dnd field`);
  const audit = t.db.prepare("SELECT operation_id, target_type, target_id FROM audit_log WHERE operation_id IN ('setDoNotDisturb', 'clearDoNotDisturb')").all();
  assert.deepEqual(audit.map((r: any) => [r.operation_id, r.target_type, r.target_id]), [['setDoNotDisturb', 'user', w.ids.bob]]);

  assert.equal((await w.bob.del('/me/dnd')).json.user.dnd, null);
  assert.equal((await w.bob.get('/auth/me')).json.user.dnd, null);
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM audit_log WHERE operation_id = 'clearDoNotDisturb'").get()!.n, 1);
});

test('push fan-out skips people inside their schedule, mentions included, and delivers outside it', async (tc) => {
  const w = await world(t);
  // Held still, so midnight can't fall between reading the weekday and the fan-out.
  tc.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const base = { workspaceId: w.ws, userIds: [w.ids.bob, w.ids.cara], title: 'T', body: 'B', url: 'http://localhost:8080/x' };
  const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);
  const today = new Date().getUTCDay();
  t.db.prepare("UPDATE users SET timezone = 'UTC' WHERE id = ?").run(w.ids.bob);

  await w.bob.put('/me/dnd', { daily: null, offDays: [today] });
  assert.deepEqual(await notifyUsers(t.deps, { ...base, kind: 'message' }), [w.ids.cara]);
  assert.deepEqual(await notifyUsers(t.deps, { ...base, kind: 'mention' }), [w.ids.cara]);

  await w.bob.put('/me/dnd', { daily: null, offDays: [(today + 3) % 7] });
  assert.deepEqual(sorted(await notifyUsers(t.deps, { ...base, kind: 'message' })), sorted([w.ids.bob, w.ids.cara]), 'control: a different day off delivers');
});
