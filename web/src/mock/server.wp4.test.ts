import { describe, expect, it } from 'vitest';
import type { Comment, Thread } from '../api/types.ts';
import { MockServer } from './server.ts';

const call = (s: MockServer, method: string, path: string, body?: unknown) => s.handle(method, '/api/v1' + path, body);
const comments = (s: MockServer, id: number, tombstones = true) => (call(s, 'GET', '/threads/' + id + '/comments?limit=200' + (tombstones ? '&includeDeleted=1' : '')).body as { comments: (Comment & { deleted?: boolean })[] }).comments;
const sys = (s: MockServer, id: number) => comments(s, id).filter((c) => c.systemMessage).map((c) => c.systemMessage!.type);

const open = (s: MockServer): Thread => s.db.threads.find((t) => !t.closed && t.creator === s.db.meId)!;

describe('mock thread actions write Twist system messages', () => {
  it('pin, unpin, close and reopen', () => {
    const s = new MockServer();
    const t = open(s);
    for (const a of ['pin', 'unpin', 'close', 'reopen']) call(s, 'POST', '/threads/' + t.id + '/' + a);
    expect(sys(s, t.id).slice(-4)).toEqual(['THREAD_PINNED', 'THREAD_UNPINNED', 'THREAD_CLOSED', 'THREAD_REOPENED']);
    const last = comments(s, t.id).at(-1)!;
    expect(last.systemMessage).toMatchObject({ type: 'THREAD_REOPENED', initiatorId: s.db.meId, initiatorName: s.me().name });
    expect(last.content).toBe('');
  });

  it('a closing comment carries the conclusion flag and then a closed row', () => {
    const s = new MockServer();
    const t = open(s);
    call(s, 'POST', '/threads/' + t.id + '/comments', { content: 'Decided.', threadAction: 'close' });
    const rows = comments(s, t.id);
    expect(rows.at(-2)).toMatchObject({ content: 'Decided.', conclusion: true });
    expect(rows.at(-1)?.systemMessage?.type).toBe('THREAD_CLOSED');
    expect(s.thread(t.id).closed).toBe(true);
  });

  it('rename and move', () => {
    const s = new MockServer();
    const t = open(s);
    const old = t.title;
    call(s, 'PATCH', '/threads/' + t.id, { title: 'New name' });
    call(s, 'POST', '/threads/' + t.id + '/move', { channelId: 8 });
    const rows = comments(s, t.id).filter((c) => c.systemMessage);
    expect(rows.at(-2)?.systemMessage).toMatchObject({ type: 'THREAD_TITLE_UPDATED', oldTitle: old, newTitle: 'New name' });
    expect(rows.at(-1)?.systemMessage).toMatchObject({ type: 'THREAD_MOVED', channelId: 8, channelName: 'Watercooler' });
    expect(s.thread(t.id).channelId).toBe(8);
  });

  it('refuses to move into an archived channel', () => {
    const s = new MockServer();
    expect(call(s, 'POST', '/threads/' + open(s).id + '/move', { channelId: 11 }).status).toBe(403);
  });
});

describe('mock thread state', () => {
  it('mutes and delete removes the thread with its comments', () => {
    const s = new MockServer();
    const t = open(s);
    call(s, 'POST', '/threads/' + t.id + '/mute', { until: 4_000_000_000 });
    expect(s.thread(t.id).mutedUntil).toBe(4_000_000_000);
    expect(call(s, 'DELETE', '/threads/' + t.id).status).toBe(200);
    expect(call(s, 'GET', '/threads/' + t.id).status).toBe(404);
  });

  it('mark unread from a comment rewinds to just before it', () => {
    const s = new MockServer();
    const t = open(s);
    call(s, 'POST', '/threads/' + t.id + '/unread', { objIndex: 2 });
    expect(s.thread(t.id).lastReadObjIndex).toBe(1);
  });
});

describe('mock comments', () => {
  it('serves deleted comments as tombstones with no content', () => {
    const s = new MockServer();
    const t = s.db.threads.find((x) => s.db.comments.some((c) => c.threadId === x.id && c.deleted))!;
    const tomb = comments(s, t.id).find((c) => c.deleted)!;
    expect(tomb).toEqual({ id: expect.any(Number), objIndex: expect.any(Number), creator: expect.any(Number), postedAt: expect.any(Number), mask: null, deleted: true });
    expect(comments(s, t.id, false).some((c) => c.deleted)).toBe(false);
  });

  it('lets an admin delete a comment they did not write, but not edit it', () => {
    const s = new MockServer();
    const t = s.db.threads.find((x) => x.title === 'Plans page review')!;
    const theirs = s.db.comments.find((c) => c.threadId === t.id && c.creator !== s.db.meId && !c.deleted && !c.systemMessage)!;
    expect(call(s, 'PATCH', '/comments/' + theirs.id, { content: 'x' }).status).toBe(403);
    expect(call(s, 'DELETE', '/comments/' + theirs.id).status).toBe(200);
  });

  it('patching attachments replaces the list and keeps the content', () => {
    const s = new MockServer();
    const c = s.db.comments.find((x) => x.creator === s.db.meId && x.attachments.length === 0 && !x.deleted && !x.systemMessage) ?? s.db.comments.find((x) => x.creator === s.db.meId)!;
    const files = [{ url: 'https://example.com/a.png', fileName: 'a.png', mime: 'image/png', size: 1 }];
    const res = call(s, 'PATCH', '/comments/' + c.id, { attachments: files }).body as { comment: Comment };
    expect(res.comment.attachments).toEqual(files);
    expect(res.comment.content).toBe(c.content);
  });

  it('keeps who was notified on a comment', () => {
    const s = new MockServer();
    const t = open(s);
    const res = call(s, 'POST', '/threads/' + t.id + '/comments', { content: 'hi', recipients: [2, 3] }).body as { comment: Comment };
    expect(res.comment.recipients).toEqual([2, 3]);
  });
});

describe('mock channel archive', () => {
  it('archives and unarchives', () => {
    const s = new MockServer();
    call(s, 'POST', '/channels/2/archive');
    expect(s.channel(2).archived).toBe(true);
    call(s, 'POST', '/channels/2/unarchive');
    expect(s.channel(2).archived).toBe(false);
  });
});
