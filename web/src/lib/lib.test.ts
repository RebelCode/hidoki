import { describe, expect, it } from 'vitest';
import { findMentionQuery, formatMention, insertMention, mentionedUserIds, parseMentions, rankCandidates, toPlainText } from './mentions.ts';
import { firstUnreadObjIndex, isConversationUnread, isThreadUnread, messagesUnreadCount, nextMuteEnd, showsUnread, titleWithCount, totalUnread, unreadCommentCount } from './unread.ts';
import { dayLabel, relativeTime, withDaySeparators } from './time.ts';
import { renderMarkdown } from './markdown.ts';
import { searchEmoji } from './emoji.ts';

describe('mentions', () => {
  it('formats and parses the mention link format', () => {
    const text = `hi ${formatMention({ kind: 'user', id: 3, name: 'Sam Okafor' })} and [Eng](mention://group/1) and again [Sam](mention://user/3)`;
    expect(text).toContain('[Sam Okafor](mention://user/3)');
    expect(parseMentions(text)).toEqual([
      { kind: 'user', id: 3, name: 'Sam Okafor' },
      { kind: 'group', id: 1, name: 'Eng' },
    ]);
  });

  it('strips brackets from names so the link stays valid', () => {
    expect(formatMention({ kind: 'user', id: 1, name: 'A [b]' })).toBe('[A b](mention://user/1)');
  });

  it('expands group mentions to member ids', () => {
    expect(mentionedUserIds('[Eng](mention://group/1) [X](mention://user/9)', [{ id: 1, userIds: [2, 9] }]).sort()).toEqual([2, 9]);
  });

  it('finds the @query at the caret', () => {
    expect(findMentionQuery('hello @sa', 9)).toEqual({ query: 'sa', start: 6, end: 9 });
    expect(findMentionQuery('@', 1)).toEqual({ query: '', start: 0, end: 1 });
    expect(findMentionQuery('mail me at user@example.com', 27)).toBeNull();
    expect(findMentionQuery('hello @sam bye', 14)).toBeNull();
  });

  it('inserts a mention and moves the caret past it', () => {
    const q = findMentionQuery('ping @pr now', 8)!;
    const res = insertMention('ping @pr now', q, { kind: 'user', id: 2, name: 'Priya Shah' });
    expect(res.text).toBe('ping [Priya Shah](mention://user/2)  now');
    expect(res.text.slice(0, res.caret)).toBe('ping [Priya Shah](mention://user/2) ');
  });

  it('ranks prefix matches first', () => {
    const c = [
      { kind: 'user' as const, id: 1, name: 'Sam Okafor' },
      { kind: 'user' as const, id: 2, name: 'Lisa Samuels' },
      { kind: 'group' as const, id: 3, name: 'Support' },
    ];
    expect(rankCandidates(c, 'sam').map((x) => x.id)).toEqual([1, 2]);
    expect(rankCandidates(c, 'zzz')).toEqual([]);
  });

  it('keeps underscores inside words and drops block markers', () => {
    expect(toPlainText('Set `client_max_body_size` in _nginx_.\n\n- [x] done\n> quoted\n\n| a | b |\n| --- | --- |\n| 1 | 2 |')).toBe('Set client_max_body_size in nginx. done quoted a b 1 2');
  });

  it('makes plain-text snippets', () => {
    expect(toPlainText('**Hi** [Sam](mention://user/3), see [docs](https://example.com)\n\n```js\ncode\n```')).toBe('Hi @Sam, see docs');
  });
});

