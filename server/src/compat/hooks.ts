import type { Context } from 'hono';
import type { HookFilter } from '../services/webhook-delivery.ts';
import { commentOut, messageOut, threadOut, type Obj } from './wire.ts';

// The Twist events a subscription can ask for, each the change of ours that carries the same object.
const EVENTS = {
  thread_added: 'thread.created', thread_updated: 'thread.updated',
  comment_added: 'comment.created', comment_updated: 'comment.updated',
  message_added: 'message.created', message_updated: 'message.updated',
};
export const TWIST_EVENTS: ReadonlyMap<string, string> = new Map(Object.entries(EVENTS));

// hooks/subscribe creates its webhook endpoint through createWebhookEndpoint, so that route's scopes,
// checks and audit row apply. The key is a symbol on the Hono env, which no HTTP request can set.
export const TWIST_HOOK = Symbol('twist-hook');
export const twistHookOf = (c: Context) => (c.env as { [TWIST_HOOK]?: HookFilter } | undefined)?.[TWIST_HOOK];

// Twist posts the object itself, with no envelope around it.
export function twistHookBody(publicUrl: string, type: string, data: Obj): Obj {
  const out = type.startsWith('thread.') ? threadOut : type.startsWith('comment.') ? commentOut : messageOut;
  return out({ publicUrl }, data);
}
