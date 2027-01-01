import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { Conversation, Message } from '../api/types.ts';
import { onQuote, quoteInto } from '../lib/composerBus.ts';
import { loadConversation } from '../store/actions.ts';
import * as A from '../store/actions.ts';
import { initialState, type State } from '../store/state.ts';
import { getState, setState } from '../store/store.ts';
import { composerPlaceholder, conversationKind, conversationMenuEntries, conversationSnippet, conversationTitle, isWithFormerMember, MUTE_CHOICES, otherLabel } from './ConversationDialogs.tsx';
import { messageMenuEntries, quoteMarkdown } from './ConversationView.tsx';
import { sameMembers } from './NewMessageDialog.tsx';
import { matchesMessagesFilter } from './MessagesPane.tsx';
import { MockServer } from '../mock/server.ts';

const users = {
  1: { name: 'Alex Morgan', shortName: 'Alex' },
  2: { name: 'Priya Shah', shortName: 'Priya' },
  3: { name: 'Sam Okafor', shortName: 'Sam' },
  4: { name: 'Lena Fischer', shortName: 'Lena' },
  5: { name: 'Mateo Ruiz', shortName: 'Mateo' },
  6: { name: 'Hana Sato', shortName: 'Hana' },
};

const conv = (over: Partial<Conversation> = {}): Conversation => ({ id: 7, workspaceId: 1, title: null, userIds: [1, 2], lastActiveAt: 100, lastObjIndex: 4, lastReadObjIndex: 4, ...over });

describe('conversation names', () => {
  it('uses the full name for a private message and first names for groups', () => {
    expect(conversationTitle(conv(), users, 1)).toBe('Priya Shah');
    expect(conversationTitle(conv({ userIds: [1, 2, 3] }), users, 1)).toBe('Priya and Sam');
    expect(conversationTitle(conv({ userIds: [1, 2, 3, 4] }), users, 1)).toBe('Priya, Sam and Lena');
    expect(conversationTitle(conv({ userIds: [1, 2, 3, 4, 5] }), users, 1)).toBe('Priya, Sam, Lena and 1 more');
    expect(conversationTitle(conv({ userIds: [1, 2, 3, 4, 5, 6] }), users, 1)).toBe('Priya, Sam, Lena and 2 more');
  });
  it('prefers the title, and names the self conversation after you', () => {
    expect(conversationTitle(conv({ title: 'Launch crew', userIds: [1, 2, 3] }), users, 1)).toBe('Launch crew');
    expect(conversationTitle(conv({ userIds: [1] }), users, 1)).toBe('Alex Morgan');
  });
  it('writes the Twist snippets', () => {
    expect(conversationSnippet(conv({ snippet: 'Hello', snippetCreator: 1 }), users, 1)).toBe('Me: Hello');
    expect(conversationSnippet(conv({ snippet: 'Hello', snippetCreator: 2 }), users, 1)).toBe('Hello');
    expect(conversationSnippet(conv({ userIds: [1, 2, 3], snippet: 'Hello', snippetCreator: 2 }), users, 1)).toBe('Priya: Hello');
    expect(conversationSnippet(conv({ snippet: '', snippetCreator: undefined }), users, 1)).toBe('Send a message…');
    expect(conversationSnippet(conv({ snippet: '', snippetCreator: 2, snippetAttachments: [{ fileName: 'a.png', mime: 'image/png' }] }), users, 1)).toBe('Shared an image');
  });
  it('picks the composer placeholder', () => {
    expect(composerPlaceholder(conv({ userIds: [1] }), users, 1)).toBe('Note something down');
    expect(composerPlaceholder(conv(), users, 1)).toBe('Message to Priya Shah');
    expect(composerPlaceholder(conv({ userIds: [1, 2, 3] }), users, 1)).toBe('Group message');
    expect(composerPlaceholder(conv({ title: 'X' }), users, 1)).toBe('Message to X');
    expect(composerPlaceholder(conv({ title: 'X', userIds: [1, 2, 3] }), users, 1)).toBe('Group message');
  });
  it('counts other people', () => {
    expect(otherLabel(1)).toBe('1 other');
    expect(otherLabel(3)).toBe('3 others');
  });
  it('compares member sets regardless of order', () => {
    expect(sameMembers([1, 2], [2, 1])).toBe(true);
    expect(sameMembers([1, 2], [1, 3])).toBe(false);
    expect(sameMembers([1, 2], [1, 2, 3])).toBe(false);
  });
  it('offers every mute length from the Twist dialog', () => {
    expect(MUTE_CHOICES[0].label).toBe('For 30 minutes');
    expect(MUTE_CHOICES.at(-1)!.label).toBe('Indefinitely');
  });
});

