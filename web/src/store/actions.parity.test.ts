import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { Channel, Conversation, Thread } from '../api/types.ts';
import * as A from './actions.ts';
import { applyEvent, initialState, upsertThread, type State } from './state.ts';
import { getState, setState } from './store.ts';

type Handler = (url: URL, body: any) => unknown;
let routes: [string, RegExp, Handler][] = [];
let calls: { method: string; path: string; body: any }[] = [];

class HttpFail {
  constructor(readonly status: number, readonly message = 'Nope') {}
}

const route = (method: string, re: RegExp, h: Handler) => routes.unshift([method, re, h]);
const sent = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === '/api/v1' + path);

setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname, body });
    const hit = routes.find(([m, re]) => m === method && re.test(url.pathname));
    if (!hit) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }), { status: 404 });
    const out = hit[2](url, body);
    if (out instanceof HttpFail) return new Response(JSON.stringify({ error: { code: 'x', message: out.message } }), { status: out.status });
    return new Response(JSON.stringify(out ?? {}), { status: 200 });
  },
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => { for (let i = 0; i < 10; i++) await tick(); };

const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 1, workspaceId: 1, channelId: 5, creator: 2, title: 'T', content: 'op', postedAt: 1, lastUpdatedAt: 1000, pinned: false, closed: false,
  commentCount: 3, lastObjIndex: 3, attachments: [], reactions: {}, lastReadObjIndex: 3, inInbox: true, done: false, ...over,
});

const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 7, workspaceId: 1, title: null, userIds: [9, 2], lastActiveAt: 100, lastObjIndex: 4, lastReadObjIndex: 4, ...over,
});

const channel = (over: Partial<Channel> = {}): Channel => ({ id: 5, workspaceId: 1, name: 'General', public: true, archived: false, createdAt: 1, ...over });

function seed(over: Partial<State> = {}) {
  let s: State = { ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' }, ...over };
  s = { ...s, inbox: { active: { ids: [], status: 'ready' }, done: { ids: [], status: 'ready' } }, channelThreads: { 5: { ids: [], status: 'ready' }, 6: { ids: [], status: 'ready' } } };
  s = upsertThread(s, thread());
  s = { ...s, conversations: { 7: conv() }, conversationList: { ids: [7], status: 'ready' }, channels: { 5: channel(), 6: channel({ id: 6, name: 'Other' }) } };
  setState(() => s);
}

const toasts = () => getState().toasts;
const lastToast = () => toasts()[toasts().length - 1];
const nowSec = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  A.resetSession('authed');
  routes = [];
  calls = [];
  route('GET', /\/unread$/, () => ({ inbox: 0, messages: 0, channels: {} }));
  route('POST', /\/(read|unread)$/, () => ({}));
  seed();
});