describe('unread', () => {
  it('compares read and last obj index', () => {
    expect(isThreadUnread({ lastObjIndex: 3, lastReadObjIndex: 3 })).toBe(false);
    expect(isThreadUnread({ lastObjIndex: 3, lastReadObjIndex: 1 })).toBe(true);
    expect(isThreadUnread({ lastObjIndex: 0, lastReadObjIndex: undefined })).toBe(true);
    expect(unreadCommentCount({ lastObjIndex: 5, lastReadObjIndex: 2 })).toBe(3);
    expect(firstUnreadObjIndex({ lastObjIndex: 5, lastReadObjIndex: 2 })).toBe(3);
    expect(firstUnreadObjIndex({ lastObjIndex: 5, lastReadObjIndex: 5 })).toBeNull();
    expect(isConversationUnread({ lastObjIndex: 2, lastReadObjIndex: 1 })).toBe(true);
  });

  it('counts Messages by the rule the list draws its unread rows with', () => {
    const now = 1_000;
    const c = (id: number, over: object) => ({ id, workspaceId: 1, userIds: [1, 2], lastActiveAt: id, lastObjIndex: 3, lastReadObjIndex: 1, ...over });
    const conversations = {
      1: c(1, {}),
      2: c(2, { archived: true }),
      3: c(3, { mutedUntil: now + 60 }),
      4: c(4, { mutedUntil: now - 60 }),
      5: c(5, { lastReadObjIndex: 3 }),
    };
    expect(showsUnread(conversations[1], now)).toBe(true);
    expect(showsUnread(conversations[3], now), 'a muted conversation is drawn read').toBe(false);
    expect(showsUnread(conversations[4], now), 'a mute that ran out').toBe(true);
    expect(showsUnread(conversations[5], now)).toBe(false);
    // An archived conversation left in the ids, as one archived in this session or imported archived is, isn't a Messages row.
    expect(messagesUnreadCount([1, 2, 3, 4, 5, 9], conversations, now)).toBe(2);
  });

  it('knows when the next listed mute runs out, so the Messages badge can change then', () => {
    const now = 1_000;
    const c = (id: number, over: object) => ({ id, workspaceId: 1, userIds: [1, 2], lastActiveAt: id, lastObjIndex: 3, lastReadObjIndex: 1, ...over });
    const conversations = {
      1: c(1, { mutedUntil: now + 600 }),
      2: c(2, { mutedUntil: now + 60, archived: true }),
      3: c(3, { mutedUntil: now + 120 }),
      4: c(4, { mutedUntil: now - 60 }),
      5: c(5, {}),
    };
    expect(nextMuteEnd([1, 2, 3, 4, 5], conversations, now), 'archived and lapsed mutes are skipped').toBe(now + 120);
    expect(messagesUnreadCount([1, 3, 4, 5], conversations, now)).toBe(2);
    expect(messagesUnreadCount([1, 3, 4, 5], conversations, now + 120)).toBe(3);
    expect(nextMuteEnd([4, 5], conversations, now)).toBeNull();
  });

  it('builds the document title count', () => {
    expect(totalUnread({ inbox: 2, messages: 3, channels: {} })).toBe(5);
    expect(totalUnread(null)).toBe(0);
    expect(titleWithCount('Acme', 0)).toBe('Acme');
    expect(titleWithCount('Acme', 120)).toBe('(99+) Acme');
  });
});

describe('time', () => {
  const now = new Date(2026, 5, 10, 15, 0, 0).getTime() / 1000;
  it('formats relative times', () => {
    expect(relativeTime(now - 20, now)).toBe('<1m');
    expect(relativeTime(now - 300, now)).toBe('5m');
    expect(relativeTime(now - 3 * 3600, now)).toBe('3h');
    expect(relativeTime(now - 20 * 3600, now, 'en-GB')).toBe('20h');
    expect(relativeTime(now - 30 * 3600, now, 'en-GB')).toBe('1d');
    expect(relativeTime(now - 4 * 86400, now, 'en-GB')).toBe('06/06/26');
    expect(relativeTime(now - 400 * 86400, now, 'en-GB')).toBe('06/05/25');
  });

  it('labels days and inserts separators', () => {
    expect(dayLabel(now - 60, now)).toBe('Today');
    expect(dayLabel(now - 86400, now)).toBe('Yesterday');
    const items = [{ postedAt: now - 2 * 86400 }, { postedAt: now - 2 * 86400 + 60 }, { postedAt: now - 10 }];
    const rows = withDaySeparators(items);
    expect(rows.map((r) => r.kind)).toEqual(['day', 'item', 'item', 'day', 'item']);
  });
});

describe('markdown', () => {
  it('escapes raw HTML', () => {
    const html = renderMarkdown('<script>alert(1)</script><img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });

  it('refuses javascript: and data:text links', () => {
    expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('href="javascript');
    expect(renderMarkdown('[x](data:text/html;base64,AAAA)')).not.toContain('href="data');
  });

  it('renders mentions as chips, external links in a new tab', () => {
    const html = renderMarkdown('[Sam](mention://user/3) see https://example.com');
    expect(html).toContain('<span class="mention" data-kind="user" data-id="3">@Sam</span>');
    expect(html).toContain('href="https://example.com" target="_blank" rel="noopener noreferrer"');
  });

  it('keeps app paths and wraps code blocks', () => {
    expect(renderMarkdown('[t](/w/1/ch/2/t/3)')).toContain('href="/w/1/ch/2/t/3"');
    expect(renderMarkdown('```\nx\n```')).toContain('<div class="code-block"><pre>');
  });
});

describe('emoji', () => {
  it('searches by name', () => {
    expect(searchEmoji('rock').map((e) => e.char)).toContain('🚀');
    expect(searchEmoji('').length).toBeGreaterThan(40);
    expect(searchEmoji('qqqq')).toEqual([]);
  });
});
