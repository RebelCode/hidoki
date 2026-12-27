import { describe, expect, it } from 'vitest';
import { auditQuery, operationLabel } from './Audit.tsx';

const EMPTY_FILTERS = { actorId: '', actorKind: '', operationId: '', target: '', from: '', to: '' };

describe('audit log helpers', () => {
  it('reads operation ids as words', () => {
    expect(operationLabel('createChannelNote')).toBe('Create channel note');
    expect(operationLabel('getHealth')).toBe('Get health');
  });

  it('sends only the filters that are set, with whole local days', () => {
    expect(auditQuery({ actorId: '', actorKind: '', operationId: ' ', target: 'not a target!', from: '', to: '' })).toEqual({
      actorId: undefined, actorKind: undefined, operationId: undefined, targetType: undefined, targetId: undefined, createdAfter: undefined, createdBefore: undefined,
    });
    const q = auditQuery({ actorId: '7', actorKind: 'agent', operationId: 'createComment', target: 'Thread 155', from: '2026-11-01', to: '2026-11-01' });
    expect([q.targetType, q.targetId]).toEqual(['thread', 155]);
    expect(auditQuery({ ...EMPTY_FILTERS, target: 'channel' }).targetId).toBeUndefined();
    expect(q.actorId).toBe('7');
    expect(q.actorKind).toBe('agent');
    expect(q.operationId).toBe('createComment');
    expect(Number(q.createdBefore) - Number(q.createdAfter)).toBe(86400);
    expect(new Date(Number(q.createdAfter) * 1000).getHours()).toBe(0);
  });
});
