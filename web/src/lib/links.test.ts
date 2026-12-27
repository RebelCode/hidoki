import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { channelUrl, commentUrl, conversationUrl, copyChannelLink, copyCommentLink, copyConversationLink, copyMessageLink, copyThreadLink, messageUrl, setClipboardForTests, threadUrl } from './links.ts';

const ORIGIN = 'https://chat.example.com';
const thread = { id: 40, workspaceId: 1, channelId: 5 };
const comment = { id: 900, workspaceId: 1, channelId: 5, threadId: 40 };
const conversation = { id: 12, workspaceId: 1 };
const message = { id: 77, workspaceId: 1, conversationId: 12 };
const channel = { id: 5, workspaceId: 1 };

describe('link builders', () => {
  it('builds the route each client opens', () => {
    expect(threadUrl(thread, ORIGIN)).toBe(ORIGIN + '/w/1/ch/5/t/40');
    expect(commentUrl(comment, ORIGIN)).toBe(ORIGIN + '/w/1/ch/5/t/40#c900');
    expect(conversationUrl(conversation, ORIGIN)).toBe(ORIGIN + '/w/1/msg/12');
    expect(messageUrl(message, ORIGIN)).toBe(ORIGIN + '/w/1/msg/12#m77');
    expect(channelUrl(channel, ORIGIN)).toBe(ORIGIN + '/w/1/ch/5');
  });

  it('uses the workspace of the object, and a wrong workspace id is caught', () => {
    const expected = ORIGIN + '/w/1/msg/12';
    expect(conversationUrl(conversation, ORIGIN)).toBe(expected);
    const wrong = conversationUrl({ ...conversation, workspaceId: 2 }, ORIGIN);
    expect(wrong).toBe(ORIGIN + '/w/2/msg/12');
    expect(wrong).not.toBe(expected);
    expect(threadUrl({ ...thread, workspaceId: 2 }, ORIGIN)).not.toContain('/w/1/');
    expect(commentUrl({ ...comment, workspaceId: 2 }, ORIGIN)).not.toContain('/w/1/');
    expect(messageUrl({ ...message, workspaceId: 2 }, ORIGIN)).not.toContain('/w/1/');
    expect(channelUrl({ ...channel, workspaceId: 2 }, ORIGIN)).not.toContain('/w/1/');
  });
});

describe('copy actions', () => {
  const copied: string[] = [];
  const toasts: { message: string; tone?: string }[] = [];

  beforeEach(() => {
    copied.length = 0;
    toasts.length = 0;
    (globalThis as { location?: unknown }).location = { origin: ORIGIN };
    setClipboardForTests(async (text) => void copied.push(text), (t) => void toasts.push(t));
  });
  afterEach(() => {
    delete (globalThis as { location?: unknown }).location;
    setClipboardForTests(null);
  });

  it.each([
    ['thread', () => copyThreadLink(thread), '/w/1/ch/5/t/40'],
    ['comment', () => copyCommentLink(comment), '/w/1/ch/5/t/40#c900'],
    ['conversation', () => copyConversationLink(conversation), '/w/1/msg/12'],
    ['message', () => copyMessageLink(message), '/w/1/msg/12#m77'],
    ['channel', () => copyChannelLink(channel), '/w/1/ch/5'],
  ])('puts the %s link on the clipboard and says "Link copied"', async (_name, run, path) => {
    expect(await run()).toBe(true);
    expect(copied).toEqual([ORIGIN + path]);
    expect(toasts).toEqual([{ message: 'Link copied' }]);
  });

  it('reports a failed copy instead of claiming success', async () => {
    setClipboardForTests(async () => { throw new Error('denied'); }, (t) => void toasts.push(t));
    expect(await copyConversationLink(conversation)).toBe(false);
    expect(toasts).toEqual([{ tone: 'error', message: "Couldn't copy to the clipboard." }]);
  });
});