describe('thread undo toasts', () => {
  it('save and unsave show the Twist strings and undo reverts', async () => {
    route('POST', /\/threads\/1\/(star|unstar)$/, () => ({ thread: thread() }));
    await A.setStarred(1, true);
    expect(getState().threads[1].starred).toBe(true);
    expect(lastToast().message).toBe('Thread saved');
    expect(lastToast().actionLabel).toBe('Undo');
    lastToast().action!();
    await flush();
    expect(getState().threads[1].starred).toBe(false);
    expect(sent('POST', '/threads/1/unstar')).toHaveLength(1);
    expect(lastToast().message).toBe('Thread saved');
  });

  it('an undo does not stack another undo', async () => {
    route('POST', /\/threads\/1\/(star|unstar)$/, () => ({ thread: thread() }));
    await A.setStarred(1, true);
    const before = toasts().length;
    lastToast().action!();
    await flush();
    expect(toasts().length).toBe(before);
  });

  it('unsave says "Thread unsaved"', async () => {
    route('POST', /\/threads\/1\/(star|unstar)$/, () => ({}));
    await A.setStarred(1, false);
    expect(lastToast().message).toBe('Thread unsaved');
  });

  it('marked done and not done use the Twist strings and undo flips back', async () => {
    route('POST', /\/threads\/1\/(done|undone)$/, () => ({}));
    await A.setDone(1, true);
    expect(lastToast().message).toBe('Thread marked done');
    lastToast().action!();
    await flush();
    expect(getState().threads[1].done).toBe(false);
    expect(sent('POST', '/threads/1/undone')).toHaveLength(1);
  });

  it('mark unread posts the objIndex and undo marks it read again', async () => {
    await A.setThreadRead(1, false);
    expect(getState().threads[1].lastReadObjIndex).toBe(2);
    expect(sent('POST', '/threads/1/unread')[0].body).toEqual({});
    expect(lastToast().message).toBe('Thread marked unread');
    lastToast().action!();
    await flush();
    expect(getState().threads[1].lastReadObjIndex).toBe(3);
    expect(sent('POST', '/threads/1/read')).toHaveLength(1);
  });

  it('mark read shows the string and undo restores the previous read position', async () => {
    seed();
    setState((s) => upsertThread(s, { ...s.threads[1], lastReadObjIndex: 1 }));
    await A.setThreadRead(1, true);
    expect(getState().threads[1].lastReadObjIndex).toBe(3);
    expect(lastToast().message).toBe('Thread marked read');
    lastToast().action!();
    await flush();
    expect(sent('POST', '/threads/1/unread').pop()!.body).toEqual({ objIndex: 2 });
    expect(getState().threads[1].lastReadObjIndex).toBe(1);
  });

  it('mark unread from a given comment sends objIndex', async () => {
    await A.markThreadUnread(1, 2);
    expect(sent('POST', '/threads/1/unread')[0].body).toEqual({ objIndex: 2 });
    expect(getState().threads[1].lastReadObjIndex).toBe(1);
  });

  it('mark unread reverts when the server refuses', async () => {
    route('POST', /\/threads\/1\/unread$/, () => new HttpFail(500));
    await A.markThreadUnread(1);
    expect(getState().threads[1].lastReadObjIndex).toBe(3);
    expect(lastToast().tone).toBe('error');
  });
});

describe('muting', () => {
  it('mutes a thread for 30 minutes, says so, and undo unmutes', async () => {
    route('POST', /\/threads\/1\/mute$/, () => ({}));
    const until = nowSec() + 1800;
    await A.muteThread(1, until);
    expect(sent('POST', '/threads/1/mute')[0].body).toEqual({ until });
    expect(getState().threads[1].mutedUntil).toBe(until);
    expect(lastToast().message).toBe('Thread muted for 30 minutes');
    lastToast().action!();
    await flush();
    expect(getState().threads[1].mutedUntil).toBeNull();
    expect(sent('POST', '/threads/1/mute').pop()!.body).toEqual({ until: null });
  });

  it('mutes for hours and indefinitely, and unmute undo restores the earlier mute', async () => {
    route('POST', /\/threads\/1\/mute$/, () => ({}));
    await A.muteThread(1, nowSec() + 3 * 3600);
    expect(lastToast().message).toBe('Thread muted for 3 hours');
    await A.muteThread(1, nowSec() + 3600);
    expect(lastToast().message).toBe('Thread muted for 1 hour');
    const forever = A.muteDuration('indefinitely');
    await A.muteThread(1, forever);
    expect(lastToast().message).toBe('Thread muted indefinitely');
    await A.muteThread(1, null);
    expect(lastToast().message).toBe('Thread unmuted');
    lastToast().action!();
    await flush();
    expect(getState().threads[1].mutedUntil).toBe(forever);
  });

  it('rolls the mute back on failure', async () => {
    route('POST', /\/threads\/1\/mute$/, () => new HttpFail(500));
    await A.muteThread(1, nowSec() + 1800);
    expect(getState().threads[1].mutedUntil ?? null).toBeNull();
    expect(lastToast().tone).toBe('error');
  });

  it('conversations use the Message wording and the conversation endpoint', async () => {
    route('POST', /\/conversations\/7\/mute$/, () => ({}));
    await A.muteConversation(7, nowSec() + 2 * 3600);
    expect(lastToast().message).toBe('Message muted for 2 hours');
    expect(getState().conversations[7].mutedUntil).toBeGreaterThan(nowSec());
    lastToast().action!();
    await flush();
    expect(getState().conversations[7].mutedUntil).toBeNull();
    expect(sent('POST', '/conversations/7/mute')).toHaveLength(2);
  });

  it('mutes a channel', async () => {
    route('POST', /\/channels\/5\/mute$/, () => ({}));
    await A.muteChannel(5, 123);
    expect(getState().channels[5].mutedUntil).toBe(123);
    expect(sent('POST', '/channels/5/mute')[0].body).toEqual({ until: 123 });
  });
});

