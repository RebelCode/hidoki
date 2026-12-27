import { z } from 'zod';
import type { Method } from '../api/registry.ts';
import type { Dispatch, Dispatched } from '../mcp/tools.ts';

// The butler's action vocabulary: every change it can make, named by tool and arguments. A plan
// is a list of these, and a stored routine can replay one through runActions without the model.
// Each action is one REST call made with the person's own credential, so the route decides.

// What the apps send for "until I unmute" (2100-01-01).
export const MUTE_INDEFINITELY = 4_102_444_800;

const id = z.number().int().positive();
const time = z.number().int().positive();
const thread = { threadId: id };
const conversation = { conversationId: id };
const channel = { channelId: id };

export const ACTION_ARGS = {
  mark_thread_read: z.strictObject({ ...thread, objIndex: z.number().int().min(-1).optional() }),
  mark_thread_unread: z.strictObject({ ...thread, objIndex: z.number().int().min(0).optional() }),
  mark_thread_done: z.strictObject(thread),
  mark_thread_not_done: z.strictObject({ ...thread, reminderAt: time.optional() }),
  save_thread: z.strictObject(thread),
  unsave_thread: z.strictObject(thread),
  mute_thread: z.strictObject({ ...thread, until: time.optional() }),
  unmute_thread: z.strictObject(thread),
  mark_conversation_read: z.strictObject({ ...conversation, objIndex: z.number().int().min(-1).optional() }),
  mark_conversation_unread: z.strictObject({ ...conversation, objIndex: z.number().int().min(0).optional() }),
  mute_conversation: z.strictObject({ ...conversation, until: time.optional() }),
  unmute_conversation: z.strictObject(conversation),
  join_channel: z.strictObject(channel),
  leave_channel: z.strictObject(channel),
  mute_channel: z.strictObject({ ...channel, until: time.optional() }),
  unmute_channel: z.strictObject(channel),
  snooze: z.strictObject({ until: time }),
  clear_snooze: z.strictObject({}),
  set_away: z.strictObject({
    type: z.enum(['vacation', 'parental', 'sickleave', 'other']),
    from: time.nullable().optional(),
    to: time.nullable().optional(),
  }),
  clear_away: z.strictObject({}),
  // Writes outside Hidoki, to the Notion destination an admin set for the thread's channel; always confirmed.
  save_thread_to_notion: z.strictObject(thread),
} as const;

export type ActionName = keyof typeof ACTION_ARGS;
type Args<K extends ActionName> = z.output<(typeof ACTION_ARGS)[K]>;
export type ButlerAction = { [K in ActionName]: { tool: K; args: Args<K> } }[ActionName];

export const actionSchema = z.union(
  (Object.keys(ACTION_ARGS) as ActionName[]).map((tool) => z.strictObject({ tool: z.literal(tool), args: ACTION_ARGS[tool] })),
) as unknown as z.ZodType<ButlerAction>;

type Call = { method: Method; path: string; body?: unknown };
const post = (path: string, body: unknown = {}): Call => ({ method: 'POST', path, body });
const at = (objIndex: number | undefined) => (objIndex === undefined ? {} : { objIndex });

