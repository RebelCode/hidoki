import { request } from '../api/client.ts';
import type { Id } from '../api/types.ts';
import type { RoutineStep, StepResult } from './shortcuts.ts';

// The butler's two routes (server/src/routes/butler.ts). Everything that comes back from the model,
// the reply and each step's description, is shown as plain text, never as Markdown or HTML.

export type ButlerMessage = { role: 'user' | 'assistant'; content: string };
export type ButlerPlan = { id: string; token: string; expiresAt: number; steps: RoutineStep[] };
export type ButlerReply = { reply: string; executed: StepResult[]; undo: ButlerPlan | null; plan: ButlerPlan | null };

export const butlerApi = {
  ask: (ws: Id, messages: ButlerMessage[], threadId?: Id | null) =>
    request<ButlerReply>('POST', `/workspaces/${ws}/butler`, threadId ? { messages, threadId } : { messages }),
  execute: (ws: Id, plan: ButlerPlan) =>
    request<{ results: StepResult[] }>('POST', `/workspaces/${ws}/butler/plans/execute`, { plan: plan.token }).then((b) => b.results),
};
