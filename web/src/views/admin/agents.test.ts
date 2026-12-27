import { describe, expect, it } from 'vitest';
import { AGENT_SCOPE_GROUPS, agentSummary, canCreateAgents, canManageAgent, ownerCantSee, ownerReachWarning, sortAgents } from './agents.ts';

const fmt = (at: number) => 'day ' + at;

describe('agents settings', () => {
  it('lets admins create agents, and members only when the workspace allows it', () => {
    expect(canCreateAgents('ADMIN', false)).toBe(true);
    expect(canCreateAgents('USER', false)).toBe(false);
    expect(canCreateAgents('USER', true)).toBe(true);
    expect(canCreateAgents('GUEST', true)).toBe(false);
    expect(canCreateAgents(undefined, true)).toBe(false);
  });
  it('lets the owner or an admin manage an agent', () => {
    expect(canManageAgent({ ownerId: 2 }, 2, false)).toBe(true);
    expect(canManageAgent({ ownerId: 2 }, 3, false)).toBe(false);
    expect(canManageAgent({ ownerId: 2 }, 3, true)).toBe(true);
    expect(canManageAgent({ ownerId: null }, undefined, false)).toBe(false);
  });
  it('summarises owner, status and last activity', () => {
    expect(agentSummary({ status: 'active', lastActiveAt: 5 }, 'Ada', fmt)).toBe('Owned by Ada · Active · Last active day 5');
    expect(agentSummary({ status: 'paused', lastActiveAt: null }, undefined, fmt)).toBe('No owner · Not used yet');
  });
  it('lists active agents first, then by name', () => {
    const list = sortAgents([{ name: 'B', status: 'paused' }, { name: 'C', status: 'active' }, { name: 'A', status: 'active' }] as const);
    expect(list.map((a) => a.name)).toEqual(['A', 'C', 'B']);
  });
  it("warns when an agent goes into a channel its owner can't see", () => {
    const owner = { id: 2, role: 'USER' as const };
    expect(ownerCantSee({ public: false, memberIds: [3] }, owner)).toBe(true);
    expect(ownerCantSee({ public: false, memberIds: [2, 3] }, owner)).toBe(false);
    expect(ownerCantSee({ public: true }, owner)).toBe(false);
    expect(ownerCantSee({ public: true }, { id: 2, role: 'GUEST' })).toBe(true);
    expect(ownerCantSee({ public: false }, owner)).toBe(false);
    expect(ownerCantSee({ public: false, memberIds: [] }, undefined)).toBe(false);
    expect(ownerReachWarning('Ada', [])).toBe(null);
    expect(ownerReachWarning(null, ['board'])).toBe("You can't see #board. The agent's keys reach only channels its owner can see, so it won't read or post there until you join.");
    expect(ownerReachWarning('Ada', ['board', 'hr'])).toBe("Ada can't see #board, #hr. The agent's keys reach only channels its owner can see, so it won't read or post there until Ada joins.");
  });
  it('never offers admin scopes for an agent key', () => {
    const scopes = AGENT_SCOPE_GROUPS.flatMap((g) => g.scopes.map((s) => s.scope));
    expect(scopes.some((s) => s.endsWith(':admin'))).toBe(false);
    expect(scopes).toContain('threads:write');
  });
});
