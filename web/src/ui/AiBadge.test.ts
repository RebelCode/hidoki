import { describe, expect, it } from 'vitest';
import { agentCanSee, authorBadge, userBadge, viaLabel } from './AiBadge.tsx';

describe('authorBadge', () => {
  it('marks agents and AI-authored posts as AI', () => {
    expect(authorBadge({ author: { kind: 'agent', bot: true } })).toBe('ai');
    expect(authorBadge({ author: { kind: 'human' }, ai: true })).toBe('ai');
  });
  it('marks an installed app as an app, unless a post says otherwise', () => {
    const shop = { kind: 'agent', bot: true, ai: false } as const;
    expect(authorBadge({ author: shop })).toBe('app');
    expect(authorBadge({ author: shop, ai: false })).toBe('app');
    expect(authorBadge({ author: shop, ai: true })).toBe('ai');
    expect(authorBadge({ author: { kind: 'agent', bot: true, ai: true } })).toBe('ai');
    expect([userBadge(shop), userBadge({ kind: 'agent' }), userBadge({ kind: 'human', ai: false }), userBadge(undefined)]).toEqual(['app', 'ai', null, null]);
  });
  it('keeps the integration and bot badges for masks and imported bots', () => {
    expect(authorBadge({ author: { kind: 'human' }, mask: { name: 'GitHub' } })).toBe('integration');
    expect(authorBadge({ author: { kind: 'integration', bot: true } })).toBe('bot');
    expect(authorBadge({ author: { bot: true } })).toBe('bot');
  });
  it('shows nothing for a person writing themselves', () => {
    expect(authorBadge({ author: { kind: 'human' } })).toBeNull();
    expect(authorBadge({ author: undefined })).toBeNull();
  });
});

describe('viaLabel', () => {
  it('names the app an assistant posted through', () => {
    expect(viaLabel('Claude', 'Ann Baker')).toBe('via Claude');
    expect(viaLabel(null, 'Ann Baker')).toBeNull();
    expect(viaLabel('  ', 'Ann Baker')).toBeNull();
  });
  it("is left out when it repeats the author's name", () => {
    expect(viaLabel('Harbour Bakery site', 'Harbour Bakery site')).toBeNull();
    expect(viaLabel('harbour bakery site ', 'Harbour Bakery site')).toBeNull();
    expect(viaLabel('Harbour Bakery site', 'Orders')).toBe('via Harbour Bakery site');
  });
});

describe('agentCanSee', () => {
  const channel = { public: true, memberIds: [1, 2] };
  it('lets people through untouched', () => {
    expect(agentCanSee({ id: 9, kind: 'human', role: 'GUEST' }, channel)).toBe(true);
  });
  it('hides an agent from a channel it was not added to', () => {
    expect(agentCanSee({ id: 9, kind: 'agent', role: 'GUEST' }, channel)).toBe(false);
    expect(agentCanSee({ id: 2, kind: 'agent', role: 'GUEST' }, channel)).toBe(true);
  });
  it('lets a member-visibility agent see public channels only', () => {
    expect(agentCanSee({ id: 9, kind: 'agent', role: 'USER' }, channel)).toBe(true);
    expect(agentCanSee({ id: 9, kind: 'agent', role: 'USER' }, { public: false, memberIds: [1] })).toBe(false);
  });
  it('keeps every agent when there is no channel or membership to check', () => {
    expect(agentCanSee({ id: 9, kind: 'agent', role: 'GUEST' }, undefined)).toBe(true);
    expect(agentCanSee({ id: 9, kind: 'agent', role: 'GUEST' }, { public: false })).toBe(true);
  });
});
