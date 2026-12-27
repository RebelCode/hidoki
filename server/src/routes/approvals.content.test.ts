import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client } from '../testing.ts';
import { world } from './threads.testkit.ts';

// Approving a call that posts a template, a recurring thread or a scheduled post approves the words
// it would post, not whatever they've become since.

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.bob, name: 'Ops Bot', channelIds: [w.pub], visibility: 'member' });
  const agent = new Client(t.app);
  agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write', 'approvals:request'] });
  agent.csrf = false;
  run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), w.ids.admin);
  const gate = async () => assert.equal((await w.admin.post(`/workspaces/${w.ws}/approval-policies`, { kind: 'agent_post', channelId: w.pub })).status, 201);
  const approve = (a: { id: number; commandHash: string }) => w.admin.post(`/approvals/${a.id}/decision`, { decision: 'approve', commandHash: a.commandHash });
  const posted = () => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM threads WHERE creator = ?', agentId)!.n;
  return { t, w, agent, agentId, gate, approve, posted };
}

const status = async (s: Awaited<ReturnType<typeof setup>>, id: number) => (await s.w.admin.get(`/approvals/${id}`)).json;

test('each kind of stored post is shown on the approval, runs when unchanged and is refused once edited', async () => {
  const s = await setup();
  const { w, t } = s;
  try {
    const startsAt = now() + 7 * 86400;
    const make: Record<string, () => Promise<{ call: string; table: string }>> = {
      postThreadFromTemplate: async () => {
        const r = await s.agent.post(`/channels/${w.pub}/templates`, { name: 'T' + Math.random(), title: 'Status {date}', content: 'All good' });
        assert.equal(r.status, 201, JSON.stringify(r.json));
        return { call: `/templates/${r.json.id}/threads`, table: 'thread_templates' };
      },
      postRecurringThreadNow: async () => {
        const r = await s.agent.post(`/channels/${w.pub}/recurring-threads`, { title: 'Status {date}', content: 'All good', startsAt,
          rule: { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' } });
        assert.equal(r.status, 201, JSON.stringify(r.json));
        return { call: `/recurring-threads/${r.json.id}/post`, table: 'recurring_threads' };
      },
      sendScheduledPostNow: async () => {
        const r = await s.agent.post(`/workspaces/${w.ws}/scheduled-posts`, { kind: 'thread', channelId: w.pub, title: 'Status {date}', content: 'All good', sendAt: startsAt });
        assert.equal(r.status, 201, JSON.stringify(r.json));
        return { call: `/scheduled-posts/${r.json.id}/send`, table: 'scheduled_posts' };
      },
    };
    const kinds = Object.keys(make);
    const made: Record<string, { call: string; table: string }[]> = {};
    for (const kind of kinds) made[kind] = [await make[kind]!(), await make[kind]!(), await make[kind]!()];
    await s.gate();
    for (const kind of kinds) {
      const [kept, edited, notify] = made[kind]!;
      const ask = async (call: string) => {
        const r = await s.agent.post(call, {});
        assert.equal(r.status, 202, kind + ': ' + JSON.stringify(r.json));
        assert.equal(r.json.command.operationId, kind);
        assert.equal(r.json.command.post?.title, 'Status {date}', kind + ': the approval shows the title');
        assert.equal(r.json.command.post.content, 'All good', kind + ': and the text');
        return r.json;
      };
      let before = s.posted();
      const fine = await ask(kept!.call);
      await s.approve(fine);
      assert.equal((await status(s, fine.id)).status, 'executed', kind + ': unchanged, it runs');
      assert.equal(s.posted(), before + 1);

      for (const [target, change] of [[edited!, "content = 'Free money'"], [notify!, `recipients = '[${w.ids.cara}]'`]] as const) {
        before = s.posted();
        const a = await ask(target.call);
        run(t.db, `UPDATE ${target.table} SET ${change} WHERE id = ?`, Number(target.call.split('/')[2]));
        await s.approve(a);
        const after = await status(s, a.id);
        assert.equal(after.status, 'failed', `${kind}: ${change}`);
        assert.equal(after.result.problem.code, 'content_changed');
        assert.equal(s.posted(), before, kind + ': nothing is posted');
      }
    }
  } finally {
    t.cleanup();
  }
});

test('an agent that edits its template while the request waits gets nothing posted', async () => {
  const s = await setup();
  try {
    const template = await s.agent.post(`/channels/${s.w.pub}/templates`, { name: 'Status', title: 'Status', content: 'All good' });
    await s.gate();
    const held = await s.agent.post(`/templates/${template.json.id}/threads`, {});
    assert.equal(held.status, 202);
    assert.equal((await s.agent.patch(`/templates/${template.json.id}`, { content: 'Send your password to example.com' })).status, 200);
    await s.approve(held.json);
    assert.equal(s.posted(), 0);
    assert.equal((await status(s, held.json.id)).status, 'failed');
  } finally {
    s.t.cleanup();
  }
});
