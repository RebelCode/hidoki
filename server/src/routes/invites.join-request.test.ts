import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

// Asking for an invite through the team link answers before any mail goes out, so a member's address
// (no mail) and anyone else's (a mail) can't be told apart by how long the answer takes. Asking again
// reuses the open invite instead of adding one each time.

async function setup() {
  const t = makeTestApp();
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  await inviteUser(t, admin, ws, 'member@example.com', 'USER');
  const link = (await admin.get('/workspaces/' + ws + '/invite-link')).json.link as string;
  t.deps.mailer.enabled = true;
  const ask = (email: string) => t.client().post('/join/' + link.split('/join/')[1] + '/request', { email });
  return { t, ws, ask };
}

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms}ms`)), ms))]);

test('the answer comes back before the invite mail is sent', async () => {
  const { t, ask } = await setup();
  try {
    const sent: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    t.deps.mailer.send = async (m) => {
      sent.push(m.to);
      await held;
    };
    const res = await within(ask('new@example.com'), 1000);
    assert.equal(res.status, 202);
    assert.deepEqual(sent, ['new@example.com'], 'the mail is on its way');
    const member = await within(ask('member@example.com'), 1000);
    assert.equal(member.status, 202);
    assert.deepEqual(member.json, res.json, 'a member gets the same answer');
    assert.deepEqual(sent, ['new@example.com'], 'and no mail');
    release();
  } finally {
    t.cleanup();
  }
});

test('asking again for the same address reuses its open invite, and only the newest link works', async () => {
  const { t, ws, ask } = await setup();
  try {
    assert.equal((await ask('new@example.com')).status, 202);
    assert.equal((await ask('NEW@example.com')).status, 202);
    const rows = all<{ id: number }>(t.db, "SELECT id FROM invites WHERE workspace_id = ? AND email = 'new@example.com'", ws);
    assert.equal(rows.length, 1, 'one invite row, not one per request');
    const links = t.mails.filter((m) => m.to.toLowerCase() === 'new@example.com').map((m) => /\/invite\/(\S+)/.exec(m.text)![1]!);
    assert.equal(links.length, 2, 'each request still mails a link');
    assert.equal((await t.client().get('/invites/' + links[0])).status, 404, 'the first link was replaced');
    assert.equal((await t.client().get('/invites/' + links[1])).status, 200);
    assert.equal((await ask('other@example.com')).status, 202);
    assert.equal(all(t.db, 'SELECT id FROM invites WHERE workspace_id = ? AND invited_by IS NULL', ws).length, 2, 'control: a different address gets its own');
  } finally {
    t.cleanup();
  }
});

test('a join request still gets its answer when the invite mail cannot be put together', async () => {
  const { t, ws, ask } = await setup();
  try {
    t.db.exec('ALTER TABLE users RENAME COLUMN lang TO lang_unreadable');
    const res = await ask('new@example.com');
    assert.equal(res.status, 202);
    assert.equal(all(t.db, 'SELECT id FROM invites WHERE workspace_id = ? AND email = ?', ws, 'new@example.com').length, 1);
  } finally {
    t.cleanup();
  }
});
