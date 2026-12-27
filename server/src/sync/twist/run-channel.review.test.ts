import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

// A Twist-side move must carry the thread's runs along, or the approval gate reads the old channel.

test("a run follows its thread when Twist moves it, and the new channel's approval policy redacts it", async () => {
  const p: any = await syncPair();
  try {
    const priv = await p.pairChannels('priv', { public: false, userIds: [p.catA.user.id] }, { public: false, userIds: [p.catB.user.id] });
    const pub = await p.pairChannels('pub', { public: true, userIds: [] }, { public: true, userIds: [] });
    const t = (await p.A.admin.post(`/channels/${priv.la.id}/threads`, { title: 'Memo', content: 'x' })).json.thread;
    await p.cycle();
    const tw = one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'thread' AND local_id = ?", t.id).source_id;

    const agent = (await p.A.admin.post(`/workspaces/${p.ws}/agents`, { name: 'Docs Bot', channelIds: [priv.la.id, pub.la.id] })).json.agent.id as number;
    run(p.a.db, `INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, source_type, source_id, thread_id, channel_id, status, status_text, chain_depth, created_at, updated_at)
      VALUES (?, ?, 'mention', 'seed:1', 'thread', ?, ?, ?, 'working', 'SECRET: acquisition memo', 0, ?, ?)`, agent, p.ws, t.id, t.id, priv.la.id, now(), now());
    assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/approval-policies`, { channelId: pub.la.id })).status, 201);

    assert.equal((await p.twist('threads/move_to_channel', { id: tw, to_channel: pub.rb.id })).status < 300, true);
    run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, tw);
    await p.cycle();

    assert.equal(one<any>(p.a.db, 'SELECT channel_id FROM threads WHERE id = ?', t.id).channel_id, pub.la.id, 'control: the sync moved the thread');
    assert.equal(one<any>(p.a.db, 'SELECT channel_id FROM runs WHERE thread_id = ?', t.id).channel_id, pub.la.id, 'the run moved with it');
    const seen = (await p.benA.client.get(`/threads/${t.id}/runs`)).json.data[0];
    assert.equal(seen.status, 'working');
    assert.equal(seen.statusText, '');
    assert.equal(seen.plan, null);

    // A stale channel on the run row must not matter either.
    run(p.a.db, 'UPDATE runs SET channel_id = ? WHERE thread_id = ?', priv.la.id, t.id);
    assert.equal((await p.benA.client.get(`/threads/${t.id}/runs`)).json.data[0].statusText, '');
  } finally {
    p.cleanup();
  }
});
