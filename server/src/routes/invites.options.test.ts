import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

async function setup() {
  const t = makeTestApp();
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const dev = (await admin.post('/workspaces/' + ws + '/channels', { name: 'Dev' })).json.channel.id as number;
  const secret = (await admin.post('/workspaces/' + ws + '/channels', { name: 'Secret', public: false })).json.channel.id as number;
  return { t, admin, ws, dev, secret };
}
const acceptWith = async (t: ReturnType<typeof makeTestApp>, link: string, name: string) => {
  const c = t.client();
  const res = await c.post('/invites/' + link.split('/invite/')[1] + '/accept', { name, password: 'correct horse' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return { c, user: res.json.user };
};

test('an invite carries the channels the person joins when they accept', async () => {
  const { t, admin, ws, dev, secret } = await setup();
  try {
    const inv = await admin.post('/workspaces/' + ws + '/invites', { email: 'g@example.com', role: 'GUEST', channelIds: [secret, dev, dev] });
    assert.equal(inv.status, 201, JSON.stringify(inv.json));
    assert.deepEqual(inv.json.invite.channelIds, [secret, dev]);
    const { user } = await acceptWith(t, inv.json.link, 'Gus');
    const joined = all<{ channel_id: number }>(t.db, 'SELECT channel_id FROM channel_members WHERE user_id = ? ORDER BY channel_id', user.id).map((r) => r.channel_id);
    const general = one<{ id: number }>(t.db, 'SELECT default_channel_id AS id FROM workspaces WHERE id = ?', ws)!.id;
    assert.deepEqual(joined, [general, dev, secret].sort((a, b) => a - b), 'the team default channel and the two picked');
  } finally {
    t.cleanup();
  }
});

test('an invite refuses a channel from another team, an unknown one and an archived one', async () => {
  const { t, admin, ws, dev } = await setup();
  try {
    const other = (await admin.post('/workspaces', { name: 'Other' })).json.workspace.id as number;
    const foreign = (await admin.get('/workspaces/' + other + '/channels')).json.channels[0].id as number;
    assert.equal((await admin.post('/workspaces/' + ws + '/invites', { email: 'a@example.com', channelIds: [foreign] })).status, 400);
    assert.equal((await admin.post('/workspaces/' + ws + '/invites', { email: 'a@example.com', channelIds: [999999] })).status, 400);
    await admin.post('/channels/' + dev + '/archive', {});
    assert.equal((await admin.post('/workspaces/' + ws + '/invites', { email: 'a@example.com', channelIds: [dev] })).status, 400);
    assert.equal(one(t.db, "SELECT 1 FROM invites WHERE email = 'a@example.com'"), undefined);
  } finally {
    t.cleanup();
  }
});

test('resending gives a pending invite a new link and a new week, and the old link stops working', async () => {
  const { t, admin, ws } = await setup();
  try {
    const inv = await admin.post('/workspaces/' + ws + '/invites', { email: 'p@example.com' });
    const oldToken = (inv.json.link as string).split('/invite/')[1]!;
    t.db.prepare('UPDATE invites SET expires_at = 5 WHERE id = ?').run(inv.json.invite.id);
    const { client: member } = await inviteUser(t, admin, ws, 'm@example.com');
    t.deps.mailer.enabled = true;
    const before = t.mails.length;
    const again = await admin.post('/invites/' + inv.json.invite.id + '/resend', {});
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.ok(again.json.invite.expiresAt > Date.now() / 1000 + 6 * 86400, 'a new week');
    assert.equal(t.mails.length, before + 1);
    assert.equal(t.mails.at(-1)!.to, 'p@example.com');
    const newToken = /\/invite\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
    assert.notEqual(newToken, oldToken);
    assert.equal((await t.client().get('/invites/' + oldToken)).status, 404);
    assert.equal((await t.client().get('/invites/' + newToken)).status, 200);

    assert.equal((await member.post('/invites/' + inv.json.invite.id + '/resend', {})).status, 403);
  } finally {
    t.cleanup();
  }
});