describe('thread actions', () => {
  it('pins and unpins, rolling back on failure', async () => {
    route('POST', /\/threads\/1\/pin$/, () => ({ thread: thread({ pinned: true, pinnedAt: 5 }) }));
    await A.setPinned(1, true);
    expect(getState().threads[1].pinned).toBe(true);
    route('POST', /\/threads\/1\/unpin$/, () => new HttpFail(403));
    await A.setPinned(1, false);
    expect(getState().threads[1].pinned).toBe(true);
    expect(lastToast().tone).toBe('error');
  });

  it('closes without a conclusion through the action endpoint', async () => {
    route('POST', /\/threads\/1\/close$/, () => ({ thread: thread({ closed: true }) }));
    expect(await A.closeThread(1)).toBe(true);
    expect(getState().threads[1].closed).toBe(true);
    expect(sent('POST', '/threads/1/close')).toHaveLength(1);
  });

  it('closes with a conclusion as a comment carrying threadAction', async () => {
    route('POST', /\/threads\/1\/comments$/, (_u, body) => ({ comment: { id: 90, threadId: 1, channelId: 5, workspaceId: 1, creator: 9, content: body.content, postedAt: 5, objIndex: 4, attachments: [], reactions: {}, conclusion: true } }));
    expect(await A.closeThread(1, '  Shipped.  ')).toBe(true);
    expect(sent('POST', '/threads/1/comments')[0].body).toEqual({ content: 'Shipped.', threadAction: 'close' });
    expect(getState().threads[1].closed).toBe(true);
    expect(getState().comments[1].items.find((c) => c.id === 90)?.conclusion).toBe(true);
    expect(sent('POST', '/threads/1/close')).toHaveLength(0);
  });

  it('reopens with a comment and restores the closed flag if it fails', async () => {
    setState((s) => upsertThread(s, { ...s.threads[1], closed: true }));
    route('POST', /\/threads\/1\/comments$/, () => new HttpFail(500));
    expect(await A.reopenThread(1, 'back')).toBe(false);
    expect(getState().threads[1].closed).toBe(true);
    route('POST', /\/threads\/1\/reopen$/, () => ({ thread: thread({ closed: false }) }));
    expect(await A.reopenThread(1)).toBe(true);
    expect(getState().threads[1].closed).toBe(false);
  });

  it('moves a thread out of the old channel list and into the new one', async () => {
    setState((s) => ({ ...s, channelThreads: { ...s.channelThreads, 5: { ids: [1], status: 'ready' } } }));
    route('POST', /\/threads\/1\/move$/, () => ({ thread: thread({ channelId: 6 }) }));
    expect(await A.moveThread(1, 6)).toBe(true);
    expect(sent('POST', '/threads/1/move')[0].body).toEqual({ channelId: 6 });
    expect(getState().channelThreads[5].ids).toEqual([]);
    expect(getState().channelThreads[6].ids).toEqual([1]);
    expect(getState().threads[1].channelId).toBe(6);
  });

  it('reports a failed move without changing anything', async () => {
    route('POST', /\/threads\/1\/move$/, () => new HttpFail(403, 'Only the author or an admin can move this thread'));
    expect(await A.moveThread(1, 6)).toBe(false);
    expect(getState().threads[1].channelId).toBe(5);
    expect(lastToast().message).toContain('Only the author');
  });

  it('renames a thread through PATCH', async () => {
    route('PATCH', /\/threads\/1$/, (_u, b) => ({ thread: thread({ title: b.title }) }));
    expect(await A.renameThread(1, '  New title ')).toBe(true);
    expect(sent('PATCH', '/threads/1')[0].body).toEqual({ title: 'New title' });
    expect(getState().threads[1].title).toBe('New title');
    expect(await A.renameThread(1, 'New title')).toBe(false);
  });

  it('deletes a thread and evicts it everywhere', async () => {
    setState((s) => ({ ...s, saved: { ids: [1], status: 'ready' }, inboxFavorites: { ids: [1], status: 'ready' }, channelClosed: { 5: { ids: [1], status: 'ready' } } }));
    route('DELETE', /\/threads\/1$/, () => ({ ok: true }));
    expect(await A.deleteThread(1)).toBe(true);
    const s = getState();
    expect(s.threads[1]).toBeUndefined();
    expect(s.saved.ids).toEqual([]);
    expect(s.inboxFavorites.ids).toEqual([]);
    expect(s.channelClosed[5].ids).toEqual([]);
    expect(s.inbox.active.ids).toEqual([]);
  });

  it('keeps the thread when delete fails', async () => {
    route('DELETE', /\/threads\/1$/, () => new HttpFail(403));
    expect(await A.deleteThread(1)).toBe(false);
    expect(getState().threads[1]).toBeDefined();
  });

  it('marks all done and rolls back on failure', async () => {
    expect(getState().inbox.active.ids).toEqual([1]);
    route('POST', /\/inbox\/mark-all-done$/, () => ({ ok: true, count: 1 }));
    await A.markAllDone();
    expect(getState().inbox.active.ids).toEqual([]);
    expect(getState().inbox.done.ids).toEqual([1]);
    seed();
    route('POST', /\/inbox\/mark-all-done$/, () => new HttpFail(500));
    await A.markAllDone();
    expect(getState().inbox.active.ids).toEqual([1]);
    expect(getState().threads[1].done).toBe(false);
  });

  it('marks the whole inbox read', async () => {
    route('POST', /\/inbox\/mark-all-read$/, () => ({ ok: true }));
    setState((s) => upsertThread(s, { ...s.threads[1], lastReadObjIndex: 0 }));
    await A.markAllRead();
    expect(getState().threads[1].lastReadObjIndex).toBe(3);
    expect(sent('POST', '/workspaces/1/inbox/mark-all-read')).toHaveLength(1);
  });
});

