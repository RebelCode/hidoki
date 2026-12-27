import type { Id, WebhookEndpoint, WebhookEvent } from '../../api/types.ts';
import { formatList, joinList, t as tr } from '../../i18n/index.ts';

const CHANGED_LABEL: Record<string, string> = {
  get 'thread.updated'() { return tr('admin.webhooks.changedThreads'); },
  get 'comment.updated'() { return tr('admin.webhooks.changedComments'); },
  get 'message.updated'() { return tr('admin.webhooks.changedDirectMessages'); },
};

export const EVENT_LABEL: Record<WebhookEvent, string> = {
  get 'thread.created'() { return tr('admin.webhooks.newThreads'); },
  get 'comment.created'() { return tr('admin.webhooks.newComments'); },
  get 'message.created'() { return tr('admin.webhooks.newDirectMessages'); },
};

const channelSummary = (ids: Id[], channelName: (id: Id) => string) =>
  (ids.length <= 2 ? joinList(ids.map((id) => '#' + channelName(id))) : tr('admin.webhooks.channelCount', { count: ids.length }));

// Who an endpoint hears from, in a line: its granted channels and conversations, or, for a hook
// made before grants existed, everything its admin can see. A Twist script's subscription names the
// person it hears as, since it follows what they can see.
export function grantSummary(e: WebhookEndpoint, channelName: (id: Id) => string, userName: (id: Id) => string): string {
  if (e.kind === 'twist') return tr('admin.webhooks.twistScript', { name: userName(e.ownerId) }) + ' · ' + twistReach(e, channelName);
  if (e.kind === 'legacy') return tr('admin.webhooks.everythingItsAdminCan');
  const channels = e.channelIds ?? [];
  const convs = e.conversationIds?.length ?? 0;
  const parts = [
    channels.length ? channelSummary(channels, channelName) : '',
    convs ? tr('admin.webhooks.conversationCount', { count: convs }) : '',
  ].filter(Boolean);
  return parts.length ? formatList(parts) : tr('admin.webhooks.workspaceEventsOnly');
}

function twistReach(e: WebhookEndpoint, channelName: (id: Id) => string): string {
  if (e.filter?.threadId) return tr('admin.webhooks.oneThread');
  if (e.filter?.conversationId) return tr('admin.webhooks.conversationCount', { count: 1 });
  const channels = e.filter?.channelId ? [e.filter.channelId] : e.channelIds;
  if (!channels) return tr('admin.webhooks.everythingTheyCan');
  return channelSummary(channels, channelName);
}

export const typeLabel = (t: string) => EVENT_LABEL[t as WebhookEvent] ?? CHANGED_LABEL[t] ?? t;
