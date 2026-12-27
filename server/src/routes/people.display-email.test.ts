import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSession } from '../auth/sessions.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

// Display email off keeps the address to the person and the team's admins, in the API and in live
// events, not only in the web app's profile card.

const socket = () => {
  const msgs: any[] = [];
  const fake = { readyState: 1, OPEN: 1, bufferedAmount: 0, send: (p: string) => msgs.push(JSON.parse(p)), close() {}, terminate() {}, on() {}, ping() {} };
  return { msgs, conn: { ws: fake, userId: null, credential: null, alive: true } as any };
};

async function setup() {
  const t = makeTestApp();
  const { admin, user, workspace, token } = await setupAdmin(t);
  const ws = workspace.id as number;
  const bo = await inviteUser(t, admin, ws, 'bo@example.com', 'USER');
  const cara = await inviteUser(t, admin, ws, 'cara@example.com', 'USER');
  const emailOf = async (viewer: typeof admin, id: number) =>
    ((await viewer.get('/workspaces/' + ws + '/users')).json.users as { id: number; email?: string }[]).find((u) => u.id === id)?.email;
  return { t, admin, adminId: user.id as number, adminToken: token, ws, bo, cara, emailOf };
}

test('the people list shows a hidden email only to its owner and admins, and to members once displayed', async () => {
  const s = await setup();
  try {
    const bo = s.bo.user.id as number;
    assert.equal(await s.emailOf(s.bo.client, bo), 'bo@example.com', 'your own email');
    assert.equal(await s.emailOf(s.admin, bo), 'bo@example.com', 'an admin sees it');
    assert.equal(await s.emailOf(s.cara.client, bo), undefined, 'a member does not while it is hidden');
    assert.equal(await s.emailOf(s.cara.client, s.adminId), undefined, 'an admin\'s hidden email too');

    assert.equal((await s.bo.client.patch('/me', { displayEmail: true })).status, 200);
    assert.equal(await s.emailOf(s.cara.client, bo), 'bo@example.com', 'displayed, members see it');
  } finally {
    s.t.cleanup();
  }
});

test('live user events carry a hidden email only to the person and admins', async () => {
  const s = await setup();
  try {
    const sock = (token: string) => {
      const x = socket();
      s.t.deps.hub.onMessage(x.conn, { type: 'auth', token });
      assert.ok(x.conn.userId, 'the socket signed in');
      return x;
    };
    const admin = sock(s.adminToken);
    const cara = sock(createSession(s.t.db, s.cara.user.id as number, 'test', s.t.config.sessionLifetime));

    await s.bo.client.patch('/me', { about: 'Docs' });
    await new Promise((r) => setTimeout(r, 50));
    const updated = (msgs: any[]) => msgs.find((m) => m.type === 'user.updated' && m.data.id === s.bo.user.id);
    assert.equal(updated(admin.msgs)?.data.email, 'bo@example.com', 'control: the admin gets the email');
    assert.equal(updated(cara.msgs)?.data.about, 'Docs', 'cara still gets the change');
    assert.equal(updated(cara.msgs)?.data.email, undefined);

    await inviteUser(s.t, s.admin, s.ws, 'cy@example.com');
    await new Promise((r) => setTimeout(r, 50));
    const joined = (msgs: any[]) => msgs.find((m) => m.type === 'workspace.users_updated' && m.data.user?.name === 'cy');
    assert.equal(joined(admin.msgs)?.data.user.email, 'cy@example.com');
    assert.equal(joined(cara.msgs)?.data.user.name, 'cy', 'cara hears who joined');
    assert.equal(joined(cara.msgs)?.data.user.email, undefined);
  } finally {
    s.t.cleanup();
  }
});
