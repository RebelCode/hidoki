type Row = Record<string, any>;

// One thread's comments or one conversation's messages: what Twist listed against what it returned.
export type Unit = { kind: 'comments' | 'messages'; missing: number; rows: Row[]; last?: number; startedAt?: number; lastAt?: number };

export type Shortage = { comments: number; messages: number; since: number | null };

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const least = (values: number[]) => values.reduce((a, b) => Math.min(a, b), Infinity);
const most = (values: number[]) => values.reduce((a, b) => Math.max(a, b), -Infinity);
const positions = (rows: Row[]) => rows.map((r) => r.obj_index).filter(num);

// comment_count counts the rows Twist lists, deleted ones included (they come back as tombstones), so
// fewer rows than that is a loss. More rows is a reply posted while the import ran. A count that's
// too high while every position up to last_obj_index came back is a stale count. The count can also be
// too low, or absent, so everything before the first position returned is missing whatever it says.
export function missingComments(thread: Row, rows: Row[]): number {
  const last = num(thread.last_obj_index) ? thread.last_obj_index : -1;
  const at = positions(rows);
  const before = at.length ? Math.max(0, least(at)) : rows.length ? 0 : last + 1;
  const short = num(thread.comment_count) ? Math.max(0, thread.comment_count - rows.length) : 0;
  if (!short || last < 0) return Math.max(short, before);
  const have = new Set(at);
  for (let i = 0; i <= last; i++) if (!have.has(i)) return Math.max(short, before);
  return 0;
}

// Conversations carry no count, only the last position. Those missing before the first or after the last
// one returned are a loss. Positions missing between two returned messages aren't counted here. They're not
// deleted messages, which come back as tombstones, so they're rare and most likely left out by the listing:
// the sync asks for them by position and reports what it doesn't get (sync/twist/history.ts).
export function missingMessages(conversation: Row, rows: Row[]): number {
  const last = num(conversation.last_obj_index) ? conversation.last_obj_index : -1;
  const at = positions(rows);
  if (!at.length) return last + 1;
  return Math.max(0, least(at)) + Math.max(0, last - most(at));
}

export const commentUnit = (t: Row, rows: Row[]): Unit =>
  ({ kind: 'comments', missing: missingComments(t, rows), rows, last: t.last_obj_index, startedAt: t.posted_ts, lastAt: t.last_updated_ts });

export const messageUnit = (c: Row, rows: Row[]): Unit =>
  ({ kind: 'messages', missing: missingMessages(c, rows), rows, last: c.last_obj_index, startedAt: c.created_ts, lastAt: c.last_active_ts });

// Whether everything this unit lacks can be older than the oldest post Twist returned anywhere.
function onlyOlder(u: Unit, oldest: number): boolean {
  const at = positions(u.rows);
  if (!at.length) return !num(u.lastAt) || u.lastAt <= oldest;
  return u.missing <= least(at) && (!num(u.last) || most(at) >= u.last) && (!num(u.startedAt) || u.startedAt <= oldest);
}

// A few posts can go missing for other reasons in a big workspace without hiding the pattern.
const CONSISTENT = 0.95;

export function shortageOf(units: Unit[]): Shortage {
  const sum = (list: Unit[]) => list.reduce((n, u) => n + u.missing, 0);
  const comments = sum(units.filter((u) => u.kind === 'comments'));
  const messages = sum(units.filter((u) => u.kind === 'messages'));
  const total = comments + messages;
  const oldest = least(units.map((u) => least(u.rows.map((r) => r.posted_ts).filter(num))));
  const since = total > 0 && Number.isFinite(oldest)
    && sum(units.filter((u) => u.missing && onlyOlder(u, oldest))) >= total * CONSISTENT ? oldest : null;
  return { comments, messages, since };
}

export function shortageText(s: Shortage): string | null {
  const count = (n: number, one: string) => (n ? [n.toLocaleString('en-US') + ' ' + one + (n === 1 ? '' : 's')] : []);
  const what = [...count(s.comments, 'comment'), ...count(s.messages, 'message')];
  if (!what.length) return null;
  const text = what.join(' and ') + (s.comments + s.messages === 1 ? ' is' : ' are') + ' missing';
  if (s.since === null) return text;
  const day = new Date(s.since * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  return text + '; the Twist account only returned comments and messages posted since ' + day;
}
