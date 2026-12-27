import type { Comment, FollowUp, Id, InboxTriage, Thread, WorkspaceUser } from '../api/types.ts';
import { t } from '../i18n/index.ts';
import { MUTE_INDEFINITELY } from '../store/text.ts';
import { bucketLabel, whyParts } from './inboxView.ts';
import { dueStatus, personName } from './followUps.ts';
import { dayLabel, laterLabel } from './laterTimes.ts';
import type { IssueLink, NotionPageLink } from './integrations.ts';

// What the Thread details panel shows, worked out from the store so every section reads the same
// thread. The panel's layout and wording are the same on iOS and Mac (HidokiKit's ThreadDetailsText).

// Where the panel goes: beside the thread on wide screens, a drawer over it on tablets, a sheet on phones.
export type DetailsLayout = 'aside' | 'drawer' | 'sheet';
export const ASIDE_QUERY = '(min-width: 64rem)';
export const SHEET_QUERY = '(max-width: 47.99rem)';

export function detailsLayout(match: (query: string) => boolean): DetailsLayout {
  if (match(ASIDE_QUERY)) return 'aside';
  return match(SHEET_QUERY) ? 'sheet' : 'drawer';
}

// Whether the panel was open, kept on this device only. Only the wide layout reads it back, so a
// narrow window never opens a drawer over the next thread by itself.
const OPEN_KEY = 'hidoki.threadDetails.open';

export function rememberedOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function rememberOpen(open: boolean): void {
  try {
    if (open) localStorage.setItem(OPEN_KEY, '1');
    else localStorage.removeItem(OPEN_KEY);
  } catch {
    /* private mode: it lasts until reload */
  }
}

export interface PriorityView {
  // 'triage' shows the bucket; 'unknown' means the answer is still on its way (or failed).
  kind: 'triage' | 'done' | 'out' | 'unknown';
  title: string;
  detail: string;
  // "Muted until Tue 24 Dec, 09:00" when the thread is muted.
  muted: string;
}

export function mutedLine(mutedUntil: number | null | undefined, nowSec: number): string {
  if (!mutedUntil || mutedUntil <= nowSec) return '';
  return mutedUntil >= MUTE_INDEFINITELY ? t('threadDetails.muted') : t('threadDetails.mutedUntil', { date: laterLabel(mutedUntil) });
}

// `triage` is the server's answer for this thread when the panel asked (undefined until then).
export function priorityView(th: Pick<Thread, 'inInbox' | 'done' | 'mutedUntil' | 'triage'>, nowSec: number, triage?: InboxTriage | null): PriorityView {
  const muted = mutedLine(th.mutedUntil, nowSec);
  if (th.inInbox && th.done) return { kind: 'done', title: t('threadDetails.done'), detail: t('threadDetails.doneDetail'), muted };
  const tr = triage === undefined ? th.triage : triage;
  if (th.inInbox && tr) return { kind: 'triage', title: bucketLabel(tr.bucket), detail: whyParts(tr).join(' · '), muted };
  if (!th.inInbox || triage === null) return { kind: 'out', title: t('threadDetails.notInInbox'), detail: t('threadDetails.notInInboxDetail'), muted };
  return { kind: 'unknown', title: '', detail: '', muted };
}

// Open ones first, the soonest due first, then those with no date (oldest first); then completed
// ones, the most recently completed first.
export function panelFollowUps(list: FollowUp[]): { open: FollowUp[]; done: FollowUp[] } {
  const open = list.filter((f) => f.state !== 'done').sort((a, b) =>
    Number(!a.dueOn) - Number(!b.dueOn) || (a.dueOn ?? '').localeCompare(b.dueOn ?? '') || a.createdAt - b.createdAt || a.id - b.id);
  const done = list.filter((f) => f.state === 'done').sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0) || b.id - a.id);
  return { open, done };
}

