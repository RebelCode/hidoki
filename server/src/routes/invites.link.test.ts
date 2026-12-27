import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one, tx } from '../db/db.ts';
import { hashPassword } from '../auth/crypto.ts';
import { insertUser } from '../services/users.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

const tokenOf = (link: string) => link.split('/join/')[1]!;

async function setup() {
  const t = makeTestApp();
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const member = await inviteUser(t, admin, ws, 'member@example.com', 'USER');
  const guest = await inviteUser(t, admin, ws, 'guest@example.com', 'GUEST');
  return { t, admin, ws, member: member.client, guest: guest.client };
}

test('an admin reads and resets the team link; the old link stops working', async () => {
  const { t, admin, ws } = await setup();
  try {
    const first = (await admin.get('/workspaces/' + ws + '/invite-link')).json.link as string;
    assert.match(first, /\/join\/\S{20,}$/);
    assert.equal((await t.client().get('/join/' + tokenOf(first))).json.workspace.id, ws);

    const reset = await admin.post('/workspaces/' + ws + '/invite-link/reset', {});
    assert.equal(reset.status, 200);
    assert.notEqual(reset.json.link, first);
    assert.equal((await admin.get('/workspaces/' + ws + '/invite-link')).json.link, reset.json.link);
    assert.equal((await t.client().get('/join/' + tokenOf(first))).status, 404, 'the old link is dead');
    assert.equal((await t.client().get('/join/' + tokenOf(reset.json.link))).status, 200);
  } finally {
    t.cleanup();
  }
});

test('members see the link while the team lets them invite, and never reset it; guests never see it', async () => {
  const { t, admin, ws, member, guest } = await setup();
  try {
    assert.equal((await member.get('/workspaces/' + ws + '/invite-link')).status, 403, 'hidden while members cannot invite');
    await admin.patch('/workspaces/' + ws, { preventInviting: false });
    assert.equal((await member.get('/workspaces/' + ws + '/invite-link')).status, 200);
    assert.equal((await member.post('/workspaces/' + ws + '/invite-link/reset', {})).status, 403);
    assert.equal((await guest.get('/workspaces/' + ws + '/invite-link')).status, 403);
  } finally {
    t.cleanup();
  }
});

test('signed in, the link adds you as a member once and never demotes an admin', async () => {
  const { t, admin, ws } = await setup();
  try {
    const link = (await admin.get('/workspaces/' + ws + '/invite-link')).json.link as string;
    const outsider = await makeOutsider(t, 'out@example.com');
    const joined = await outsider.post('/join/' + tokenOf(link) + '/accept', {});
    assert.equal(joined.status, 200, JSON.stringify(joined.json));
    assert.equal(joined.json.joined, true);
    assert.equal(joined.json.workspace.role, 'USER');
    assert.equal(one<{ role: string }>(t.db, "SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = (SELECT id FROM users WHERE email = 'out@example.com')", ws)!.role, 'USER');
    assert.equal((await outsider.post('/join/' + tokenOf(link) + '/accept', {})).json.joined, false, 'a second visit changes nothing');

    const again = await admin.post('/join/' + tokenOf(link) + '/accept', {});
    assert.equal(again.json.workspace.role, 'ADMIN', 'an admin opening the link stays an admin');
    assert.equal((await outsider.post('/join/not-a-link/accept', {})).status, 404);
  } finally {
    t.cleanup();
  }
});

test('without an account, the link sends an email invite and answers the same for everyone', async () => {
  const { t, admin, ws } = await setup();
  try {
    const link = (await admin.get('/workspaces/' + ws + '/invite-link')).json.link as string;
    const anon = () => t.client();
    assert.equal((await anon().post('/join/' + tokenOf(link) + '/request', { email: 'new@example.com' })).json.error.code, 'invite_unavailable');
    t.deps.mailer.enabled = true;
    const before = t.mails.length;
    assert.equal((await anon().post('/join/' + tokenOf(link) + '/request', { email: 'new@example.com' })).status, 202);
    assert.equal(t.mails.length, before + 1);
    assert.equal(t.mails.at(-1)!.to, 'new@example.com');
    assert.match(t.mails.at(-1)!.text, /\/invite\/\S+/);
    assert.equal(one<{ role: string }>(t.db, "SELECT role FROM invites WHERE email = 'new@example.com'")!.role, 'USER');

    // A person already in the team gets the same answer and no mail.
    assert.equal((await anon().post('/join/' + tokenOf(link) + '/request', { email: 'member@example.com' })).status, 202);
    assert.equal(t.mails.length, before + 1);
    assert.equal((await anon().post('/join/nope/request', { email: 'x@example.com' })).status, 404);
  } finally {
    t.cleanup();
  }
});

// A signed-in account that belongs to no team yet.
async function makeOutsider(t: ReturnType<typeof makeTestApp>, email: string) {
  const passwordHash = await hashPassword('correct horse');
  tx(t.db, () => insertUser(t.db, { email, name: 'Out Sider', passwordHash }));
  const client = t.client();
  const res = await client.post('/auth/login', { email, password: 'correct horse' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return client;
}