describe('lists', () => {
  it('loads closed threads for a channel with closed=1', async () => {
    route('GET', /\/channels\/5\/threads$/, () => ({ threads: [thread({ id: 8, closed: true, lastUpdatedAt: 50 })] }));
    await A.loadClosedChannelThreads(5);
    expect(calls.find((c) => c.path.endsWith('/channels/5/threads'))).toBeDefined();
    expect(getState().channelClosed[5].ids).toEqual([8]);
    expect(getState().threads[8].closed).toBe(true);
  });

  it('loads inbox favorites with favorites=1', async () => {
    let query = '';
    route('GET', /\/workspaces\/1\/inbox$/, (u) => { query = u.search; return { threads: [thread({ id: 3 })], hasMore: false }; });
    await A.loadInboxFavorites();
    expect(query).toContain('favorites=1');
    expect(getState().inboxFavorites.ids).toEqual([3]);
  });
});

describe('conversation actions', () => {
  it('marks unread, reads again on undo, and reads all', async () => {
    route('POST', /\/conversations\/7\/(read|unread)$/, () => ({}));
    await A.setConversationRead(7, false);
    expect(getState().conversations[7].lastReadObjIndex).toBe(3);
    expect(lastToast().message).toBe('Message marked unread');
    lastToast().action!();
    await flush();
    expect(getState().conversations[7].lastReadObjIndex).toBe(4);
    expect(sent('POST', '/conversations/7/read')).toHaveLength(1);
  });

  it('marks read and undo restores the previous position through unread', async () => {
    route('POST', /\/conversations\/7\/(read|unread)$/, () => ({}));
    setState((s) => ({ ...s, conversations: { 7: conv({ lastReadObjIndex: 1 }) } }));
    await A.setConversationRead(7, true);
    expect(lastToast().message).toBe('Message marked read');
    lastToast().action!();
    await flush();
    expect(sent('POST', '/conversations/7/unread')[0].body).toEqual({ objIndex: 2 });
    expect(getState().conversations[7].lastReadObjIndex).toBe(1);
  });

  it('marks every conversation read', async () => {
    route('POST', /\/conversations\/mark-all-read$/, () => ({ ok: true }));
    setState((s) => ({ ...s, conversations: { 7: conv({ lastReadObjIndex: 0 }) } }));
    await A.markAllConversationsRead();
    expect(getState().conversations[7].lastReadObjIndex).toBe(4);
    expect(sent('POST', '/workspaces/1/conversations/mark-all-read')).toHaveLength(1);
  });

  it('renames, clears the title, and reverts on failure', async () => {
    route('PATCH', /\/conversations\/7$/, (_u, b) => ({ conversation: conv({ title: b.title }) }));
    expect(await A.renameConversation(7, '  Plans ')).toBe(true);
    expect(getState().conversations[7].title).toBe('Plans');
    expect(sent('PATCH', '/conversations/7')[0].body).toEqual({ title: 'Plans' });
    await A.renameConversation(7, '');
    expect(sent('PATCH', '/conversations/7')[1].body).toEqual({ title: null });
    route('PATCH', /\/conversations\/7$/, () => new HttpFail(500));
    expect(await A.renameConversation(7, 'X')).toBe(false);
    expect(getState().conversations[7].title ?? null).toBeNull();
  });

  it('adds, removes and leaves', async () => {
    route('POST', /\/conversations\/7\/users$/, (_u, b) => ({ conversation: conv({ userIds: [9, 2, ...b.userIds] }) }));
    expect(await A.addConversationUsers(7, [3])).toBe(true);
    expect(sent('POST', '/conversations/7/users')[0].body).toEqual({ userIds: [3] });
    expect(getState().conversations[7].userIds).toEqual([9, 2, 3]);
    route('DELETE', /\/conversations\/7\/users\/\d+$/, () => ({ ok: true }));
    expect(await A.removeConversationUser(7, 2)).toBe(true);
    expect(getState().conversations[7].userIds).toEqual([9, 3]);
    expect(await A.leaveConversation(7)).toBe(true);
    expect(sent('DELETE', '/conversations/7/users/9')).toHaveLength(1);
    expect(getState().conversations[7]).toBeUndefined();
    expect(getState().conversationList.ids).toEqual([]);
  });

  it('archives and unarchives, rolling back on failure', async () => {
    route('POST', /\/conversations\/7\/(archive|unarchive)$/, () => ({}));
    await A.archiveConversation(7, true);
    expect(getState().conversations[7].archived).toBe(true);
    expect(sent('POST', '/conversations/7/archive')).toHaveLength(1);
    route('POST', /\/conversations\/7\/unarchive$/, () => new HttpFail(500));
    await A.archiveConversation(7, false);
    expect(getState().conversations[7].archived).toBe(true);
  });

  it('drops a conversation when the server says we were removed', () => {
    const s = applyEvent(getState(), { type: 'conversation.updated', data: { ...conv(), removed: true } });
    expect(s.conversations[7]).toBeUndefined();
    expect(s.conversationList.ids).toEqual([]);
  });
});

