import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashToken } from '../auth/crypto.ts';
import { now, one, run } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

const tokenOf = (link: string) => link.split('/join/')[1]!;
const row = (t: ReturnType<typeof makeTestApp>, ws: number, uid: number) =>
  one<{ role: string; removed: number }>(t.db, 'SELECT role, removed FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws, uid);

async function setup() {
  const t = makeTestApp();
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const link = (await admin.get('/workspaces/' + ws + '/invite-link')).json.link as string;
  return { t, admin, ws, link };
}

test('a guest who leaves the team cannot come back through the team link as a member', async () => {
  const { t, admin, ws, link } = await setup();
  try {
    const guest = await inviteUser(t, admin, ws, 'guest@example.com', 'GUEST');
    const id = guest.user.id as number;
    const asGuest = await guest.client.post('/join/' + tokenOf(link) + '/accept', {});
    assert.equal(asGuest.json.joined, false, 'control: a current guest is left alone');
    assert.equal(asGuest.json.workspace.role, 'GUEST');

    assert.equal((await guest.client.del('/workspaces/' + ws + '/users/' + id)).status, 200);
    const back = await guest.client.post('/join/' + tokenOf(link) + '/accept', {});
    assert.equal(back.status, 403, JSON.stringify(back.json));
    assert.equal(back.json.error.code, 'rejoin_needs_invite');
    assert.deepEqual({ ...row(t, ws, id)! }, { role: 'GUEST', removed: 1 });
  } finally {
    t.cleanup();
  }
});

test('a member an admin removes cannot rejoin through the link, and the link changes with the removal', async () => {
  const { t, admin, ws, link } = await setup();
  try {
    const member = await inviteUser(t, admin, ws, 'member@example.com', 'USER');
    const id = member.user.id as number;
    assert.equal((await admin.del('/workspaces/' + ws + '/users/' + id)).status, 200);
    const fresh = (await admin.get('/workspaces/' + ws + '/invite-link')).json.link as string;
    assert.notEqual(fresh, link, 'removing someone resets the team link');

    const viaNew = await member.client.post('/join/' + tokenOf(fresh) + '/accept', {});
    assert.equal(viaNew.status, 403);
    assert.equal(viaNew.json.error.code, 'rejoin_needs_invite');
    assert.equal(row(t, ws, id)!.removed, 1);

    // An admin's email invite still brings them back.
    const inv = await admin.post('/workspaces/' + ws + '/invites', { email: 'member@example.com', role: 'USER' });
    const token = (inv.json.link as string).split('/invite/')[1]!;
    assert.equal((await member.client.post('/invites/' + token + '/accept', {})).status, 200);
    assert.equal(row(t, ws, id)!.removed, 0);
  } finally {
    t.cleanup();
  }
});

test('the email request through the team link is no way back either', async () => {
  const { t, admin, ws, link } = await setup();
  try {
    const guest = await inviteUser(t, admin, ws, 'guest@example.com', 'GUEST');
    const id = guest.user.id as number;
    t.deps.mailer.enabled = true;
    // An invite asked for while still in the team, kept for later.
    run(t.db, "INSERT INTO invites (id, workspace_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (9001, ?, 'guest@example.com', 'USER', ?, NULL, ?, ?)",
      ws, hashToken('kept-link-token'), now(), now() + 3600);
    assert.equal((await guest.client.del('/workspaces/' + ws + '/users/' + id)).status, 200);

    const before = t.mails.length;
    const asked = await t.client().post('/join/' + tokenOf(link) + '/request', { email: 'guest@example.com' });
    assert.equal(asked.status, 202);
    assert.equal(t.mails.length, before, 'no invite mailed to someone who left');

    const used = await guest.client.post('/invites/kept-link-token/accept', {});
    assert.equal(used.status, 403, JSON.stringify(used.json));
    assert.equal(used.json.error.code, 'rejoin_needs_invite');
    assert.deepEqual({ ...row(t, ws, id)! }, { role: 'GUEST', removed: 1 });
  } finally {
    t.cleanup();
  }
});

test('leaving the team yourself keeps the team link as it was', async () => {
  const { t, admin, ws, link } = await setup();
  try {
    const member = await inviteUser(t, admin, ws, 'member@example.com', 'USER');
    assert.equal((await member.client.del('/workspaces/' + ws + '/users/' + member.user.id)).status, 200);
    assert.equal((await admin.get('/workspaces/' + ws + '/invite-link')).json.link, link);
  } finally {
    t.cleanup();
  }
});
