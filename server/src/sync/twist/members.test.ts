import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run, tx } from '../../db/db.ts';
import { isClaimable } from '../../services/users.ts';
import { inviteUser } from '../../testing.ts';
import { putMap } from './store.ts';
import { syncPair } from './testkit.ts';

const DAY = 86400;
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

// The list comes in two halves, current people then removed ones, so every second answer is the latter.
// Zed was imported and hasn't joined here yet; dan did the same and stays in Twist throughout.
async function setup() {
  const s: { answer: ((list: any[], archived: boolean) => Response) | null; asked: number; answered: number } = { answer: null, asked: 0, answered: 0 };
  const p: any = await syncPair({
    hook: async (path, _init, send) => {
      const res = await send();
      if (!path.endsWith('workspace_users/get')) return res;
      s.asked++;
      return s.answer ? s.answer((await res.json()) as any[], ++s.answered % 2 === 0) : res;
    },
  });
  p.engine.options.sweepEvery = 1;
  await inviteUser(p.b, p.B.admin, p.B.workspace.id, 'dan@example.com');
  const remote = (email: string) => one<{ id: number }>(p.b.db, 'SELECT id FROM users WHERE email = ?', email)!.id;
  const waiting = (id: number, email: string) => tx(p.a.db, () => {
    run(p.a.db, 'INSERT INTO users (id, email, claim_email, name, pending, created_at) VALUES (?, ?, ?, ?, 1, 0)', id, `twist-user-${id}-w1@import.invalid`, email, email);
    run(p.a.db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, twist_status) VALUES (?, ?, 'USER', 0, 'current')", p.ws, id);
    putMap(p.a.db, p.ws, 'user', remote(email), id, { origin: 'twist' });
  });
  waiting(901, 'zed@example.com');
  waiting(902, 'dan@example.com');
  const status = (id: number) => one<any>(p.a.db, 'SELECT twist_status AS s FROM workspace_users WHERE user_id = ?', id).s;
  return {
    p, s, status, zed: remote('zed@example.com'),
    leave: (removed = 1) => run(p.b.db, 'UPDATE workspace_users SET removed = ? WHERE user_id = ?', removed, remote('zed@example.com')),
    due: () => run(p.a.db, 'UPDATE twist_sync SET members_checked_at = ? WHERE workspace_id = ?', now() - DAY - 1, p.ws),
  };
}

test('sync notices within a day that someone waiting left Twist, and that they came back', async () => {
  const { p, s, status, leave, due } = await setup();
  assert.equal((await p.cycle()).ok, true);
  assert.ok(isClaimable(p.a.db, 901), 'control: a current member stays claimable');
  leave();
  const asked = s.asked;
  await p.cycle();
  assert.deepEqual([s.asked, status(901)], [asked, 'current'], 'once a day is enough');
  due();
  assert.equal((await p.cycle()).ok, true);
  assert.deepEqual([status(901), status(902)], ['removed', 'current']);
  assert.ok(!isClaimable(p.a.db, 901));
  leave(0);
  due();
  await p.cycle();
  assert.ok(isClaimable(p.a.db, 901));
  p.cleanup();
});

test('sync cancels the invites sent before Twist removed someone, not later ones or anyone else\'s', async () => {
  const { p, leave, due } = await setup();
  const invite = async (email: string) => (await p.A.admin.post(`/workspaces/${p.ws}/invites`, { email })).json.link.split('/invite/')[1];
  const opens = async (token: string) => (await p.a.client().get('/invites/' + token)).status;
  const [zed, dan] = [await invite('zed@example.com'), await invite('dan@example.com')];
  await p.cycle();
  assert.equal(await opens(zed), 200, 'control: still current');
  leave();
  due();
  await p.cycle();
  assert.deepEqual([await opens(zed), await opens(dan)], [404, 200]);
  assert.ok(one(p.a.db, "SELECT 1 FROM audit_log WHERE operation_id = 'cancelInvites' AND target_id = 901 AND workspace_id = ?", p.ws));
  const later = await invite('zed@example.com');
  due();
  await p.cycle();
  assert.equal(await opens(later), 200);
  p.cleanup();
});

test('sync leaves the team link alone: it takes out only people who never joined', async () => {
  const { p, status, leave, due } = await setup();
  const link = () => one<any>(p.a.db, 'SELECT invite_link_token AS l FROM workspaces WHERE id = ?', p.ws).l;
  const before = link();
  leave();
  for (let i = 0; i < 2; i++) {
    due();
    await p.cycle();
    assert.equal(status(901), 'removed', 'control: he was taken out');
    assert.equal(link(), before);
  }
  // Someone who has joined stays in when Twist removes them, until an admin or an import takes them out.
  run(p.a.db, 'UPDATE workspace_users SET removed = 0, twist_status = \'current\' WHERE user_id = 901');
  run(p.a.db, 'UPDATE users SET pending = 0 WHERE id = 901');
  due();
  await p.cycle();
  assert.deepEqual([status(901), one<any>(p.a.db, 'SELECT removed FROM workspace_users WHERE user_id = 901').removed, link()], ['removed', 0, before]);
  p.cleanup();
});

test('sync never undoes a removal made here', async () => {
  const { p, status, due } = await setup();
  assert.equal((await p.A.admin.del(`/workspaces/${p.ws}/users/901`)).status, 200);
  due();
  await p.cycle();
  assert.deepEqual([status(901), one<any>(p.a.db, 'SELECT removed FROM workspace_users WHERE user_id = 901').removed], ['current', 1]);
  assert.ok(!isClaimable(p.a.db, 901));
  p.cleanup();
});

test('someone missing from a complete member list becomes unknown', async () => {
  const { p, s, status, zed } = await setup();
  s.answer = (list) => json(list.filter((u) => u.id !== zed));
  await p.cycle();
  assert.deepEqual([status(901), status(902)], [null, 'current']);
  p.cleanup();
});

for (const [name, answer] of [
  ['fails', () => json({ error_string: 'nope' }, 400)],
  ['is empty', () => json([])],
  ['fails for removed people', (list: any[], archived: boolean) => (archived ? json({ error_string: 'nope' }, 400) : json(list.filter((u) => !u.email.startsWith('zed'))))],
  ['is cut short', (list: any[]) => json(list.filter((u) => u.email.startsWith('dan')))],
  ["isn't a list", () => json({ users: [] })],
] as const) {
  test(`a member list that ${name} changes nobody, and sync asks again`, async () => {
    const { p, s, status } = await setup();
    s.answer = answer as any;
    const res = await p.cycle();
    assert.match(res.error ?? '', /member list/);
    assert.deepEqual([status(901), status(902)], ['current', 'current']);
    s.answer = null;
    const asked = s.asked;
    assert.equal((await p.cycle()).ok, true);
    assert.ok(s.asked > asked);
    p.cleanup();
  });
}

test('a list fetched because someone new posted refreshes everyone too', async () => {
  const { p, s, status, leave } = await setup();
  await p.cycle();
  p.engine.options.sweepEvery = 1000;
  leave();
  const eve = await inviteUser(p.b, p.B.admin, p.B.workspace.id, 'eve@example.com');
  assert.equal((await eve.client.post(`/channels/${p.chB.id}/threads`, { title: 'Hello', content: 'New here' })).status, 201);
  const asked = s.asked;
  await p.cycle();
  assert.ok(s.asked > asked, 'control: the new person made sync fetch the list');
  assert.equal(status(901), 'removed');
  p.cleanup();
});
