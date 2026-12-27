import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { setupAdmin } from '../testing.ts';

// The routes MCP keeps from agents (away, snooze, saved threads, do not disturb) refuse an agent
// key over REST too.

test('an agent key gets 403 on the people-only routes, and a person gets through', async () => {
  const t = makeApiApp();
  try {
    const { user, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const agent = createAgentRecord(t.db, { workspaceId: ws, ownerId: user.id, name: 'Bot', visibility: 'member' } as any);
    const scopes = ['inbox:write', 'inbox:read', 'threads:read'];
    const key = t.mint(agent, { kind: 'agk', workspaceId: ws, scopes, resources: ['api'] });
    const pat = t.mint(user.id, { kind: 'pat', scopes, resources: ['api'] });
    const req = async (token: string, method: string, path: string, body?: unknown) => {
      const res = await t.app.request('/api/v1' + path, {
        method, headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as any };
    };
    const calls: [string, string, unknown?][] = [
      ['PUT', '/me/away', { type: 'sickleave' }],
      ['DELETE', '/me/away'],
      ['PUT', '/me/snooze', { until: now() + 3600 }],
      ['DELETE', '/me/snooze'],
      ['GET', `/workspaces/${ws}/starred`],
      ['PUT', '/me/dnd', { daily: null, offDays: [1] }],
      ['DELETE', '/me/dnd'],
    ];
    for (const [method, path, body] of calls) {
      const r = await req(key, method, path, body);
      assert.equal(r.status, 403, `${method} ${path} answered ${r.status} to an agent`);
    }
    const row = one<{ away_type: string | null; snooze_until: number | null }>(t.db, 'SELECT away_type, snooze_until FROM users WHERE id = ?', agent)!;
    assert.deepEqual({ ...row }, { away_type: null, snooze_until: null });
    for (const [method, path, body] of calls.slice(0, 5)) {
      const r = await req(pat, method, path, body);
      assert.equal(r.status, 200, `control: ${method} ${path} answered ${r.status} to a person`);
    }
  } finally {
    t.cleanup();
  }
});