// The follow-ups in a thread from the store's pool and the posts' own copies, newest copy winning.
export function threadFollowUps(threadId: Id, pool: { items: Record<Id, FollowUp>; gone: Record<Id, true> }, onPosts: (FollowUp[] | undefined)[]): FollowUp[] {
  const byId = new Map<Id, FollowUp>();
  for (const list of onPosts) for (const f of list ?? []) if (!pool.gone[f.id] && f.threadId === threadId) byId.set(f.id, pool.items[f.id] ?? f);
  for (const f of Object.values(pool.items)) if (f.threadId === threadId && !pool.gone[f.id]) byId.set(f.id, f);
  return [...byId.values()];
}

// "Hana Sato · due Fri 27 Dec", "You · overdue since Mon 23 Dec", "Hana Sato · done".
export function followUpMeta(f: FollowUp, o: { users: Record<Id, WorkspaceUser>; meId?: Id; today?: string }): { text: string; overdue: boolean } {
  const name = personName(f.assigneeId, o.users, o.meId);
  if (f.state === 'done') return { text: `${name} · ${t('threadDetails.metaDone')}`, overdue: false };
  if (!f.dueOn) return { text: name, overdue: false };
  const overdue = dueStatus(f, f.assigneeId === o.meId ? o.today : undefined) === 'overdue';
  return { text: `${name} · ${overdue ? t('followUps.overdueSince', { date: dayLabel(f.dueOn) }) : t('followUps.due', { date: dayLabel(f.dueOn) })}`, overdue };
}

// What a follow-up row says: its note, else the start of the post it's on.
export const followUpText = (f: FollowUp) => f.note.trim() || f.post?.snippet?.trim() || t('followUps.untitled');

export type LinkedRow =
  | { kind: 'github'; key: string; url: string; head: string; title: string; at: number }
  | { kind: 'notion'; key: string; url: string; head: string; title: string; at: number };

const https = (url: string) => /^https:\/\//i.test(url);

// GitHub issues and Notion pages, newest first. Links that aren't https are left out, as in the thread.
export function linkedRows(issues: IssueLink[], pages: NotionPageLink[]): LinkedRow[] {
  const rows: LinkedRow[] = [
    ...issues.filter((i) => https(i.url)).map((i) => ({
      kind: 'github' as const, key: 'g' + i.id, url: i.url, title: i.title, at: i.createdAt ?? 0,
      head: `GitHub · ${i.repo}#${i.number} · ${i.state === 'closed' ? t('threadDetails.issueClosed') : t('threadDetails.issueOpen')}`,
    })),
    ...pages.filter((p) => https(p.url)).map((p) => ({
      kind: 'notion' as const, key: 'n' + p.commentId, url: p.url, title: p.title, at: p.savedAt,
      head: p.destination ? `Notion · ${p.destination}` : 'Notion',
    })),
  ];
  return rows.sort((a, b) => b.at - a.at);
}

// The newest closing comment in what's loaded.
export function latestConclusion(items: Comment[] | undefined): Comment | null {
  let found: Comment | null = null;
  for (const c of items ?? []) if (c.conclusion && !c.deleted && c.id > 0 && (!found || c.objIndex > found.objIndex)) found = c;
  return found;
}

export type SummaryView =
  | { kind: 'closed'; comment: Comment; label: string }
  | { kind: 'closedBare' }
  | { kind: 'open'; hint: boolean; last: Comment | null }
  | { kind: 'loading' };

// Closed: the closing comment, with "AI summary" or "Conclusion". Open: "Not closed yet.", the hint
// about AI summaries when a model is set up, and a link to the last conclusion if it was reopened.
export function summaryView(th: Pick<Thread, 'closed'>, comments: { items: Comment[]; hasNewer?: boolean; status?: string } | undefined, summaries: boolean): SummaryView {
  const last = latestConclusion(comments?.items);
  if (!th.closed) return { kind: 'open', hint: summaries, last };
  if (last) return { kind: 'closed', comment: last, label: last.summary ? t('threadDetails.aiSummary') : t('threadDetails.conclusion') };
  if (!comments || comments.status !== 'ready' || comments.hasNewer) return { kind: 'loading' };
  return { kind: 'closedBare' };
}

// How many people show before "Show n more".
export const PEOPLE_SHOWN = 8;
// How many completed follow-ups show before "Show n done".
export const DONE_SHOWN = 3;