describe('conversation kind', () => {
  it('uses the kind the server sends', () => {
    expect(conversationKind(conv({ kind: 'group' }))).toBe('group');
    expect(conversationKind(conv({ userIds: [1, 2, 3], kind: 'direct' }))).toBe('direct');
  });
  it('falls back to the member count for an older server', () => {
    expect(conversationKind(conv({ userIds: [1] }))).toBe('self');
    expect(conversationKind(conv({ userIds: [1, 2] }))).toBe('direct');
    expect(conversationKind(conv({ userIds: [1, 2, 3] }))).toBe('group');
  });
  it('treats a titled two-person conversation as one-on-one', () => {
    const titled = conv({ title: 'Launch' });
    expect(conversationKind(titled)).toBe('direct');
    expect(conversationSnippet({ ...titled, snippet: 'Hello', snippetCreator: 2 }, users, 1)).toBe('Hello');
  });
});

describe('messages filter', () => {
  it('puts one-on-one and notes to self under People, and the rest under Groups', () => {
    const self = conv({ userIds: [1] });
    const direct = conv({ title: 'Launch' });
    const group = conv({ userIds: [1, 2, 3] });
    expect([self, direct, group].map((c) => matchesMessagesFilter(c, 'all'))).toEqual([true, true, true]);
    expect([self, direct, group].map((c) => matchesMessagesFilter(c, 'people'))).toEqual([true, true, false]);
    expect([self, direct, group].map((c) => matchesMessagesFilter(c, 'groups'))).toEqual([false, false, true]);
  });
});

describe('chats with people who left', () => {
  const people = { 1: {}, 2: { removed: true }, 3: { removed: false } };
  it('matches only a one-on-one chat with someone removed', () => {
    expect(isWithFormerMember(conv(), people, 1)).toBe(true);
    expect(isWithFormerMember(conv({ title: 'Launch' }), people, 1)).toBe(true);
    expect(isWithFormerMember(conv({ userIds: [1, 3] }), people, 1)).toBe(false);
  });
  it('keeps groups, notes to yourself and people not loaded yet', () => {
    expect(isWithFormerMember(conv({ userIds: [1, 2, 3] }), people, 1)).toBe(false);
    expect(isWithFormerMember(conv({ userIds: [1] }), people, 1)).toBe(false);
    expect(isWithFormerMember(conv({ userIds: [1, 9] }), people, 1)).toBe(false);
  });
});

describe('conversation menu', () => {
  const noop = { editTitle: () => {}, mute: () => {}, people: () => {} };
  const labels = (c: Conversation, variant: 'header' | 'row', now = 1000) => conversationMenuEntries(c, 1, variant, noop, now).map((e) => ('separator' in e ? '---' : 'heading' in e ? e.heading : e.label));
  it('has the header items in Twist order', () => {
    expect(labels(conv({ userIds: [1, 2, 3], lastReadObjIndex: 4 }), 'header')).toEqual(['Edit message title', 'Add or remove members…', '---', 'Mute message…', 'Mark unread', '---', 'Copy link to message', 'Archive message…']);
  });
  it('flips read, mute and archive labels with state', () => {
    expect(labels(conv({ lastReadObjIndex: 1 }), 'header')).toContain('Mark as read');
    expect(labels(conv({ mutedUntil: 5000 }), 'header')).toContain('Unmute');
    expect(labels(conv({ mutedUntil: 500 }), 'header')).toContain('Mute message…');
    expect(labels(conv({ archived: true }), 'header')).toContain('Unarchive message');
  });
  it('uses the short labels in list rows and skips Edit title on a private message', () => {
    expect(labels(conv({ lastReadObjIndex: 1 }), 'row')).toEqual(['Copy link to message', 'Mark read', 'Mute message…', 'Add or remove members…', '---', 'Archive']);
    expect(labels(conv({ archived: true }), 'row')).toContain('Unarchive');
  });
  it('keeps Edit title on a titled one-on-one so it can be changed or cleared', () => {
    expect(labels(conv({ title: 'Launch', kind: 'direct' }), 'header')[0]).toBe('Edit message title');
    expect(labels(conv({ kind: 'direct' }), 'header')).not.toContain('Edit message title');
  });
});

