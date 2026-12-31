import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, now, one, run, tx } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { deleteWorkspaceRows } from '../services/deletion.ts';
import { createWorkspace } from '../services/workspaces.ts';
import { Client } from '../testing.ts';
import { comment, mention, newThread, world } from './threads.testkit.ts';

const SCOPES = ['threads:read', 'threads:write', 'channels:read', 'approvals:request', 'runs:write'];

let t: ReturnType<typeof makeApiApp>;
beforeEach(() => (t = makeApiApp()));
afterEach(() => t.cleanup());

async function setup() {
  const w = await world(t as any);
  run(t.db, 'UPDATE sessions SET reauth_at = ?', now());
  const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.admin, name: 'Ops Bot', channelIds: [w.pub], visibility: 'member' });
  const agent = new Client(t.app);
  agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: SCOPES });
  agent.csrf = false;
  const ok = async (res: Promise<{ status: number; json: any }>, status = 200) => {
    const r = await res;
    assert.equal(r.status, status, JSON.stringify(r.json));
    return r.json;
  };
  const channel = async (name: string) => (await ok(w.admin.post(`/workspaces/${w.ws}/channels`, { name }), 201)).channel.id as number;
  const agentThread = async (title: string) => {
    const r = await ok(agent.post(`/channels/${w.pub}/threads`, { title, content: 'x' }), 201);
    return (r.thread ?? r).id as number;
  };
  const approve = (a: any) => ok(w.admin.post(`/approvals/${a.id}/decision`, { decision: 'approve', commandHash: a.commandHash }));
  const thread = (id: number) => one<{ title: string; deleted: number; channel_id: number }>(t.db, 'SELECT title, deleted, channel_id FROM threads WHERE id = ?', id);
  return { ...w, agentId, agent, ok, channel, agentThread, approve, thread };
}

test('approving the deletion of a thread that has gone deletes no thread started since', async () => {
  const s = await setup();
  await s.ok(s.admin.post(`/workspaces/${s.ws}/approval-policies`, { kind: 'agent_delete', channelId: s.pub }), 201);
  const id = await s.agentThread('Old');
  const held = await s.ok(s.agent.del(`/threads/${id}`), 202);
  const doomed = await s.channel('Doomed');
  await s.ok(s.admin.post(`/threads/${id}/move`, { channelId: doomed }));
  await s.ok(s.admin.del(`/channels/${doomed}`));
  const fresh = await s.agentThread('New');
  assert.ok(fresh > id, `${fresh} after ${id}`);
  assert.equal((await s.approve(held)).status, 'failed');
  assert.equal(s.thread(fresh)!.deleted, 0);
});

test('approving a bulk move of threads, one of which has gone, moves no thread started since', async () => {
  const s = await setup();
  const target = await s.channel('Target');
  run(t.db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', target, s.agentId);
  await s.ok(s.admin.post(`/workspaces/${s.ws}/approval-policies`, { kind: 'agent_move', channelId: s.pub }), 201);
  const [kept, gone] = [await s.agentThread('Kept'), await s.agentThread('Gone')];
  const held = await s.ok(s.agent.post('/threads/bulk-move', { threadIds: [kept, gone], channelId: target }), 202);
  const doomed = await s.channel('Doomed');
  await s.ok(s.admin.post('/threads/bulk-move', { threadIds: [gone], channelId: doomed }));
  await s.ok(s.admin.del(`/channels/${doomed}`));
  const fresh = await s.agentThread('New');
  assert.ok(fresh > gone, `${fresh} after ${gone}`);
  assert.equal((await s.approve(held)).status, 'failed');
  assert.deepEqual([kept, fresh].map((id) => s.thread(id)!.channel_id), [s.pub, s.pub]);
});

test('a run in a thread that has gone gets nothing from a later thread', async () => {
  const s = await setup();
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  };
  const runs = () => all<{ id: number; thread_id: number }>(t.db, 'SELECT id, thread_id FROM runs WHERE agent_id = ? ORDER BY id', s.agentId);
  const doomed = await s.channel('Doomed');
  const old = await newThread(s.admin, s.pub);
  await comment(s.admin, old.id, { content: `${mention('Ops Bot', s.agentId)} look` });
  await settle();
  assert.deepEqual(runs().map((r) => r.thread_id), [old.id], 'control: the mention started a run');
  await s.ok(s.agent.post(`/runs/${runs()[0]!.id}/claim`));
  await s.ok(s.admin.post(`/threads/${old.id}/move`, { channelId: doomed }));
  await s.ok(s.admin.del(`/channels/${doomed}`));
  const fresh = await newThread(s.admin, s.pub, { title: 'Unrelated' });
  await comment(s.admin, fresh.id, { content: `${mention('Ops Bot', s.agentId)} something else` });
  await settle();
  assert.deepEqual(runs().map((r) => r.thread_id), [old.id, fresh.id]);
  assert.notEqual(fresh.id, old.id);
});

test('the newest channel, thread and comment deleted and made again get new ids', async () => {
  const s = await setup();
  const make = async () => {
    const channel = await s.channel('Again');
    const thread = await newThread(s.admin, channel);
    return [channel, thread.id, (await comment(s.admin, thread.id)).id];
  };
  const first = await make();
  await s.ok(s.admin.del(`/channels/${first[0]}`));
  const second = await make();
  second.forEach((id, i) => assert.ok(id > first[i]!, `${id} after ${first[i]}`));
});

test('nothing made after a workspace is deleted gets an id from it', async () => {
  const s = await setup();
  const make = async () => {
    const ws = createWorkspace(t.db, 'Solo', s.ids.admin);
    const channel = one<{ id: number }>(t.db, 'SELECT default_channel_id AS id FROM workspaces WHERE id = ?', ws)!.id;
    const agent = createAgentRecord(t.db, { workspaceId: ws, ownerId: s.ids.admin, name: 'Helper', channelIds: [] });
    const thread = await newThread(s.admin, channel);
    const group = (await s.ok(s.admin.post(`/workspaces/${ws}/groups`, { name: 'G', userIds: [] }), 201)).group.id as number;
    return [ws, channel, agent, thread.id, (await comment(s.admin, thread.id)).id, group];
  };
  const first = await make();
  tx(t.db, () => deleteWorkspaceRows(t.db, first[0]!));
  const second = await make();
  second.forEach((id, i) => assert.ok(id > first[i]!, `${id} after ${first[i]}`));
});
