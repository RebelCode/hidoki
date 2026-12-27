import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, run } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

test('Twist history arriving beside an empty chat shows as one chat, loads to its first message, and loses no post', async () => {
  const p = await syncPair({ config: { twistCompat: true } });
  try {
    // Ben started a chat here before the history was here.
    const stray = (await p.benA.client.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.A.user.id] })).json.conversation.id as number;
    const there = (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: [p.benB.user.id] })).json.conversation.id as number;
    // One through the API, the rest straight in: posting 510 meets the rate limit.
    assert.equal((await p.B.admin.post(`/conversations/${there}/messages`, { content: 'line 0' })).status, 201);
    for (let i = 1; i < 510; i++) {
      run(p.b.db, `INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index)
        SELECT ?, conversation_id, workspace_id, creator, ?, posted_at + ?, ? FROM conversation_messages WHERE conversation_id = ? AND obj_index = 0`,
        900000 + i, 'line ' + i, i, i, there);
    }
    // A second apart and in the past: Twist pages by time.
    run(p.b.db, 'UPDATE conversation_messages SET posted_at = posted_at - 600 WHERE conversation_id = ?', there);
    run(p.b.db, 'UPDATE conversations SET last_obj_index = 509 WHERE id = ?', there);
    assert.equal((await p.cycle()).ok, true);

    const real = one<{ local_id: number }>(p.a.db, "SELECT local_id FROM import_id_map WHERE kind = 'conversation' AND source_id = ?", there)!.local_id;
    assert.notEqual(real, stray);
    for (const client of [p.A.admin, p.benA.client]) {
      const listed = (await client.get(`/workspaces/${p.ws}/conversations`)).json.conversations as { id: number }[];
      assert.deepEqual(listed.map((c) => c.id), [real]);
    }

    // The apps' paging: the newest 100, then pages before the oldest one held.
    let held = (await p.A.admin.get(`/conversations/${real}/messages?limit=100&includeDeleted=1`)).json.messages as { objIndex: number; content: string }[];
    for (;;) {
      const older = (await p.A.admin.get(`/conversations/${real}/messages?beforeObjIndex=${held[0]!.objIndex}&limit=100&includeDeleted=1`)).json.messages as typeof held;
      if (!older.length) break;
      held = [...older, ...held];
    }
    assert.equal(held.length, 510);
    assert.deepEqual([held[0]!.objIndex, held[0]!.content, held.at(-1)!.content], [0, 'line 0', 'line 509']);

    // Someone still has the empty one open and writes in it: the post stays, and both chats show.
    assert.equal((await p.benA.client.post(`/conversations/${stray}/messages`, { content: 'are you there?' })).status, 201);
    assert.equal((await p.cycle()).ok, true);
    assert.deepEqual(all<{ content: string }>(p.a.db, 'SELECT content FROM conversation_messages WHERE conversation_id = ? AND deleted = 0', stray).map((m) => m.content), ['are you there?']);
    const listed = (await p.A.admin.get(`/workspaces/${p.ws}/conversations`)).json.conversations as { id: number }[];
    assert.deepEqual(listed.map((c) => c.id).sort(), [real, stray].sort());
    // Starting the chat again still opens the one with the history.
    assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id] })).json.conversation.id, real);
  } finally {
    p.cleanup();
  }
});
