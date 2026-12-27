import { describe, expect, it, vi } from 'vitest';
import type { FollowUp, WorkspaceUser } from '../api/types.ts';
import { alreadyAssigned, assignable, assignedLine, chipText, defaultAssignee, followUpsOn, groupFollowUps } from '../lib/followUps.ts';
import type { MenuItem } from './Menu.tsx';

vi.mock('../store/followUps.ts', () => ({ completeFollowUp: vi.fn(), removeFollowUp: vi.fn() }));
vi.mock('./followUpBus.ts', () => ({ openFollowUpDialog: vi.fn() }));
const { followUpMenu } = await import('./FollowUpChip.tsx');

const user = (id: number, name: string, over: Partial<WorkspaceUser> = {}): WorkspaceUser => ({ id, name, shortName: name.split(' ')[0]!, role: 'USER', ...over });
const users: Record<number, WorkspaceUser> = {
  1: user(1, 'Mark Zahra', { role: 'ADMIN' }), 2: user(2, 'Hana Sato'), 3: user(3, 'Sam Okafor', { removed: true }),
  4: user(4, 'Deploy Bot', { bot: true }), 5: user(5, 'Gina Guest', { role: 'GUEST' }),
};
const f = (over: Partial<FollowUp> = {}): FollowUp => ({
  id: 1, workspaceId: 1, targetType: 'comment', targetId: 10, threadId: 7, conversationId: null, assigneeId: 2, creatorId: 1, note: '', dueOn: null,
  state: 'open', overdue: false, dueToday: false, source: 'person', assigneeAccess: 'ok', createdAt: 100, completedAt: null, completedBy: null, ...over,
});

describe('the chip', () => {
  it('reads name, due day and state, and says it all for screen readers', () => {
    const c = chipText(f({ dueOn: '2026-12-27' }), { users, meId: 1 });
    expect([c.name, c.due, c.state]).toEqual(['Hana Sato', 'due Sun 27 Dec', 'open']);
    expect(c.label).toBe('Follow-up for Hana Sato, due Sunday 27 December, open');
  });

  it('with no due date reads "Hana Sato · open"', () => {
    const c = chipText(f(), { users, meId: 1 });
    expect([c.name, c.due, c.state]).toEqual(['Hana Sato', '', 'open']);
  });

  it('marks overdue with the word, not only the colour', () => {
    const c = chipText(f({ dueOn: '2026-12-20', overdue: true }), { users, meId: 1 });
    expect(c.due).toBe('overdue since Sun 20 Dec');
    expect(c.overdue).toBe(true);
    // My own follow-up goes by my own day.
    expect(chipText(f({ assigneeId: 1, dueOn: '2026-12-20' }), { users, meId: 1, today: '2026-12-21' }).overdue).toBe(true);
  });

  it('shows the note, completed state, "You" for me, and who left or lost access', () => {
    expect(chipText(f({ note: 'send the Q4 numbers' }), { users, meId: 1 }).note).toBe('send the Q4 numbers');
    const done = chipText(f({ state: 'done', completedAt: Date.UTC(2026, 11, 26, 12) / 1000 }), { users, meId: 1 });
    expect([done.done, done.state, done.due]).toEqual([true, '', 'completed Sat 26 Dec']);
    expect(chipText(f({ assigneeId: 1 }), { users, meId: 1 }).name).toBe('You');
    expect(chipText(f({ assigneeId: 3 }), { users, meId: 1 }).name).toBe('Sam Okafor (left)');
    expect(chipText(f({ assigneeAccess: 'no_access' }), { users, meId: 1 }).warning).toBe('Hana can no longer see this');
  });

  it('gives Mark complete to the assignee, creator and admins, and the rest to the creator and admins', () => {
    const labels = (meId: number, admin: boolean) => followUpMenu(f(), { meId, admin, onRemove: () => {} }).filter((e): e is MenuItem => 'label' in e).map((e) => e.label);
    expect(labels(1, false)).toEqual(['Mark complete', 'Change due date…', 'Reassign…', 'Remove follow-up…']);
    expect(labels(2, false)).toEqual(['Mark complete']);
    expect(labels(9, true)).toEqual(['Mark complete', 'Change due date…', 'Reassign…', 'Remove follow-up…']);
    expect(labels(9, false)).toEqual([]);
    expect(followUpMenu(f({ state: 'done' }), { meId: 2, admin: false, onRemove: () => {} }).map((e) => ('label' in e ? e.label : '-'))).toEqual(['Reopen']);
  });
});

describe('follow-up rules', () => {
  it('merges what a post came with and what the store has since, open first, and drops deleted ones', () => {
    const pool = { items: { 1: f({ id: 1, state: 'done' }), 3: f({ id: 3, createdAt: 300 }) }, gone: { 2: true as const } };
    expect(followUpsOn([f({ id: 1 }), f({ id: 2 })], pool, 'comment', 10).map((x) => [x.id, x.state])).toEqual([[3, 'open'], [1, 'done']]);
  });

  it('groups the view: overdue, today, upcoming by day, no date newest first', () => {
    const list = [f({ id: 1, dueOn: '2026-12-30' }), f({ id: 2, createdAt: 50 }), f({ id: 3, dueOn: '2026-12-20', overdue: true }), f({ id: 4, dueOn: '2026-12-21', dueToday: true }),
      f({ id: 5, createdAt: 500 }), f({ id: 6, dueOn: '2026-12-25' })];
    expect(groupFollowUps(list).map((g) => [g.label, g.items.map((x) => x.id)])).toEqual([
      ['Overdue', [3]], ['Due today', [4]], ['Upcoming', [6, 1]], ['No due date', [5, 2]],
    ]);
  });

  it('offers people who can see the post, never bots or people who left; defaults to the author', () => {
    const channel = { public: true, memberIds: [5] };
    expect(assignable({ users, channel }).map((u) => u.id)).toEqual([5, 2, 1]);
    expect(assignable({ users, channel: { public: false, memberIds: [2] } }).map((u) => u.id)).toEqual([2]);
    expect(assignable({ users, conversation: { userIds: [1, 2] } }).map((u) => u.id)).toEqual([2, 1]);
    const people = assignable({ users, channel });
    expect(defaultAssignee(2, 1, people)).toBe(2);
    expect(defaultAssignee(1, 1, people)).toBeNull();
    expect(defaultAssignee(4, 1, people)).toBeNull();
  });

  it('says when someone already has one open on this post', () => {
    expect(alreadyAssigned([f()], 2, users, 1)).toBe('Hana already has a follow-up on this');
    expect(alreadyAssigned([f({ state: 'done' })], 2, users, 1)).toBeNull();
    expect(alreadyAssigned([f({ assigneeId: 1 })], 1, users, 1)).toBe('You already have a follow-up on this');
  });

  it('writes the Inbox reason line', () => {
    expect(assignedLine(f({ assigneeId: 2, creatorId: 1, dueOn: '2026-12-27' }), { users, meId: 2, today: '2026-12-21' }).text).toBe('Assigned to you by Mark Zahra · due Sun 27 Dec');
    expect(assignedLine(f({ assigneeId: 2, creatorId: 1 }), { users, meId: 2 }).text).toBe('Assigned to you by Mark Zahra');
    const late = assignedLine(f({ assigneeId: 2, dueOn: '2026-12-20' }), { users, meId: 2, today: '2026-12-21' });
    expect(late).toEqual({ text: 'Assigned to you by Mark Zahra · overdue since Sun 20 Dec', overdue: true });
  });
});