describe('channel actions', () => {
  it('edits a channel and rolls back on failure', async () => {
    route('PATCH', /\/channels\/5$/, (_u, b) => ({ channel: channel({ ...b }) }));
    expect(await A.updateChannel(5, { name: 'Ops', description: 'd' })).toBe(true);
    expect(getState().channels[5].name).toBe('Ops');
    route('PATCH', /\/channels\/5$/, () => new HttpFail(403));
    expect(await A.updateChannel(5, { name: 'Nope' })).toBe(false);
    expect(getState().channels[5].name).toBe('Ops');
  });

  it('sets members', async () => {
    route('PUT', /\/channels\/5\/members$/, (_u, b) => ({ channel: channel({ memberIds: b.userIds }) }));
    expect(await A.setChannelMembers(5, [9, 2])).toBe(true);
    expect(getState().channels[5].memberIds).toEqual([9, 2]);
  });

  it('archives and unarchives', async () => {
    route('POST', /\/channels\/5\/(archive|unarchive)$/, () => ({ channel: channel({ archived: true }) }));
    expect(await A.archiveChannel(5, true)).toBe(true);
    expect(getState().channels[5].archived).toBe(true);
    expect(sent('POST', '/channels/5/archive')).toHaveLength(1);
  });

  it('deletes a channel and drops its lists', async () => {
    route('DELETE', /\/channels\/5$/, () => ({ ok: true }));
    expect(await A.deleteChannel(5)).toBe(true);
    expect(getState().channels[5]).toBeUndefined();
    expect(getState().channelThreads[5]).toBeUndefined();
  });

  it('leaving as the last member surfaces the 409 and keeps membership', async () => {
    setState((s) => ({ ...s, channels: { ...s.channels, 5: channel({ isMember: true }) } }));
    route('POST', /\/channels\/5\/leave$/, () => new HttpFail(409, 'You are the last member'));
    await A.channelAction(5, 'leave');
    expect(getState().channels[5].isMember).toBe(true);
    expect(lastToast().message).toContain('last member');
  });

  it('leaves a channel', async () => {
    setState((s) => ({ ...s, channels: { ...s.channels, 5: channel({ isMember: true }) } }));
    route('POST', /\/channels\/5\/leave$/, () => ({ channel: channel({ isMember: false }) }));
    await A.channelAction(5, 'leave');
    expect(getState().channels[5].isMember).toBe(false);
  });
});

