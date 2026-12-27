import { describe, expect, it } from 'vitest';
import type { Comment, FollowUp, InboxTriage, Thread } from '../api/types.ts';
import { whyText } from './inboxView.ts';
import { detailsLayout, followUpMeta, latestConclusion, linkedRows, panelFollowUps, priorityView, summaryView, threadFollowUps, ASIDE_QUERY, SHEET_QUERY } from './threadDetails.ts';
import type { IssueLink, NotionPageLink } from './integrations.ts';

const NOW = 1_800_000_000;
const triage = (over: Partial<InboxTriage> = {}): InboxTriage => ({ reason: 'mention', bucket: 'needs_you', signals: ['open_mention'], why: '', quiet: false, source: 'rules', ...over });
const thread = (over: Partial<Thread> = {}) => ({ inInbox: true, done: false, mutedUntil: null, closed: false, ...over }) as Thread;
const fu = (over: Partial<FollowUp>): FollowUp => ({
  object: 'follow_up', id: 1, workspaceId: 1, targetType: 'comment', targetId: 10, threadId: 5, conversationId: null, assigneeId: 2, creatorId: 3, note: 'Send the numbers',
  dueOn: null, state: 'open', overdue: false, dueToday: false, source: 'person', assigneeAccess: 'ok', createdAt: NOW, completedAt: null, completedBy: null, ...over,
}) as FollowUp;
const comment = (over: Partial<Comment>): Comment => ({ id: 1, threadId: 5, channelId: 1, workspaceId: 1, creator: 2, content: 'x', postedAt: NOW, objIndex: 1, attachments: [], reactions: {}, ...over });

describe('layout', () => {
  it('is an aside from 64rem, a drawer from 48rem and a sheet below', () => {
    expect(detailsLayout((q) => q === ASIDE_QUERY)).toBe('aside');
    expect(detailsLayout(() => false)).toBe('drawer');
    expect(detailsLayout((q) => q === SHEET_QUERY)).toBe('sheet');
  });
});

describe('priority', () => {
  it('shows the bucket and the same reasons as the Inbox hover text', () => {
    const tr = triage({ signals: ['question', 'direct'], ai: 'asks_you', source: 'model' });
    const v = priorityView(thread({ triage: tr }), NOW);
    expect(v.kind).toBe('triage');
    expect(v.title).toBe('Needs you');
    expect(`${v.title}: ${v.detail}`).toBe(whyText(thread({ triage: tr })));
  });

  it('says Done, or Not in your Inbox, with their explanations', () => {
    expect(priorityView(thread({ done: true, triage: triage() }), NOW)).toMatchObject({ kind: 'done', title: 'Done', detail: 'You marked this done.' });
    expect(priorityView(thread({ inInbox: false }), NOW)).toMatchObject({ kind: 'out', title: 'Not in your Inbox' });
    expect(priorityView(thread(), NOW, null).kind).toBe('out');
    expect(priorityView(thread(), NOW).kind).toBe('unknown');
  });

  it('prefers the panel\'s fresh answer over what the Inbox row left on the thread', () => {
    expect(priorityView(thread({ triage: triage({ bucket: 'skim' }) }), NOW, triage({ bucket: 'low' })).title).toBe('Low priority');
  });

  it('adds a muted line while the thread is muted', () => {
    expect(priorityView(thread({ mutedUntil: NOW + 3600 }), NOW, triage()).muted).toMatch(/^Muted until /);
    expect(priorityView(thread({ mutedUntil: NOW - 1 }), NOW, triage()).muted).toBe('');
    expect(priorityView(thread({ mutedUntil: 4_102_444_800 }), NOW, triage()).muted).toBe('Muted');
  });
});

