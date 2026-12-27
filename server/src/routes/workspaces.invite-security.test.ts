import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

async function setup() {
  const t = makeTestApp();
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const member = await inviteUser(t, admin, ws, 'member@example.com', 'USER');
  const guest = await inviteUser(t, admin, ws, 'guest@example.com', 'GUEST');
  const invite = (c: typeof member.client, email: string, role?: string) => c.post('/workspaces/' + ws + '/invites', { email, ...(role ? { role } : {}) });
  return { t, admin, ws, member: member.client, guest: guest.client, invite };
}

test('members cannot invite until an admin allows it; then members and guests, never admins; guests never invite', async () => {
  const { t, admin, ws, member, guest, invite } = await setup();
  try {
    assert.equal((await admin.get('/workspaces/' + ws)).json.workspace.preventInviting, true);
    assert.equal((await invite(member, 'a@example.com')).status, 403, 'admin-only by default, as before');
    assert.equal((await admin.patch('/workspaces/' + ws, { preventInviting: false })).json.workspace.preventInviting, false);
    assert.equal((await invite(member, 'a@example.com')).status, 201);
    assert.equal((await invite(member, 'g@example.com', 'GUEST')).status, 201);
    assert.equal((await invite(member, 'boss@example.com', 'ADMIN')).status, 403);
    assert.equal((await invite(guest, 'x@example.com')).status, 403);
    assert.equal((await member.get('/workspaces/' + ws + '/invites')).status, 403, 'only admins see the pending list');
  } finally {
    t.cleanup();
  }
});

test('Prevent members from inviting others, and from inviting guests, bind members but not admins', async () => {
  const { t, admin, ws, member, invite } = await setup();
  try {
    assert.equal((await member.patch('/workspaces/' + ws, { preventInviting: false })).status, 403, 'a member cannot change the rule');

    assert.equal((await admin.patch('/workspaces/' + ws, { preventInviting: false })).status, 200);
    assert.equal((await admin.patch('/workspaces/' + ws, { preventGuests: true })).json.workspace.preventGuests, true);
    assert.equal((await invite(member, 'g@example.com', 'GUEST')).status, 403);
    assert.equal((await invite(member, 'm@example.com')).status, 201, 'members can still invite members');
    assert.equal((await invite(admin, 'g2@example.com', 'GUEST')).status, 201, 'admins can still invite guests');

    assert.equal((await admin.patch('/workspaces/' + ws, { preventInviting: true })).json.workspace.preventInviting, true);
    assert.equal((await invite(member, 'n@example.com')).status, 403);
    assert.equal((await invite(admin, 'n@example.com')).status, 201);
  } finally {
    t.cleanup();
  }
});