describe('message menu', () => {
  const m = { id: 9, conversationId: 7, workspaceId: 1, creator: 1, content: 'Hi', postedAt: 1, objIndex: 3, attachments: [], reactions: {} } as Message;
  const noop = { edit: () => {}, remove: () => {}, markUnread: () => {}, quote: () => {} };
  const names = (mine: boolean) => messageMenuEntries(m, mine, noop).map((e) => ('separator' in e ? '---' : 'heading' in e ? e.heading : e.label));
  it('gives the author the full menu', () => {
    expect(names(true)).toEqual(['Edit message', 'Quote message', 'Copy text', 'Copy link to message', 'Mark unread', '---', 'Delete message…']);
  });
  it('hides edit and delete from everyone else', () => {
    expect(names(false)).toEqual(['Quote message', 'Copy text', 'Copy link to message', 'Mark unread']);
  });
  it('gives the phone sheet and the ⋯ menu the same entries, from one builder call', () => {
    const src = readFileSync(new URL('./ConversationView.tsx', import.meta.url), 'utf8');
    const item = src.slice(src.indexOf('function MessageItem('), src.indexOf('function EmptyConversation('));
    expect(item.match(/messageMenuEntries\(/g)).toHaveLength(1);
    expect(item).toContain('const entries = messageMenuEntries(');
    expect(item).toMatch(/<Menu label=\{t\('conversationView\.messageOptions'\)\} items=\{entries\} \/>/);
    expect(item).toMatch(/<ActionSheet[^>]*\n\s+entries=\{entries\}/);
  });
  it('puts Suggest follow-ups directly below Create follow-up… when it is offered', () => {
    const fn = () => undefined;
    const withBoth = messageMenuEntries(m, false, { ...noop, followUp: fn, suggestFollowUps: fn }).map((e) => ('separator' in e ? '---' : 'heading' in e ? e.heading : e.label));
    expect(withBoth).toEqual(['Quote message', 'Copy text', 'Copy link to message', 'Mark unread', 'Create follow-up…', 'Suggest follow-ups']);
  });
  it('quotes line by line and reaches the composer through the bus', () => {
    expect(quoteMarkdown('one\n\ntwo\n')).toBe('> one\n>\n> two\n\n');
    const got: string[] = [];
    const off = onQuote('c7', (md) => got.push(md));
    quoteInto('c7', quoteMarkdown('Hi'));
    off();
    expect(got).toEqual(['> Hi\n\n']);
  });
});

type Handler = (url: URL, body: any) => unknown;
let routes: [string, RegExp, Handler][] = [];
let calls: { method: string; path: string; query: string; body: any }[] = [];
const route = (method: string, re: RegExp, h: Handler) => routes.unshift([method, re, h]);
const sent = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === '/api/v1' + path);

setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname, query: url.search, body });
    const hit = routes.find(([m, re]) => m === method && re.test(url.pathname));
    if (!hit) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }), { status: 404 });
    const out = hit[2](url, body);
    if (out instanceof Error) return new Response(JSON.stringify({ error: { code: 'x', message: out.message } }), { status: 500 });
    return new Response(JSON.stringify(out ?? {}), { status: 200 });
  },
});

const msg = (over: Partial<Message> = {}): Message => ({ id: 11, conversationId: 7, workspaceId: 1, creator: 9, content: 'Hello', postedAt: 100, objIndex: 2, attachments: [], reactions: {}, ...over });

function seed(over: Partial<State> = {}) {
  const s: State = {
    ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' },
    conversations: { 7: conv({ userIds: [9, 2] }) }, conversationList: { ids: [7], status: 'ready' },
    messages: { 7: { items: [msg({ id: 10, objIndex: 1, creator: 2 }), msg()], status: 'ready' } },
    ...over,
  };
  setState(() => s);
}

beforeEach(() => {
  A.resetSession('authed');
  routes = [];
  calls = [];
  route('GET', /\/unread$/, () => ({ inbox: 0, messages: 0, channels: {} }));
  seed();
});

