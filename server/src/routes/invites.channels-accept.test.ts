import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { all, run } from '../db/db.ts';
import { world } from './threads.testkit.ts';
import { makeTestApp } from '../testing.ts';

// The channels saved on an invite are the inviter's to give. At accept the guest joins only those the
// inviter can still see, and none once the inviter has left the team.

let t: ReturnType<typeof makeTestApp> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

async function setup() {
  t = makeTestApp();
  const w = await world(t);
  assert.equal((await w.admin.req('PATCH', `/workspaces/${w.ws}`, { preventInviting: false })).status, 200);
  // bob, a member, is in both Dev (public) and Secret (private).
  const inv = await w.bob.post(`/workspaces/${w.ws}/invites`, { email: 'g@example.com', role: 'GUEST', channelIds: [w.pub, w.priv] });
  assert.equal(inv.status, 201, JSON.stringify(inv.json));
  const token = (inv.json.link as string).split('/invite/')[1]!;
  const post = () => t!.client().post('/invites/' + token + '/accept', { name: 'Gee', password: 'a long password' });
  const accept = async () => {
    const res = await post();
    assert.equal(res.status, 200, JSON.stringify(res.json));
    // Only the invite's own channels: everyone also lands in the team's default channel.
    return all<{ channel_id: number }>(t!.db, 'SELECT channel_id FROM channel_members WHERE user_id = ? ORDER BY channel_id', res.json.user.id)
      .map((r) => r.channel_id).filter((id) => id === w.pub || id === w.priv);
  };
  return { w, accept, post };
}

test("a guest joins only the invite's channels the inviter can still see", async () => {
  const { w, accept } = await setup();
  run(t!.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', w.priv, w.ids.bob);
  assert.deepEqual(await accept(), [w.pub]);
});

test('a guest joins nothing once the inviter was removed: their invites go with them', async () => {
  const { w, post } = await setup();
  assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.bob}`)).status, 200);
  assert.equal((await post()).status, 404);
  assert.equal(all(t!.db, "SELECT 1 FROM users WHERE email = 'g@example.com'").length, 0);
});

test('control: with nothing changed, the guest joins both', async () => {
  const { w, accept } = await setup();
  assert.deepEqual(await accept(), [w.pub, w.priv].sort((a, b) => a - b));
});