const CALLS: { [K in ActionName]: (a: Args<K>) => Call } = {
  mark_thread_read: (a) => post(`/threads/${a.threadId}/read`, at(a.objIndex)),
  mark_thread_unread: (a) => post(`/threads/${a.threadId}/unread`, at(a.objIndex)),
  mark_thread_done: (a) => post(`/threads/${a.threadId}/done`),
  mark_thread_not_done: (a) => post(`/threads/${a.threadId}/undone`, a.reminderAt === undefined ? {} : { reminderAt: a.reminderAt }),
  save_thread: (a) => post(`/threads/${a.threadId}/star`),
  unsave_thread: (a) => post(`/threads/${a.threadId}/unstar`),
  mute_thread: (a) => post(`/threads/${a.threadId}/mute`, { until: a.until ?? MUTE_INDEFINITELY }),
  unmute_thread: (a) => post(`/threads/${a.threadId}/mute`, { until: null }),
  mark_conversation_read: (a) => post(`/conversations/${a.conversationId}/read`, at(a.objIndex)),
  mark_conversation_unread: (a) => post(`/conversations/${a.conversationId}/unread`, at(a.objIndex)),
  mute_conversation: (a) => post(`/conversations/${a.conversationId}/mute`, { until: a.until ?? MUTE_INDEFINITELY }),
  unmute_conversation: (a) => post(`/conversations/${a.conversationId}/mute`, { until: null }),
  join_channel: (a) => post(`/channels/${a.channelId}/join`),
  leave_channel: (a) => post(`/channels/${a.channelId}/leave`),
  mute_channel: (a) => post(`/channels/${a.channelId}/mute`, { until: a.until ?? MUTE_INDEFINITELY }),
  unmute_channel: (a) => post(`/channels/${a.channelId}/mute`, { until: null }),
  snooze: (a) => ({ method: 'PUT', path: '/me/snooze', body: { until: a.until } }),
  clear_snooze: () => ({ method: 'DELETE', path: '/me/snooze' }),
  set_away: (a) => ({ method: 'PUT', path: '/me/away', body: { type: a.type, from: a.from ?? null, to: a.to ?? null } }),
  clear_away: () => ({ method: 'DELETE', path: '/me/away' }),
  save_thread_to_notion: (a) => post(`/threads/${a.threadId}/notion`),
};

export type Failure = { code: string; message: string };
export type StepResult = { ok: true; status: number } | { ok: false; status: number; error: Failure };

// Registry routes answer with a problem object, the older routes with { error: { code, message } }.
export function failureOf(res: Dispatched): Failure {
  const b = res.body && typeof res.body === 'object' ? res.body : {};
  return {
    code: String(b.code ?? b.error?.code ?? 'error'),
    message: String(b.detail ?? b.error?.message ?? b.title ?? 'The request failed'),
  };
}

export async function runAction(dispatch: Dispatch, action: ButlerAction): Promise<StepResult> {
  const call = (CALLS[action.tool] as (a: unknown) => Call)(action.args);
  const res = await dispatch(call);
  return res.status < 400 ? { ok: true, status: res.status } : { ok: false, status: res.status, error: failureOf(res) };
}

// One step after another, each reported; a failed step doesn't stop the ones after it.
export async function runActions(dispatch: Dispatch, actions: readonly ButlerAction[]): Promise<StepResult[]> {
  const out: StepResult[] = [];
  for (const action of actions) {
    try {
      out.push(await runAction(dispatch, action));
    } catch (err) {
      console.error('Butler step failed', err);
      out.push({ ok: false, status: 500, error: { code: 'internal', message: 'This step failed on the server' } });
    }
  }
  return out;
}

const get = async (dispatch: Dispatch, path: string) => {
  const res = await dispatch({ method: 'GET', path });
  return res.status < 400 ? res.body : null;
};
const live = (until: number | null | undefined) => (until && until > Date.now() / 1000 ? until : null);

