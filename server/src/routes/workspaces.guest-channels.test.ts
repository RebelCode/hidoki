import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all } from '../db/db.ts';
import { world } from './threads.testkit.ts';
import { makeTestApp } from '../testing.ts';

test('an admin sees a guest\'s channels and can remove them from all of them', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const path = (uid: number) => '/workspaces/' + w.ws + '/users/' + uid + '/channels';
    const before = (await w.admin.get(path(w.ids.guest))).json.channels as { id: number; name: string; public: boolean }[];
    assert.ok(before.some((c) => c.id === w.guestRoom && c.public === false), 'the private channel they were added to is listed');

    const res = await w.admin.del(path(w.ids.guest));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.channels, []);
    assert.deepEqual(all(t.db, 'SELECT channel_id FROM channel_members WHERE user_id = ?', w.ids.guest), []);
    assert.equal((await w.guest.get('/workspaces/' + w.ws + '/channels')).json.channels.length, 0, 'the guest now sees no channels');
    assert.ok(all(t.db, 'SELECT 1 FROM channel_members WHERE user_id = ?', w.ids.bob).length > 0, 'members are untouched');
  } finally {
    t.cleanup();
  }
});

test('only an admin lists them, and only a guest is removed from every channel', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const path = (uid: number) => '/workspaces/' + w.ws + '/users/' + uid + '/channels';
    assert.equal((await w.bob.get(path(w.ids.guest))).status, 403);
    assert.equal((await w.bob.del(path(w.ids.guest))).status, 403);
    const member = await w.admin.del(path(w.ids.bob));
    assert.equal(member.status, 409);
    assert.equal(member.json.error.code, 'not_a_guest');
    assert.equal((await w.admin.get(path(999999))).status, 404);
  } finally {
    t.cleanup();
  }
});

test('a member in no channel cannot be downgraded to guest', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    t.db.prepare('DELETE FROM channel_members WHERE user_id = ?').run(w.ids.bob);
    const down = await w.admin.patch('/workspaces/' + w.ws + '/users/' + w.ids.bob, { role: 'GUEST' });
    assert.equal(down.status, 409);
    assert.equal(down.json.error.code, 'guest_needs_channel');

    t.db.prepare('INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)').run(w.guestRoom, w.ids.bob);
    assert.equal((await w.admin.patch('/workspaces/' + w.ws + '/users/' + w.ids.bob, { role: 'GUEST' })).status, 200);
  } finally {
    t.cleanup();
  }
});
