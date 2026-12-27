import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one } from '../db/db.ts';
import { say, world } from './butler.testkit.ts';

// The butler's daily caps don't multiply with workspaces: a person has one count across all of
// theirs, and the server has one across everyone. Both live in the database.

const newWorkspace = async (s: Awaited<ReturnType<typeof world>>) => {
  const made = (await s.admin.post('/workspaces', { name: 'Side project' })).json;
  return (made.workspace ?? made).id as number;
};

test("a person's daily cap counts every workspace they ask in", async () => {
  const s = await world({ butlerDailyAsksPerAccount: 2 });
  try {
    s.model([say('Hello.')]);
    const other = await newWorkspace(s);
    assert.equal((await s.ask(s.admin, 'one')).status, 200);
    assert.equal((await s.ask(s.admin, 'two', other)).status, 200, 'a second workspace');
    for (const ws of [s.ws, other]) {
      const refused = await s.ask(s.admin, 'three', ws);
      assert.equal(refused.status, 429, JSON.stringify(refused.json));
      assert.match(refused.json.detail, /across all your workspaces/);
    }
    assert.equal((await s.ask(s.bob, 'mine')).status, 200, "control: someone else's count is their own");
    assert.equal(one<{ asks: number }>(s.t.db, "SELECT asks FROM butler_ask_counts WHERE scope = ?", 'u:' + s.adminId)?.asks, 2, 'counted in the database');
  } finally {
    s.t.cleanup();
  }
});

test('the server has one daily cap across every person and workspace', async () => {
  const s = await world({ butlerDailyAsksServer: 2 });
  try {
    s.model([say('Hello.')]);
    const other = await newWorkspace(s);
    assert.equal((await s.ask(s.bob, 'one')).status, 200);
    assert.equal((await s.ask(s.admin, 'two', other)).status, 200);
    const refused = await s.ask(s.admin, 'three');
    assert.equal(refused.status, 429, JSON.stringify(refused.json));
    assert.match(refused.json.detail, /this server/);
  } finally {
    s.t.cleanup();
  }
});