describe('me', () => {
  it('sets and clears away', async () => {
    const me = { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' };
    route('PUT', /\/me\/away$/, (_u, b) => ({ user: { ...me, away: b } }));
    expect(await A.setAway({ type: 'vacation', from: 1, to: 2 })).toBe(true);
    expect(getState().me?.away).toEqual({ type: 'vacation', from: 1, to: 2 });
    route('DELETE', /\/me\/away$/, () => ({ user: { ...me, away: null } }));
    expect(await A.clearAway()).toBe(true);
    expect(getState().me?.away).toBeNull();
  });

  it('snoozes until a time and clears it', async () => {
    const me = { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' };
    route('PUT', /\/me\/snooze$/, (_u, b) => ({ user: { ...me, snoozeUntil: b.until } }));
    expect(await A.setSnooze(5000)).toBe(true);
    expect(sent('PUT', '/me/snooze')[0].body).toEqual({ until: 5000 });
    expect(getState().me?.snoozeUntil).toBe(5000);
    route('DELETE', /\/me\/snooze$/, () => ({ ok: true }));
    expect(await A.clearSnooze()).toBe(true);
    expect(getState().me?.snoozeUntil).toBeNull();
  });

  it('keeps the snooze unset when the server refuses', async () => {
    route('PUT', /\/me\/snooze$/, () => new HttpFail(500));
    expect(await A.setSnooze(5000)).toBe(false);
    expect(getState().me?.snoozeUntil ?? null).toBeNull();
  });
});

describe('typing with several users', () => {
  const ev = (userId: number, extra: object = { threadId: 1 }) => ({ type: 'typing', data: { userId, ...extra } });

  it('keeps every typist on the target and ignores me', () => {
    let s = getState();
    s = applyEvent(s, ev(2));
    s = applyEvent(s, ev(3));
    s = applyEvent(s, ev(9));
    expect(s.typers.t1.map((e) => e.userId)).toEqual([2, 3]);
    s = applyEvent(s, ev(2));
    expect(s.typers.t1.map((e) => e.userId)).toEqual([3, 2]);
  });

  it('tracks threads and conversations separately', () => {
    let s = applyEvent(getState(), ev(2));
    s = applyEvent(s, ev(3, { conversationId: 7 }));
    expect(s.typers.t1.map((e) => e.userId)).toEqual([2]);
    expect(s.typers.c7.map((e) => e.userId)).toEqual([3]);
  });

  it('drops a typist when their message arrives', () => {
    let s = applyEvent(getState(), ev(2));
    s = applyEvent(s, ev(3));
    s = applyEvent(s, { type: 'comment.created', data: { id: 99, threadId: 1, channelId: 5, workspaceId: 1, creator: 2, content: 'x', postedAt: 1, objIndex: 4, attachments: [], reactions: {} } });
    expect(s.typers.t1.map((e) => e.userId)).toEqual([3]);
    s = applyEvent(applyEvent(s, ev(4, { conversationId: 7 })), { type: 'message.created', data: { id: 5, conversationId: 7, workspaceId: 1, creator: 4, content: 'y', postedAt: 1, objIndex: 5, attachments: [], reactions: {} } });
    expect(s.typers.c7).toEqual([]);
  });
});

describe('Saved items and Remind me (entry 22)', () => {
  const item = (over: Record<string, unknown> = {}) => ({
    object: 'saved_item', targetType: 'comment', targetId: 40, threadId: 1, conversationId: null, state: 'open', dueAt: null, remindAt: null, remindedAt: null,
    savedAt: 100, completedAt: null, ...over,
  });

  it('saved_item events add, change and remove items, and keep a thread starred in step', () => {
    let s = applyEvent(getState(), { type: 'saved_item.updated', data: { item: item({ dueAt: 500 }) } });
    expect(s.savedItems.items['comment:40']!.dueAt).toBe(500);
    s = applyEvent(s, { type: 'saved_item.updated', data: { item: item({ targetType: 'thread', targetId: 1 }) } });
    expect(s.threads[1]!.starred).toBe(true);
    s = applyEvent(s, { type: 'saved_item.deleted', data: { targetType: 'thread', targetId: 1 } });
    expect(s.threads[1]!.starred).toBe(false);
    expect(s.savedItems.items['thread:1']).toBeUndefined();
    s = applyEvent(s, { type: 'saved_item.deleted', data: { targetType: 'comment', targetId: 40 } });
    expect(s.savedItems.items).toEqual({});
  });

  it('a reminder saves the item at once, toasts the time, and Undo removes what it added', async () => {
    const L = await import('./later.ts');
    const at = nowSec() + 3600;
    route('PUT', /\/saved-items\/comment\/40$/, (_u, body) => item({ remindAt: body.remindAt }));
    route('DELETE', /\/saved-items\/comment\/40$/, () => ({ ok: true }));
    await L.setReminder({ type: 'comment', id: 40, threadId: 1 }, at);
    expect(getState().savedItems.items['comment:40']!.remindAt).toBe(at);
    expect(sent('PUT', '/saved-items/comment/40')[0]!.body).toEqual({ remindAt: at });
    expect(lastToast().message).toMatch(/^Reminder set for /);
    lastToast().action!();
    await flush();
    expect(sent('DELETE', '/saved-items/comment/40')).toHaveLength(1);
    expect(getState().savedItems.items['comment:40']).toBeUndefined();
  });

  it('Undo after a reminder on an item already saved puts the old reminder back', async () => {
    const L = await import('./later.ts');
    setState((s) => applyEvent(s, { type: 'saved_item.updated', data: { item: item({ remindAt: 9000, dueAt: 800 }) } }));
    route('PUT', /\/saved-items\/comment\/40$/, (_u, body) => item({ remindAt: body.remindAt, dueAt: 800 }));
    await L.setReminder({ type: 'comment', id: 40 }, nowSec() + 7200);
    lastToast().action!();
    await flush();
    const puts = sent('PUT', '/saved-items/comment/40');
    expect(puts.at(-1)!.body).toEqual({ state: 'open', dueAt: 800, remindAt: 9000 });
    expect(getState().savedItems.items['comment:40']!.remindAt).toBe(9000);
  });

  it('Mark complete moves the item to Completed with Undo, and a refusal puts it back', async () => {
    const L = await import('./later.ts');
    setState((s) => applyEvent(s, { type: 'saved_item.updated', data: { item: item() } }));
    route('PUT', /\/saved-items\/comment\/40$/, () => new HttpFail(500));
    await L.setCompleted({ type: 'comment', id: 40 }, true);
    expect(getState().savedItems.items['comment:40']!.state).toBe('open');
    route('PUT', /\/saved-items\/comment\/40$/, (_u, body) => item({ state: body.state, completedAt: body.state === 'completed' ? 600 : null }));
    await L.setCompleted({ type: 'comment', id: 40 }, true);
    expect(getState().savedItems.items['comment:40']!.state).toBe('completed');
    expect(lastToast().message).toBe('Marked complete');
    expect(lastToast().actionLabel).toBe('Undo');
  });
});
