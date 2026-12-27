import { useMemo } from 'react';
import { Link } from 'react-router';
import type { Id, PostInput, ScheduledKind, ScheduledPost, WorkspaceUser } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { restoreDraft, restoredFrom } from '../lib/composerBus.ts';
import { laterLabel } from '../lib/laterTimes.ts';
import { schedulePost } from '../store/scheduled.ts';
import { scheduledList, type State } from '../store/state.ts';
import { getState, useStore } from '../store/store.ts';
import { Icon } from '../ui/Icon.tsx';

// Send later for the views that hold a composer: what the composers call, and the note above one.
// Lists.tsx is in the first bundle and imports this, so nothing here may import the Composer.

export const scheduledPath = (ws: Id) => `/w/${ws}/saved/scheduled`;

// ---- Who a post would notify (besides me), for the "<Name>'s morning" option ----

const people = (s: State, ids: Iterable<Id>): WorkspaceUser[] => {
  const me = s.me?.id;
  return [...new Set(ids)].filter((id) => id !== me).map((id) => s.users[id]).filter((u): u is WorkspaceUser => !!u && !u.removed && !u.bot);
};
const groupMembers = (s: State, ids: Id[] | undefined) => (ids ?? []).flatMap((g) => s.groups.find((x) => x.id === g)?.userIds ?? []);

function explicit(s: State, input: PostInput): Id[] | null {
  const own = s.me?.id;
  const ids = [...(input.recipients ?? []), ...groupMembers(s, input.groups)];
  if (!input.recipients?.length && !input.groups?.length) return null;
  return ids.filter((id) => id !== own);
}

export function commentRecipients(threadId: Id) {
  return (input: PostInput): WorkspaceUser[] => {
    const s = getState();
    const t = s.threads[threadId];
    const chosen = explicit(s, input);
    if (input.notifyAudience === 'channel') return people(s, [...(chosen ?? []), ...(s.channels[t?.channelId ?? -1]?.memberIds ?? [])]);
    return people(s, chosen ?? t?.participants ?? []);
  };
}

export function threadRecipients(channelId: () => Id | undefined) {
  return (input: PostInput): WorkspaceUser[] => {
    const s = getState();
    const chosen = explicit(s, input);
    const ch = s.channels[channelId() ?? -1];
    if (input.notifyAudience === 'channel') return people(s, [...(chosen ?? []), ...(ch?.memberIds ?? [])]);
    return people(s, chosen ?? []);
  };
}

export function conversationRecipients(conversationId: Id) {
  return (): WorkspaceUser[] => {
    const s = getState();
    return people(s, s.conversations[conversationId]?.userIds ?? []);
  };
}

// ---- What the composers call ----

export function scheduleFor(ws: Id, place: { kind: ScheduledKind; channelId?: Id; threadId?: Id; conversationId?: Id; title?: string }, draftKey: string, restoreExtra?: () => void) {
  return async (input: PostInput, sendAt: number): Promise<void> => {
    await schedulePost(ws, { ...input, ...place, sendAt }, () => {
      restoreExtra?.();
      restoreDraft(draftKey, restoredFrom(input, getState().me?.id, place.channelId));
    });
  };
}

// ---- The note above a composer ----

const inPlace = (p: ScheduledPost, place: { threadId?: Id; conversationId?: Id; channelId?: Id }) =>
  place.threadId !== undefined ? p.kind === 'comment' && p.threadId === place.threadId
    : place.conversationId !== undefined ? p.kind === 'message' && p.conversationId === place.conversationId
      : p.kind === 'thread' && p.channelId === place.channelId;

export function ScheduledNote({ ws, threadId, conversationId, channelId }: { ws: Id; threadId?: Id; conversationId?: Id; channelId?: Id }) {
  const scheduled = useStore((s) => s.scheduled);
  const here = useMemo(() => scheduledList(scheduled).filter((p) => p.status !== 'failed' && inPlace(p, { threadId, conversationId, channelId })), [scheduled, threadId, conversationId, channelId]);
  if (!here.length) return null;
  const next = here[0]!.sendAt;
  const view = tr('scheduled.view');
  const lead = channelId !== undefined
    ? (here.length === 1 ? tr('scheduled.noteThread') : tr('scheduled.noteThreads', { count: here.length }))
    : here.length === 1 ? tr('scheduled.noteOne', { time: laterLabel(next) }) : tr('scheduled.noteMany', { count: here.length, time: laterLabel(next) });
  return (
    <Link className="scheduled-note" to={scheduledPath(ws)} aria-label={lead + ' · ' + view}>
      <Icon name="clock" />
      <span>{lead}</span>
      <span aria-hidden="true">·</span>
      <span className="scheduled-note-view">{view}</span>
    </Link>
  );
}

export function useHasScheduled(): boolean {
  return useStore((s) => Object.keys(s.scheduled.items).length > 0);
}
