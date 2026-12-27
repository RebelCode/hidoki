import { describe, expect, it } from 'vitest';
import type { WebhookEndpoint } from '../../api/types.ts';
import { grantSummary, typeLabel } from './webhooks.ts';

const ep = (over: Partial<WebhookEndpoint>): WebhookEndpoint => ({
  object: 'webhook_endpoint', id: 1, workspaceId: 1, ownerId: 1, url: 'https://hooks.example.com', types: ['thread.created'], description: '',
  status: 'enabled', disabledReason: null, kind: 'workspace', channelIds: [], conversationIds: [], payload: 'thin', filter: null, createdAt: 0, updatedAt: 0, ...over,
});
const name = (id: number) => ({ 1: 'dev', 2: 'ops', 3: 'design' })[id] ?? 'channel';
const person = (id: number) => ({ 7: 'Ada' })[id] ?? 'Someone';

describe('grantSummary', () => {
  it('names up to two channels, then counts', () => {
    expect(grantSummary(ep({ channelIds: [1, 2] }), name, person)).toBe('#dev, #ops');
    expect(grantSummary(ep({ channelIds: [1, 2, 3] }), name, person)).toBe('3 channels');
  });
  it('adds conversations and handles none', () => {
    expect(grantSummary(ep({ channelIds: [1], conversationIds: [9] }), name, person)).toBe('#dev and 1 conversation');
    expect(grantSummary(ep({ conversationIds: [9, 10] }), name, person)).toBe('2 conversations');
    expect(grantSummary(ep({}), name, person)).toBe('Workspace events only');
  });
  it('describes a moved legacy hook by what its admin sees', () => {
    expect(grantSummary(ep({ kind: 'legacy', channelIds: null, conversationIds: null }), name, person)).toBe('Everything its admin can see');
  });
  it("names whose Twist script it is, and how far it's narrowed", () => {
    const twist = (over: Partial<WebhookEndpoint>) => grantSummary(ep({ kind: 'twist', ownerId: 7, channelIds: null, conversationIds: null, ...over }), name, person);
    const filter = { channelId: null, threadId: null, conversationId: null };
    expect(twist({ filter })).toBe('Twist script by Ada · Everything they can see');
    expect(twist({ filter, channelIds: [1, 2] })).toBe('Twist script by Ada · #dev, #ops');
    expect(twist({ filter: { ...filter, channelId: 2 } })).toBe('Twist script by Ada · #ops');
    expect(twist({ filter: { ...filter, channelId: 2, threadId: 5 } })).toBe('Twist script by Ada · One thread');
    expect(twist({ filter: { ...filter, conversationId: 9 } })).toBe('Twist script by Ada · 1 conversation');
  });
});

describe('typeLabel', () => {
  it('labels known types and passes others through', () => {
    expect(typeLabel('comment.created')).toBe('New comments');
    expect(typeLabel('thread.updated')).toBe('Changed threads');
    expect(typeLabel('webhook.test')).toBe('webhook.test');
  });
});
