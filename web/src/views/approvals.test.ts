import { describe, expect, it } from 'vitest';
import type { Approval } from '../api/types.ts';
import { approvalPath, approvalPreview, approversText, canDecide, statusLine } from './approvals.ts';

const base: Approval = {
  object: 'approval', id: 7, workspaceId: 1, kind: 'gated', status: 'pending', title: 'Docs Bot wants to comment on "Release"', body: null,
  command: { operationId: 'createComment', method: 'POST', params: { id: 3 }, query: null, body: { content: 'Ship it **Friday**', attachments: [] }, target: { type: 'thread', id: 3, channelId: 2 } },
  commandHash: 'sha256:x', requestedBy: 9, approvers: { users: [2], groups: [5], admins: true }, threadId: 3, channelId: 2, conversationId: null,
  createdAt: 1000, expiresAt: 1000 + 86400, decidedBy: null, decidedAt: null, note: null, result: null,
};

describe('approval cards', () => {
  it('opens at the same path the push links to', () => {
    expect(approvalPath(1, 7)).toBe('/w/1/approvals/7');
  });
  it('shows the stored post text, not the title the request was given', () => {
    expect(approvalPreview(base)).toEqual({ kind: 'post', action: 'comment', title: null, content: 'Ship it **Friday**', attachments: 0 });
    const thread = approvalPreview({ ...base, command: { ...(base.command as object), operationId: 'createThread', body: { title: 'New', content: 'Body' } } });
    expect(thread).toMatchObject({ kind: 'post', action: 'thread', title: 'New', content: 'Body' });
  });
  it('shows the new text of a gated edit', () => {
    const edit = approvalPreview({ ...base, command: { ...(base.command as object), operationId: 'updateComment', body: { content: 'Edited' } } });
    expect(edit).toMatchObject({ kind: 'post', action: 'edit', content: 'Edited' });
  });
  it('shows a move with its real source and destination', () => {
    const move = approvalPreview({ ...base, command: { ...(base.command as object), operationId: 'moveThread', params: { id: 3 }, body: { channelId: 8 }, from: { channelId: 2 } } });
    expect(move).toEqual({ kind: 'move', threadId: 3, fromChannelId: 2, toChannelId: 8 });
  });
  it("shows a custom approval's command as JSON", () => {
    expect(approvalPreview({ kind: 'custom', command: { refund: 1042 } })).toEqual({ kind: 'command', json: '{\n  "refund": 1042\n}' });
  });
  it('lets approvers decide a pending request, never the requester', () => {
    expect(canDecide(base, { id: 2, admin: false, groupIds: [] })).toBe(true);
    expect(canDecide(base, { id: 4, admin: false, groupIds: [5] })).toBe(true);
    expect(canDecide(base, { id: 4, admin: true, groupIds: [] })).toBe(true);
    expect(canDecide(base, { id: 4, admin: false, groupIds: [] })).toBe(false);
    expect(canDecide({ ...base, approvers: { users: [9], groups: [], admins: false } }, { id: 9, admin: true, groupIds: [] })).toBe(false);
    expect(canDecide({ ...base, status: 'approved' }, { id: 2, admin: false, groupIds: [] })).toBe(false);
    expect(canDecide(base, { id: undefined, admin: true, groupIds: [] })).toBe(false);
  });
  it('needs an approver of every rule on a move between two gated channels', () => {
    const both = { ...base, approverRules: [{ users: [2], groups: [], admins: false }, { users: [2, 3], groups: [], admins: false }] };
    expect(canDecide(both, { id: 2, admin: false, groupIds: [] })).toBe(true);
    expect(canDecide(both, { id: 3, admin: false, groupIds: [] })).toBe(false);
  });
  it('names the approvers', () => {
    expect(approversText(base, (id) => ({ 2: 'Ada' })[id], () => 'Leads')).toBe('Ada, Leads or any admin');
    expect(approversText({ approvers: { users: [], groups: [], admins: true } }, () => undefined, () => undefined)).toBe('any admin');
  });
  it('says what happened or how long is left', () => {
    const name = (id: number) => ({ 2: 'Ada' })[id];
    expect(statusLine(base, name, 1000 + 3600)).toBe('Waiting for approval · expires in 23 h');
    expect(statusLine(base, name, 1000 + 86400 - 120)).toBe('Waiting for approval · expires in 2 min');
    expect(statusLine({ ...base, status: 'executed', decidedBy: 2 }, name, 0)).toBe('Approved by Ada · posted');
    expect(statusLine({ ...base, status: 'failed', decidedBy: 2, result: { problem: { detail: 'Thread not found' } } }, name, 0))
      .toBe("Approved by Ada, but it couldn't run: Thread not found");
    expect(statusLine({ ...base, status: 'denied', decidedBy: 2 }, name, 0)).toBe('Denied by Ada');
  });
  it('describes a gated delete, channel change, bulk move and added people from the stored command', () => {
    const names = { channel: (id: number | null) => (id === 2 ? '#general' : id === 8 ? '#ops' : "a channel you can't see"), user: (id: number) => (id === 4 ? 'Ana' : 'someone') };
    const gated = (operationId: string, params: Record<string, unknown> | null, body: Record<string, unknown> | null) =>
      approvalPreview({ kind: 'gated', command: { ...(base.command as object), operationId, params, body } }, names);
    expect(gated('deleteThread', { id: 3 }, null)).toEqual({ kind: 'action', text: 'Delete the thread', details: [] });
    expect(gated('archiveChannel', { id: 9 }, null)).toEqual({ kind: 'action', text: "Archive a channel you can't see", details: [] });
    expect(gated('updateChannel', { id: 2 }, { name: 'launch', public: false })).toEqual({ kind: 'action', text: 'Change #general', details: ['Name: launch', 'Public: no'] });
    expect(gated('setChannelMembers', { id: 2 }, { userIds: [4, 5] })).toEqual({ kind: 'action', text: 'Set the members of #general to 2 people', details: ['Ana', 'someone'] });
    expect(gated('bulkMoveThreads', null, { threadIds: [1, 2, 3], channelId: 8 })).toEqual({ kind: 'action', text: 'Move 3 threads to #ops', details: [] });
    expect(gated('addConversationUsers', { id: 5 }, { userIds: [4] })).toEqual({ kind: 'action', text: 'Add 1 person to the conversation', details: ['Ana'] });
    expect(gated('somethingNew', null, { x: 1 })).toMatchObject({ kind: 'command' });
  });
  it('says a finished non-post request is done rather than posted', () => {
    const name = () => 'Ana';
    const del = { ...base, status: 'executed' as const, decidedBy: 2, command: { ...(base.command as object), operationId: 'deleteThread' } };
    expect(statusLine(del, name, 0)).toBe('Approved by Ana · done');
    expect(statusLine({ ...base, status: 'executed', decidedBy: 2 }, name, 0)).toBe('Approved by Ana · posted');
  });
});
