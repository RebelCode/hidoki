import type { Id } from '../api/types.ts';
import type { State } from '../store/state.ts';

type Ai = Pick<State, 'workspaces' | 'wsId'>;

// The workspace's AI switch, set by its admins. The server refuses every AI call while it's off; this
// only keeps the controls out of sight. A server from before the switch doesn't send it, and there AI
// follows the server's capabilities alone.
export const workspaceAi = (s: Ai, ws: Id | null = s.wsId): boolean => s.workspaces.find((w) => w.id === ws)?.aiEnabled !== false;

// The butler, polish and suggested follow-ups, for this person in the open workspace.
export const butlerOn = (s: Ai & Pick<State, 'butler'>): boolean => s.butler && workspaceAi(s);

// Drafted summaries when closing a thread.
export const summariesOn = (s: Ai & Pick<State, 'summaries'>): boolean => s.summaries && workspaceAi(s);
