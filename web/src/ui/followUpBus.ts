import type { FollowUp, FollowUpTargetType, Id } from '../api/types.ts';

// Opens the follow-up dialog from anywhere (a post's menu, a chip, a hotkey). The host in the shell
// renders it. create: a new follow-up on a post; due and reassign: change one.
export type FollowUpRequest =
  | {
    mode: 'create'; target: FollowUpTargetType; id: Id; author: Id | null; channelId?: Id; conversationId?: Id; existing?: FollowUp[];
    // From a suggested follow-up: the form starts filled in, the follow-up is marked as from a
    // suggestion, and onCreated hears when it is saved (the card marks its row created).
    prefill?: { note?: string; dueOn?: string | null; assigneeId?: Id | null };
    source?: 'suggestion';
    onCreated?: (f: FollowUp) => void;
  }
  | { mode: 'due' | 'reassign'; followUp: FollowUp };

type Opener = (req: FollowUpRequest) => void;
let opener: Opener | null = null;

export function setFollowUpOpener(fn: Opener | null): () => void {
  opener = fn;
  return () => {
    if (opener === fn) opener = null;
  };
}

export function openFollowUpDialog(req: FollowUpRequest): void {
  opener?.(req);
}
