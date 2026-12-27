import type { Id, Interaction, Part } from '../api/types.ts';
import { formatNumber, t } from '../i18n/index.ts';

// How a button or select on an agent's post behaves after a click (API-SPEC 3.12): a spinner until
// the agent answers, its message once it does, and a note if nothing comes back in 30 seconds.

export const INTERACTION_TIMEOUT_MS = 30_000;

export type ControlState =
  | { status: 'idle' }
  | { status: 'pending'; interactionId: Id | null }
  | { status: 'done' | 'error'; message: string | null }
  | { status: 'timeout' }
  | { status: 'stale' };

export type ControlEvent =
  | { type: 'click' }
  | { type: 'accepted'; interactionId: Id }
  | { type: 'answered'; interaction: Pick<Interaction, 'id' | 'status' | 'message'> }
  | { type: 'timeout' }
  | { type: 'stale' }
  | { type: 'failed' };

export function nextControlState(state: ControlState, ev: ControlEvent): ControlState {
  switch (ev.type) {
    case 'click':
      return { status: 'pending', interactionId: null };
    case 'accepted':
      return state.status === 'pending' ? { status: 'pending', interactionId: ev.interactionId } : state;
    case 'answered':
      if (state.status !== 'pending' && state.status !== 'timeout') return state;
      if (state.status === 'pending' && state.interactionId !== null && state.interactionId !== ev.interaction.id) return state;
      if (ev.interaction.status === 'pending') return state;
      return { status: ev.interaction.status, message: ev.interaction.message };
    case 'timeout':
      return state.status === 'pending' ? { status: 'timeout' } : state;
    case 'stale':
      return { status: 'stale' };
    case 'failed':
      return { status: 'idle' };
  }
}

export function controlNote(state: ControlState, agentName: string): string | null {
  switch (state.status) {
    case 'done':
    case 'error':
      return state.message;
    case 'timeout':
      return t('lib.interactions.noResponseFrom', { agentName });
    case 'stale':
      return t('lib.interactions.thisMessageChangedTry');
    default:
      return null;
  }
}

const KNOWN = new Set<string>(['text', 'tool_call', 'citation', 'card', 'actions', 'approval', 'poll']);

// Parts this client can draw; anything newer is skipped and the post falls back to its content.
export const knownParts = (parts: readonly Part[] | undefined): Part[] => (parts ?? []).filter((p) => p && KNOWN.has((p as { type: string }).type));

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

// A part's link, only when it's a plain http(s) URL: the server checks this too, but a link the
// client can't vouch for is shown as text rather than handed to href or window.open.
export function webLink(url: string | undefined): string | null {
  if (!url || !/^https?:\/\/[^\s\x00-\x1f\x7f]+$/i.test(url)) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export function formatDuration(ms: number): string {
  return ms < 1000 ? t('lib.interactions.milliseconds', { ms }) : t('lib.interactions.seconds', { s: formatNumber(ms / 1000, { minimumFractionDigits: ms < 10_000 ? 1 : 0, maximumFractionDigits: ms < 10_000 ? 1 : 0 }) });
}

// interaction.* realtime events, for the controls waiting on an answer.
const listeners = new Set<(i: Interaction) => void>();

export function onInteractionEvent(fn: (i: Interaction) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function emitInteractionEvent(data: unknown): void {
  const d = data as Partial<Interaction> | null;
  if (!d || typeof d.id !== 'number') return;
  listeners.forEach((fn) => fn(d as Interaction));
}