describe('follow-ups', () => {
  it('lists open ones by due date, then undated, then completed newest first', () => {
    const list = [
      fu({ id: 1, dueOn: null, createdAt: NOW - 10 }),
      fu({ id: 2, dueOn: '2027-01-05' }),
      fu({ id: 3, dueOn: '2027-01-02' }),
      fu({ id: 4, state: 'done', completedAt: NOW - 100 }),
      fu({ id: 5, state: 'done', completedAt: NOW - 5 }),
      fu({ id: 6, dueOn: null, createdAt: NOW - 20 }),
    ];
    const { open, done } = panelFollowUps(list);
    expect(open.map((f) => f.id)).toEqual([3, 2, 6, 1]);
    expect(done.map((f) => f.id)).toEqual([5, 4]);
  });

  it('says who and when, with You for me', () => {
    const users = { 2: { id: 2, name: 'Hana Sato' } } as never;
    expect(followUpMeta(fu({ dueOn: '2027-01-02' }), { users, meId: 9 }).text).toBe('Hana Sato · due Sat 2 Jan');
    expect(followUpMeta(fu({ dueOn: '2027-01-02', overdue: true }), { users, meId: 9 })).toEqual({ text: 'Hana Sato · overdue since Sat 2 Jan', overdue: true });
    expect(followUpMeta(fu({ assigneeId: 9, dueOn: '2027-01-02' }), { users, meId: 9, today: '2027-01-03' })).toEqual({ text: 'You · overdue since Sat 2 Jan', overdue: true });
    expect(followUpMeta(fu({ state: 'done' }), { users, meId: 9 }).text).toBe('Hana Sato · done');
  });

  it('gathers a thread\'s follow-ups from the pool and the posts, leaving out removed ones', () => {
    const pool = { items: { 1: fu({ id: 1, state: 'done' }), 7: fu({ id: 7, threadId: 6 }) }, gone: { 3: true as const } };
    const got = threadFollowUps(5, pool, [[fu({ id: 1 }), fu({ id: 2 })], [fu({ id: 3 })]]);
    expect(got.map((f) => [f.id, f.state]).sort()).toEqual([[1, 'done'], [2, 'open']]);
  });
});

describe('linked', () => {
  it('puts GitHub issues and Notion pages newest first, https only', () => {
    const issue = { id: 1, threadId: 5, commentId: null, repo: 'acme/web', number: 42, url: 'https://github.com/acme/web/issues/42', title: 'Fix login', state: 'closed', stateReason: null, createdAt: NOW - 100 } as IssueLink;
    const page = (over: Partial<NotionPageLink>): NotionPageLink => ({ commentId: 2, url: 'https://notion.so/x', title: 'Notes', destination: 'Meeting notes', savedBy: 1, savedAt: NOW, ...over });
    const rows = linkedRows([issue], [page({}), page({ commentId: 3, url: 'http://notion.so/y' })]);
    expect(rows.map((r) => [r.head, r.title])).toEqual([['Notion · Meeting notes', 'Notes'], ['GitHub · acme/web#42 · Closed', 'Fix login']]);
  });
});

describe('summary', () => {
  const ready = (items: Comment[], hasNewer = false) => ({ items, status: 'ready', hasNewer });

  it('shows the newest closing comment, labelled AI summary or Conclusion', () => {
    const items = [comment({ id: 1, objIndex: 1, conclusion: true }), comment({ id: 2, objIndex: 4, conclusion: true, summary: true }), comment({ id: 3, objIndex: 5 })];
    expect(latestConclusion(items)?.id).toBe(2);
    expect(summaryView(thread({ closed: true }), ready(items), false)).toMatchObject({ kind: 'closed', label: 'AI summary' });
    expect(summaryView(thread({ closed: true }), ready([items[0]!]), false)).toMatchObject({ kind: 'closed', label: 'Conclusion' });
  });

  it('says Not closed yet, with the AI hint when summaries are on and a link after a reopen', () => {
    expect(summaryView(thread(), ready([]), true)).toEqual({ kind: 'open', hint: true, last: null });
    const reopened = summaryView(thread(), ready([comment({ id: 8, conclusion: true })]), false);
    expect(reopened).toMatchObject({ kind: 'open', hint: false, last: { id: 8 } });
  });

  it('waits for the newest page of a closed thread, and ignores deleted closing comments', () => {
    expect(summaryView(thread({ closed: true }), ready([], true), false).kind).toBe('loading');
    expect(summaryView(thread({ closed: true }), ready([comment({ conclusion: true, deleted: true } as Partial<Comment>)]), false).kind).toBe('closedBare');
  });
});