// The action that puts things back as they are now, read before the change runs. Null when the
// change wouldn't alter anything, or the current state can't be read.
export async function undoFor(dispatch: Dispatch, action: ButlerAction): Promise<ButlerAction | null> {
  switch (action.tool) {
    // A page written to Notion stays there; Hidoki doesn't delete outside itself.
    case 'save_thread_to_notion': return null;
    case 'mark_thread_read': case 'mark_thread_unread': case 'mark_thread_done': case 'mark_thread_not_done':
    case 'save_thread': case 'unsave_thread': case 'mute_thread': case 'unmute_thread': {
      const t = await get(dispatch, `/threads/${action.args.threadId}`);
      if (!t) return null;
      const threadId = action.args.threadId;
      const read = t.lastReadObjIndex as number;
      const muted = live(t.mutedUntil);
      switch (action.tool) {
        case 'mark_thread_read': return read >= t.lastObjIndex ? null : { tool: 'mark_thread_unread', args: { threadId, objIndex: read + 1 } };
        case 'mark_thread_unread': return { tool: 'mark_thread_read', args: { threadId, objIndex: read } };
        case 'mark_thread_done': return t.done ? null : { tool: 'mark_thread_not_done', args: { threadId, ...(t.reminderAt ? { reminderAt: t.reminderAt as number } : {}) } };
        case 'mark_thread_not_done': return t.done ? { tool: 'mark_thread_done', args: { threadId } } : null;
        case 'save_thread': return t.starred ? null : { tool: 'unsave_thread', args: { threadId } };
        case 'unsave_thread': return t.starred ? { tool: 'save_thread', args: { threadId } } : null;
        default: return restoreMute(muted, action.tool === 'unmute_thread' ? null : action.args.until ?? MUTE_INDEFINITELY,
          { tool: 'unmute_thread', args: { threadId } }, (until) => ({ tool: 'mute_thread', args: { threadId, until } }));
      }
    }
    case 'mark_conversation_read': case 'mark_conversation_unread': case 'mute_conversation': case 'unmute_conversation': {
      const body = await get(dispatch, `/conversations/${action.args.conversationId}`);
      const c = body?.conversation;
      if (!c) return null;
      const conversationId = action.args.conversationId;
      const read = c.lastReadObjIndex as number;
      if (action.tool === 'mark_conversation_read') return read >= c.lastObjIndex ? null : { tool: 'mark_conversation_unread', args: { conversationId, objIndex: read + 1 } };
      if (action.tool === 'mark_conversation_unread') return { tool: 'mark_conversation_read', args: { conversationId, objIndex: read } };
      return restoreMute(live(c.mutedUntil), action.tool === 'unmute_conversation' ? null : action.args.until ?? MUTE_INDEFINITELY,
        { tool: 'unmute_conversation', args: { conversationId } }, (until) => ({ tool: 'mute_conversation', args: { conversationId, until } }));
    }
    case 'join_channel': case 'leave_channel': case 'mute_channel': case 'unmute_channel': {
      const ch = (await get(dispatch, `/channels/${action.args.channelId}`))?.channel;
      if (!ch) return null;
      const channelId = action.args.channelId;
      if (action.tool === 'join_channel') return ch.isMember ? null : { tool: 'leave_channel', args: { channelId } };
      if (action.tool === 'leave_channel') return ch.isMember ? { tool: 'join_channel', args: { channelId } } : null;
      // Muting a channel the person isn't in makes them a member, so undo leaves it again.
      if (!ch.isMember) return action.tool === 'mute_channel' ? { tool: 'leave_channel', args: { channelId } } : null;
      return restoreMute(live(ch.mutedUntil), action.tool === 'unmute_channel' ? null : action.args.until ?? MUTE_INDEFINITELY,
        { tool: 'unmute_channel', args: { channelId } }, (until) => ({ tool: 'mute_channel', args: { channelId, until } }));
    }
    case 'snooze': case 'clear_snooze': {
      const me = (await get(dispatch, '/auth/me'))?.user;
      if (!me) return null;
      const before = live(me.snoozeUntil);
      const after = action.tool === 'snooze' ? action.args.until : null;
      if (before === after) return null;
      return before ? { tool: 'snooze', args: { until: before } } : { tool: 'clear_snooze', args: {} };
    }
    case 'set_away': case 'clear_away': {
      const me = (await get(dispatch, '/auth/me'))?.user;
      if (!me) return null;
      const away = me.away as { type: 'vacation' | 'parental' | 'sickleave' | 'other'; from: number | null; to: number | null } | null;
      if (!away) return action.tool === 'clear_away' ? null : { tool: 'clear_away', args: {} };
      return { tool: 'set_away', args: { type: away.type, from: away.from, to: away.to } };
    }
  }
}

function restoreMute(before: number | null, after: number | null, unmute: ButlerAction, mute: (until: number) => ButlerAction): ButlerAction | null {
  if (before === after) return null;
  return before ? mute(before) : unmute;
}