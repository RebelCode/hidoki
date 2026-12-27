import { useEffect, useRef } from 'react';
import type { Id } from '../api/types.ts';
import { toast } from '../store/actions.ts';
import { t as tr } from '../i18n/index.ts';

export const LINK_TEXT = {
  get copyLink() { return tr('lib.links.copyLink'); },
  get copied() { return tr('lib.links.linkCopied'); },
  get thread() { return tr('lib.links.copyLinkToThread'); },
  get comment() { return tr('lib.links.copyLinkToComment'); },
  get message() { return tr('lib.links.copyLinkToMessage'); },
  get channel() { return tr('lib.links.copyLinkToChannel'); },
  get copyText() { return tr('lib.links.copyText'); },
  get failed() { return tr('lib.links.couldnTCopyTo'); },
} as const;

export interface ThreadRef { id: Id; workspaceId: Id; channelId: Id }
export interface ConversationRef { id: Id; workspaceId: Id }
export interface MessageRef { id: Id; workspaceId: Id; conversationId: Id }
export interface CommentRef { id: Id; workspaceId: Id; channelId: Id; threadId: Id }
export interface ChannelRef { id: Id; workspaceId: Id }

export const channelPath = (c: ChannelRef) => `/w/${c.workspaceId}/ch/${c.id}`;
export const threadPath = (t: ThreadRef) => `/w/${t.workspaceId}/ch/${t.channelId}/t/${t.id}`;
export const commentPath = (c: CommentRef) => `/w/${c.workspaceId}/ch/${c.channelId}/t/${c.threadId}#c${c.id}`;
export const conversationPath = (c: ConversationRef) => `/w/${c.workspaceId}/msg/${c.id}`;
export const messagePath = (m: MessageRef) => `/w/${m.workspaceId}/msg/${m.conversationId}#m${m.id}`;

const here = () => location.origin;

export const channelUrl = (c: ChannelRef, origin = here()) => origin + channelPath(c);
export const threadUrl = (t: ThreadRef, origin = here()) => origin + threadPath(t);
export const commentUrl = (c: CommentRef, origin = here()) => origin + commentPath(c);
export const conversationUrl = (c: ConversationRef, origin = here()) => origin + conversationPath(c);
export const messageUrl = (m: MessageRef, origin = here()) => origin + messagePath(m);

export type ClipboardWriter = (text: string) => Promise<void>;

async function defaultWriter(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // fall through to the selection-based copy
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  if (!ok) throw new Error(tr('lib.links.copyFailed'));
}

let writer: ClipboardWriter = defaultWriter;
let notify: (t: { message: string; tone?: 'error' }) => void = (t) => void toast(t);

export function setClipboardForTests(w: ClipboardWriter | null, n?: typeof notify): void {
  writer = w ?? defaultWriter;
  if (n) notify = n;
}

export async function copyToClipboard(text: string, confirmation: string): Promise<boolean> {
  try {
    await writer(text);
    notify({ message: confirmation });
    return true;
  } catch {
    notify({ tone: 'error', message: LINK_TEXT.failed });
    return false;
  }
}

export const copyThreadLink = (t: ThreadRef) => copyToClipboard(threadUrl(t), LINK_TEXT.copied);
export const copyCommentLink = (c: CommentRef) => copyToClipboard(commentUrl(c), LINK_TEXT.copied);
export const copyConversationLink = (c: ConversationRef) => copyToClipboard(conversationUrl(c), LINK_TEXT.copied);
export const copyMessageLink = (m: MessageRef) => copyToClipboard(messageUrl(m), LINK_TEXT.copied);
export const copyChannelLink = (c: ChannelRef) => copyToClipboard(channelUrl(c), LINK_TEXT.copied);
export const copyText = (text: string) => copyToClipboard(text, tr('lib.links.textCopied'));

export function useHashJump(hash: string, resetKey: Id, onMissing?: (hash: string) => void): void {
  const handled = useRef({ key: resetKey, hash });
  useEffect(() => {
    if (handled.current.key !== resetKey) handled.current = { key: resetKey, hash };
    if (handled.current.hash === hash) return;
    handled.current.hash = hash;
    if (!/^#[cm]\d+$/.test(hash)) return;
    const el = document.getElementById(hash.slice(1));
    if (el) el.scrollIntoView({ block: 'center' });
    else onMissing?.(hash);
  }, [hash, resetKey, onMissing]);
}
