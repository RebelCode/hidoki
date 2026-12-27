import type { Thread } from '../api/types.ts';
import type { IconName } from '../ui/Icon.tsx';
import { statusText } from '../views/channelText.ts';
import { draftStorageKey } from './drafts.ts';
import { toPlainText } from './mentions.ts';
import { isThreadUnread } from './unread.ts';
import { t as tr } from '../i18n/index.ts';

export interface RowStatus {
  key: 'pinned' | 'closed' | 'saved' | 'mentioned' | 'failed' | 'reminder';
  label: string;
  icon: IconName;
}

export function rowStatuses(t: Thread, mentioned: boolean, failed = false): RowStatus[] {
  const out: RowStatus[] = [];
  const unread = isThreadUnread(t);
  if (failed) out.push({ key: 'failed', label: statusText.failed, icon: 'alert' });
  // A Remind me brought it back (entry 22): a bell with the word, until it's marked done.
  if (t.reminderAt && !t.done) out.push({ key: 'reminder', label: tr('inbox.status.reminder'), icon: 'bell' });
  if (mentioned && unread) out.push({ key: 'mentioned', label: statusText.mentioned, icon: 'at' });
  if (t.pinned) out.push({ key: 'pinned', label: statusText.pinned, icon: 'pin' });
  if (t.closed) out.push({ key: 'closed', label: statusText.closed, icon: 'lock' });
  if (t.starred) out.push({ key: 'saved', label: unread ? statusText.unreadAndSaved : statusText.saved, icon: 'bookmark' });
  return out;
}

export function draftKeyForThread(id: number): string {
  return draftStorageKey('t' + id);
}

export function draftText(id: number, storage: Pick<Storage, 'getItem'> = localStorage): string {
  try {
    // Shown like a post's snippet: @Name for a mention, link text without its target, no Markdown marks.
    const raw = storage.getItem(draftKeyForThread(id)) ?? '';
    return toPlainText(raw) || raw.replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

export function hasDraft(id: number, storage: Pick<Storage, 'getItem'> = localStorage): boolean {
  return draftText(id, storage) !== '';
}
