import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

async function setup() {
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const bob = await inviteUser(t, admin, ws, 'bob@example.com');
  const cara = await inviteUser(t, admin, ws, 'cara@example.com');
  const bot = await inviteUser(t, admin, ws, 'bot@example.com');
  const agent = await inviteUser(t, admin, ws, 'agent@example.com');
  t.db.prepare("UPDATE users SET bot = 1, kind = 'integration' WHERE id = ?").run(bot.user.id);
  t.db.prepare("UPDATE users SET bot = 1, kind = 'agent' WHERE id = ?").run(agent.user.id);
  return { admin, ws, bob, cara, bot, agent };
}

test('a bot can start and stay in a 1-to-1 conversation', async () => {
  const s = await setup();
  const res = await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.bot.user.id] });
  assert.equal(res.status, 201);
});

test('a group conversation with a bot is refused with a 400 validation error', async () => {
  const s = await setup();
  const res = await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.bob.user.id, s.bot.user.id] });
  assert.equal(res.status, 400);
  assert.match(JSON.stringify(res.json), /Bots can only be in conversations with one other person/);
  const withAgent = await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.bob.user.id, s.agent.user.id] });
  assert.equal(withAgent.status, 201, 'control: agents are governed by approval policies, not this rule');
  const plain = await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.bob.user.id, s.cara.user.id] });
  assert.equal(plain.status, 201, 'control: a group of people is fine');
  const count = t.db.prepare('SELECT count(*) AS n FROM conversations').get() as { n: number };
  assert.equal(count.n, 2, 'the refused group left nothing behind');
});

test('adding a bot to a 1-to-1 conversation, or a person to a bot conversation, is refused', async () => {
  const s = await setup();
  const dm = (await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.bob.user.id] })).json.conversation;
  const addBot = await s.admin.post(`/conversations/${dm.id}/users`, { userIds: [s.bot.user.id] });
  assert.equal(addBot.status, 400);
  const botDm = (await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.bot.user.id] })).json.conversation;
  const addPerson = await s.admin.post(`/conversations/${botDm.id}/users`, { userIds: [s.bob.user.id] });
  assert.equal(addPerson.status, 400);
  const ok = await s.admin.post(`/conversations/${dm.id}/users`, { userIds: [s.cara.user.id] });
  assert.equal(ok.status, 200, 'control: adding a person to a people conversation works');
});
