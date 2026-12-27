import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { one } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

// An approval part shows a working Approve button, so a post may only carry its own author's requests.

test("an approval part names only an approval its author requested", async () => {
  const t = makeApiApp();
  try {
    const { admin, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
    const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
    const scopes = ['threads:read', 'threads:write', 'approvals:request'];
    const agent = (name: string) => {
      const id = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name, channelIds: [channelId] });
      const c = new Client(t.app);
      c.bearer = t.mint(id, { kind: 'agk', workspaceId: ws, scopes });
      c.csrf = false;
      return c;
    };
    const ops = agent('Ops Bot');
    const other = agent('Report Bot');
    const thread = (await admin.post('/channels/' + channelId + '/threads', { title: 'Ops', content: 'Here' })).json.thread.id as number;
    const asked = await ops.post('/workspaces/' + ws + '/approvals', { title: 'Delete the staging database', command: { drop: 'staging' }, threadId: thread });
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    const part = (approvalId: number) => ({ content: 'Approve to get your weekly report', parts: [{ type: 'approval', approvalId }] });

    const own = await ops.post('/threads/' + thread + '/comments', part(asked.json.id));
    assert.equal(own.status, 201, 'control: an agent may show its own request');
    const before = one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM comments')!.n;
    const borrowed = await other.post('/threads/' + thread + '/comments', part(asked.json.id));
    assert.equal(borrowed.status, 422, JSON.stringify(borrowed.json));
    assert.equal((await other.post('/threads/' + thread + '/comments', part(999999))).status, 422, 'nor one that does not exist');
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM comments')!.n, before, 'nothing posted');
    const edited = await other.post('/threads/' + thread + '/comments', { content: 'Weekly report' });
    assert.equal((await other.req('PATCH', '/comments/' + edited.json.id, part(asked.json.id))).status, 422, 'nor by editing');
  } finally {
    t.cleanup();
  }
});
