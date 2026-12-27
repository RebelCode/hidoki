import type { Channel, Id, InboxAiReason, InboxBucket, InboxGroupBy, InboxReason, InboxSignal, InboxTriage, Thread } from '../api/types.ts';
import { t } from '../i18n/index.ts';

// The Inbox's groupings beyond Twist's dates (lib/threadGroups.ts): by channel, by why each thread is
// there, and by priority. Threads keep their order inside each section.

export interface InboxSection {
  key: string;
  label: string;
  ids: Id[];
}

export const BUCKETS: InboxBucket[] = ['needs_you', 'worth_reading', 'skim', 'low'];
const REASONS: InboxReason[] = ['approval', 'reminder', 'assigned', 'mention', 'direct', 'your_thread', 'participant', 'channel'];

export function bucketLabel(b: InboxBucket): string {
  switch (b) {
    case 'needs_you': return t('inbox.bucket.needsYou');
    case 'worth_reading': return t('inbox.bucket.worthReading');
    case 'skim': return t('inbox.bucket.skim');
    case 'low': return t('inbox.bucket.low');
  }
}

export function reasonLabel(r: InboxReason): string {
  switch (r) {
    case 'approval': return t('inbox.reason.approval');
    case 'reminder': return t('inbox.reason.reminder');
    case 'assigned': return t('inbox.reason.assigned');
    case 'mention': return t('inbox.reason.mention');
    case 'direct': return t('inbox.reason.direct');
    case 'your_thread': return t('inbox.reason.yourThread');
    case 'participant': return t('inbox.reason.participant');
    case 'channel': return t('inbox.reason.channel');
  }
}

function signalText(s: InboxSignal): string {
  switch (s) {
    case 'approval': return t('inbox.why.approval');
    case 'reminder': return t('inbox.why.reminder');
    case 'assigned': return t('inbox.why.assigned');
    case 'open_mention': return t('inbox.why.openMention');
    case 'question': return t('inbox.why.question');
    case 'direct': return t('inbox.why.direct');
    case 'your_thread': return t('inbox.why.yourThread');
    case 'participant': return t('inbox.why.participant');
    case 'favorite': return t('inbox.why.favorite');
    case 'busy': return t('inbox.why.busy');
    case 'channel': return t('inbox.why.channel');
    case 'automated': return t('inbox.why.automated');
    case 'muted': return t('inbox.why.muted');
    case 'read': return t('inbox.why.read');
  }
}

function aiText(r: InboxAiReason): string {
  switch (r) {
    case 'asks_you': return t('inbox.ai.asksYou');
    case 'decision': return t('inbox.ai.decision');
    case 'relevant': return t('inbox.ai.relevant');
    case 'fyi': return t('inbox.ai.fyi');
    case 'routine': return t('inbox.ai.routine');
    case 'automated': return t('inbox.ai.automated');
    case 'social': return t('inbox.ai.social');
    case 'resolved': return t('inbox.ai.resolved');
  }
}

// Each reason a thread is where it is, in the person's language, ending with the model's reason
// when it had a say. The Inbox's hover text and the Thread details panel share these words.
export function whyParts(tr: InboxTriage): string[] {
  const parts = tr.signals.map(signalText);
  if (tr.ai) parts.push(t('inbox.why.ai', { reason: aiText(tr.ai) }));
  return parts;
}

// "Needs you: Asks you a question" in the person's language, from the server's codes.
export function whyText(th: Thread): string | null {
  const tr = th.triage;
  if (!tr) return null;
  return `${bucketLabel(tr.bucket)}: ${whyParts(tr).join(' · ')}`;
}

// Threads the server didn't annotate (created here, or from an older server) sort as the rules would most often say.
const bucketOf = (th: Thread): InboxBucket => th.triage?.bucket ?? 'skim';
const reasonOf = (th: Thread): InboxReason => th.triage?.reason ?? 'channel';

export function groupInbox(ids: Id[], threads: Record<Id, Thread>, by: Exclude<InboxGroupBy, 'date'>, channels: Record<Id, Channel>): InboxSection[] {
  const sections = new Map<string, InboxSection>();
  for (const id of ids) {
    const th = threads[id];
    if (!th) continue;
    const key = by === 'priority' ? bucketOf(th) : by === 'reason' ? reasonOf(th) : `channel:${th.channelId}`;
    let s = sections.get(key);
    if (!s) {
      const label = by === 'priority' ? bucketLabel(bucketOf(th)) : by === 'reason' ? reasonLabel(reasonOf(th)) : channels[th.channelId]?.name ?? '';
      sections.set(key, (s = { key, label, ids: [] }));
    }
    s.ids.push(id);
  }
  const order: string[] = by === 'priority' ? BUCKETS : by === 'reason' ? REASONS : [];
  const list = [...sections.values()];
  return order.length ? list.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)) : list;
}
