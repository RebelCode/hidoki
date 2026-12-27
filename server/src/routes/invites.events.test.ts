import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

// A new member's arrival goes to admins with the email, to guests who share a channel or
// conversation with them without it, and to no other guest.

const socket = () => {
  const msgs: any[] = [];
  const fake = { readyState: 1, OPEN: 1, bufferedAmount: 0, send: (p: string) => msgs.push(JSON.parse(p)), close() {}, terminate() {}, on() {}, ping() {} };
  return { msgs, conn: { ws: fake, userId: null, credential: null, alive: true } as any };
};

test("a joining member's email reaches admins, not guests, and only guests who share a channel hear of it", async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const ws = workspace.id as number;
    const bo = await inviteUser(t, admin, ws, 'bo@example.com', 'ADMIN');
    const near = await inviteUser(t, admin, ws, 'near@example.com', 'GUEST');
    const far = await inviteUser(t, admin, ws, 'far@example.com', 'GUEST');
    const general = (await admin.get(`/workspaces/${ws}/channels`)).json.channels[0].id as number;
    run(t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', general, far.user.id);

    const sock = (c: { cookie: string | null }) => {
      const x = socket();
      t.deps.hub.onMessage(x.conn, { type: 'auth', token: c.cookie!.slice(c.cookie!.indexOf('=') + 1) });
      assert.ok(x.conn.userId, 'the socket signed in');
      return x;
    };
    const [boSock, nearSock, farSock] = [sock(bo.client), sock(near.client), sock(far.client)];

    const cy = await inviteUser(t, admin, ws, 'cy@example.com');
    await new Promise((r) => setTimeout(r, 50));
    const joined = (msgs: any[]) => msgs.find((m) => m.type === 'workspace.users_updated' && m.data.userId === cy.user.id);

    assert.equal(joined(boSock.msgs)?.data.user.email, 'cy@example.com', 'control: an admin gets the email');
    assert.equal(joined(nearSock.msgs)?.data.user.name, 'cy', 'a guest in General hears who joined');
    assert.equal(joined(nearSock.msgs)?.data.user.email, undefined);
    assert.equal(joined(farSock.msgs), undefined, 'a guest who shares nothing with them hears nothing');
  } finally {
    t.cleanup();
  }
});