describe('message actions', () => {
  it('edits in place and rolls back when the server refuses', async () => {
    route('PATCH', /\/messages\/11$/, (_u, b) => ({ message: msg({ content: b.content, lastEditedAt: 5 }) }));
    await A.editMessage(msg(), 'Changed');
    expect(getState().messages[7].items[1].content).toBe('Changed');
    expect(sent('PATCH', '/messages/11')[0].body).toEqual({ content: 'Changed' });
    route('PATCH', /\/messages\/11$/, () => new Error('Nope'));
    await expect(A.editMessage(msg({ content: 'Changed' }), 'Again')).rejects.toThrow();
    expect(getState().messages[7].items[1].content).toBe('Changed');
  });

  it('deleting leaves a tombstone for "This message was deleted." and restores it on failure', async () => {
    route('DELETE', /\/messages\/11$/, () => ({}));
    expect(await A.deleteMessage(msg())).toBe(true);
    const gone = getState().messages[7].items[1];
    expect(gone.deleted).toBe(true);
    expect(gone.content).toBe('');
    expect(getState().messages[7].items).toHaveLength(2);
    seed();
    route('DELETE', /\/messages\/11$/, () => new Error('Nope'));
    expect(await A.deleteMessage(msg())).toBe(false);
    expect(getState().messages[7].items[1].deleted).toBeFalsy();
    expect(getState().messages[7].items[1].content).toBe('Hello');
  });

  it('asks for tombstones when it loads a conversation', async () => {
    seed({ messages: {} });
    route('GET', /\/conversations\/7$/, () => ({ conversation: conv({ userIds: [9, 2] }) }));
    route('GET', /\/conversations\/7\/messages$/, () => ({ messages: [msg({ id: 10, objIndex: 1 }), { id: 12, objIndex: 2, deleted: true }] }));
    await loadConversation(7);
    expect(sent('GET', '/conversations/7/messages')[0].query).toContain('includeDeleted=1');
    expect(getState().messages[7].items.map((m) => !!m.deleted)).toEqual([false, true]);
  });

  it('marks a conversation unread from a message', async () => {
    route('POST', /\/conversations\/7\/unread$/, () => ({ conversation: conv() }));
    await A.markConversationUnread(7, 2);
    expect(getState().conversations[7].lastReadObjIndex).toBe(1);
    expect(sent('POST', '/conversations/7/unread')[0].body).toEqual({ objIndex: 2 });
  });
});

describe('archived messages', () => {
  it('moves a conversation out of the list on archive and back on unarchive', async () => {
    route('POST', /\/conversations\/7\/(archive|unarchive)$/, () => ({}));
    await A.archiveConversation(7, true);
    expect(getState().conversationList.ids).toEqual([]);
    expect(getState().conversations[7].archived).toBe(true);
    await A.archiveConversation(7, false);
    expect(getState().conversationList.ids).toEqual([7]);
  });

  it('keeps it in the list when archiving fails', async () => {
    route('POST', /\/conversations\/7\/archive$/, () => new Error('Nope'));
    await A.archiveConversation(7, true);
    expect(getState().conversationList.ids).toEqual([7]);
    expect(getState().conversations[7].archived).toBeFalsy();
  });

  it('loads the archived list without putting it in the inbox of messages', async () => {
    route('GET', /\/workspaces\/1\/conversations$/, () => ({ conversations: [conv({ id: 8, archived: true, userIds: [9, 3] })] }));
    const ids = await A.loadArchivedConversations(1);
    expect(ids).toEqual([8]);
    expect(sent('GET', '/workspaces/1/conversations')[0].query).toBe('?archived=1');
    expect(getState().conversations[8].archived).toBe(true);
    expect(getState().conversationList.ids).toEqual([7]);
  });
});

describe('mock backend for messages', () => {
  const call = (s: MockServer, method: string, url: string, body?: unknown) => s.handle(method, '/api/v1' + url, body);
  it('writes Twist system messages for rename, add, remove and leave', () => {
    const s = new MockServer();
    const launch = s.db.conversations.find((c) => c.title === 'Launch crew')!;
    call(s, 'PATCH', '/conversations/' + launch.id, { title: 'Squad' });
    call(s, 'POST', '/conversations/' + launch.id + '/users', { userIds: [6] });
    call(s, 'DELETE', '/conversations/' + launch.id + '/users/6');
    call(s, 'PATCH', '/conversations/' + launch.id, { title: '' });
    call(s, 'DELETE', '/conversations/' + launch.id + '/users/1');
    const types = s.db.messages.filter((m) => m.conversationId === launch.id && m.systemMessage).map((m) => m.systemMessage!.type);
    expect(types.slice(-5)).toEqual(['TITLE_CHANGED', 'USER_ADDED', 'USER_REMOVED', 'TITLE_REMOVED', 'USER_LEFT']);
  });
  it('lists archived conversations separately and hides deleted messages unless asked', () => {
    const s = new MockServer();
    const main = (call(s, 'GET', '/workspaces/1/conversations').body as { conversations: Conversation[] }).conversations;
    const old = (call(s, 'GET', '/workspaces/1/conversations?archived=1').body as { conversations: Conversation[] }).conversations;
    expect(old.map((c) => c.title)).toEqual(['Old offsite']);
    expect(main.some((c) => c.title === 'Old offsite')).toBe(false);
    const launch = s.db.conversations.find((c) => c.title === 'Launch crew')!;
    const plain = (call(s, 'GET', '/conversations/' + launch.id + '/messages').body as { messages: Message[] }).messages;
    const withTombs = (call(s, 'GET', '/conversations/' + launch.id + '/messages?includeDeleted=1').body as { messages: Message[] }).messages;
    expect(withTombs.length).toBe(plain.length + 1);
    expect(withTombs.some((m) => m.deleted)).toBe(true);
  });
});
