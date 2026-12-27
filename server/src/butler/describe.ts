import { all, one, type DB } from '../db/db.ts';
import { canSeeChannel, canSeeConversation, canSeeThread } from '../permissions.ts';
import { MUTE_INDEFINITELY, type ButlerAction } from './actions.ts';

// A step's description, built here from the action and what the person can see, never taken from
// the client: a stored routine shows the person exactly what it will do.

export function whenIn(timezone: string, unix: number): string {
  const d = new Date(unix * 1000);
  const fmt = (timeZone: string) => new Intl.DateTimeFormat('en-GB', { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(d);
  try {
    return `${fmt(timezone)} (${timezone})`;
  } catch {
    return `${fmt('UTC')} (UTC)`;
  }
}

const AWAY_LABEL = { vacation: 'on vacation', parental: 'on parental leave', sickleave: 'on sick leave', other: 'away' } as const;

// A name from someone else, made inert for a description: control, format (bidi, zero-width) and
// separator characters go, double quotes become single so the name can't close its own quotes,
// and it's cut short so the whole description stays within a step's 200 characters.
const MAX_NAME = 60;
export function cleanName(name: string): string {
  const flat = name.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu, (c) => (/\s/.test(c) ? ' ' : ''))
    .replace(/["“”„‟«»]/g, "'").replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length > MAX_NAME ? chars.slice(0, MAX_NAME - 1).join('').trimEnd() + '…' : flat;
}
export const quoted = (name: string) => `"${cleanName(name)}"`;
export const channelLabel = (name: string) => `#${cleanName(name)}`;
const q = quoted;

export function describeAction(db: DB, userId: number, timezone: string, a: ButlerAction): string {
  const until = (t: number | undefined) => (t && t !== MUTE_INDEFINITELY ? ` until ${whenIn(timezone, t)}` : '');
  const thread = (id: number) => {
    const title = canSeeThread(db, userId, id) ? one<{ title: string }>(db, 'SELECT title FROM threads WHERE id = ?', id)?.title : undefined;
    return title !== undefined ? q(title) : `thread ${id}`;
  };
  const conversation = (id: number) => {
    if (!canSeeConversation(db, userId, id)) return `conversation ${id}`;
    const title = one<{ title: string | null }>(db, 'SELECT title FROM conversations WHERE id = ?', id)?.title;
    const others = all<{ name: string }>(db,
      'SELECT u.name FROM conversation_users cu JOIN users u ON u.id = cu.user_id WHERE cu.conversation_id = ? AND cu.user_id != ? ORDER BY u.name', id, userId);
    return `the conversation ${q(title || others.map((o) => o.name).join(', ') || 'Just you')}`;
  };
  const channel = (id: number) => {
    const name = canSeeChannel(db, userId, id) ? one<{ name: string }>(db, 'SELECT name FROM channels WHERE id = ?', id)?.name : undefined;
    return name !== undefined ? channelLabel(name) : `channel ${id}`;
  };
  switch (a.tool) {
    case 'mark_thread_read': return `Mark ${thread(a.args.threadId)} read`;
    case 'mark_thread_unread': return `Mark ${thread(a.args.threadId)} unread`;
    case 'mark_thread_done': return `Mark ${thread(a.args.threadId)} done`;
    case 'mark_thread_not_done': return `Move ${thread(a.args.threadId)} back to the inbox`;
    case 'save_thread': return `Save ${thread(a.args.threadId)}`;
    case 'unsave_thread': return `Remove ${thread(a.args.threadId)} from saved`;
    case 'mute_thread': return `Mute ${thread(a.args.threadId)}${until(a.args.until)}`;
    case 'unmute_thread': return `Unmute ${thread(a.args.threadId)}`;
    case 'mark_conversation_read': return `Mark ${conversation(a.args.conversationId)} read`;
    case 'mark_conversation_unread': return `Mark ${conversation(a.args.conversationId)} unread`;
    case 'mute_conversation': return `Mute ${conversation(a.args.conversationId)}${until(a.args.until)}`;
    case 'unmute_conversation': return `Unmute ${conversation(a.args.conversationId)}`;
    case 'join_channel': return `Join ${channel(a.args.channelId)}`;
    case 'leave_channel': return `Leave ${channel(a.args.channelId)}`;
    case 'mute_channel': return `Mute ${channel(a.args.channelId)}${until(a.args.until)}`;
    case 'unmute_channel': return `Unmute ${channel(a.args.channelId)}`;
    case 'snooze': return `Snooze notifications until ${whenIn(timezone, a.args.until)}`;
    case 'clear_snooze': return 'Turn notifications back on';
    case 'set_away': {
      const span = [a.args.from ? ` from ${whenIn(timezone, a.args.from)}` : '', a.args.to ? ` until ${whenIn(timezone, a.args.to)}` : ''].join('');
      return `Show you as ${AWAY_LABEL[a.args.type]}${span}`;
    }
    case 'clear_away': return 'Clear your away status';
    case 'save_thread_to_notion': return `Save notes on ${thread(a.args.threadId)} to Notion`;
  }
}
