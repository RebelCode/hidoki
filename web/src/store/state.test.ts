import { describe, expect, it } from 'vitest';
import type { Comment, Thread } from '../api/types.ts';
import { applyEvent, initialState, upsertThread, type State } from './state.ts';

const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 1, workspaceId: 1, channelId: 5, creator: 2, title: 'T', content: 'c', postedAt: 100, lastUpdatedAt: 100, pinned: false, closed: false,
  commentCount: 0, lastObjIndex: 0, attachments: [], reactions: {}, lastReadObjIndex: 0, inInbox: true, done: false, ...over,
});

const comment = (over: Partial<Comment> = {}): Comment => ({
  id: 50, threadId: 1, channelId: 5, workspaceId: 1, creator: 2, content: 'reply', postedAt: 200, objIndex: 1, attachments: [], reactions: {}, ...over,
});

function base(): State {
  let s: State = { ...initialState(), wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } };
  s = { ...s, inbox: { active: { ids: [], status: 'ready' }, done: { ids: [], status: 'ready' } }, channelThreads: { 5: { ids: [], status: 'ready' } } };
  s = upsertThread(s, thread());
  s = upsertThread(s, thread({ id: 2, lastUpdatedAt: 150, inInbox: false }));
  return { ...s, comments: { 1: { items: [], status: 'ready' } } };
}

describe('applyEvent', () => {
  it('places threads in the right lists, newest first', () => {
    const s = base();
    expect(s.channelThreads[5].ids).toEqual([2, 1]);
    expect(s.inbox.active.ids).toEqual([1]);
  });

  it('appends a new comment once and bumps the thread', () => {
    let s = applyEvent(base(), { type: 'comment.created', workspaceId: 1, data: comment() });
    s = applyEvent(s, { type: 'comment.created', workspaceId: 1, data: comment() });
    expect(s.comments[1].items).toHaveLength(1);
    expect(s.threads[1].commentCount).toBe(1);
    expect(s.threads[1].lastObjIndex).toBe(1);
    expect(s.threads[1].lastReadObjIndex).toBe(0);
    expect(s.channelThreads[5].ids).toEqual([1, 2]);
  });

  it("marks the thread read when the comment is the user's own", () => {
    const s = applyEvent(base(), { type: 'comment.created', data: comment({ creator: 9 }) });
    expect(s.threads[1].lastReadObjIndex).toBe(1);
  });

  it('ignores events for another workspace', () => {
    const s0 = base();
    expect(applyEvent(s0, { type: 'comment.created', workspaceId: 2, data: comment() })).toBe(s0);
  });

  it('moves a thread between active and done on inbox.updated', () => {
    let s = applyEvent(base(), { type: 'inbox.updated', data: { threadId: 1, state: { done: true } } });
    expect(s.inbox.active.ids).toEqual([]);
    expect(s.inbox.done.ids).toEqual([1]);
    s = applyEvent(s, { type: 'inbox.updated', data: { threadId: 1, state: { done: false } } });
    expect(s.inbox.active.ids).toEqual([1]);
    expect(s.inbox.done.ids).toEqual([]);
  });

  it('updates reactions on threads and comments', () => {
    let s = applyEvent(base(), { type: 'comment.created', data: comment() });
    s = applyEvent(s, { type: 'reaction.updated', data: { targetType: 'comment', targetId: 50, reactions: { '👍': [9] } } });
    s = applyEvent(s, { type: 'reaction.updated', data: { targetType: 'thread', targetId: 1, reactions: { '🎉': [2] } } });
    expect(s.comments[1].items[0].reactions).toEqual({ '👍': [9] });
    expect(s.threads[1].reactions).toEqual({ '🎉': [2] });
  });

  it('leaves a placeholder for a deleted comment and removes deleted threads', () => {
    let s = applyEvent(base(), { type: 'comment.created', data: comment() });
    s = applyEvent(s, { type: 'comment.deleted', data: { id: 50, threadId: 1 } });
    expect(s.comments[1].items).toEqual([expect.objectContaining({ id: 50, deleted: true, content: '', attachments: [], reactions: {} })]);
    s = applyEvent(s, { type: 'thread.deleted', data: { id: 1 } });
    expect(s.threads[1]).toBeUndefined();
    expect(s.inbox.active.ids).toEqual([]);
    expect(s.channelThreads[5].ids).toEqual([2]);
  });

  it('tracks typing from others only', () => {
    let s = applyEvent(base(), { type: 'typing', data: { userId: 9, threadId: 1 } });
    expect(s.typing).toEqual({});
    s = applyEvent(s, { type: 'typing', data: { userId: 2, conversationId: 7 } });
    expect(s.typing.c7.userId).toBe(2);
  });

  it('replaces unread counts', () => {
    const s = applyEvent(base(), { type: 'unread.updated', data: { inbox: 4, messages: 1, channels: { 5: 2 } } });
    expect(s.unread).toEqual({ inbox: 4, messages: 1, channels: { 5: 2 } });
  });

  it('bumps conversations on new messages and re-sorts them', () => {
    let s = base();
    s = applyEvent(s, { type: 'conversation.created', data: { id: 1, workspaceId: 1, userIds: [9, 2], lastActiveAt: 10, lastObjIndex: 0, lastReadObjIndex: 0 } });
    s = applyEvent(s, { type: 'conversation.created', data: { id: 2, workspaceId: 1, userIds: [9, 3], lastActiveAt: 20, lastObjIndex: 0, lastReadObjIndex: 0 } });
    expect(s.conversationList.ids).toEqual([2, 1]);
    s = applyEvent(s, { type: 'message.created', data: { id: 5, conversationId: 1, workspaceId: 1, creator: 2, content: 'yo', postedAt: 30, objIndex: 1, attachments: [], reactions: {} } });
    expect(s.conversationList.ids).toEqual([1, 2]);
    expect(s.conversations[1].lastObjIndex).toBe(1);
    expect(s.conversations[1].lastReadObjIndex).toBe(0);
  });
});
