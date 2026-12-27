import { makeApiApp } from '../api/testkit.ts';
import type { ModelRequest, ModelResponse, ToolResultBlock } from '../butler/model.ts';
import { localTime } from '../butler/agent.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';
import { newThread } from './threads.testkit.ts';
import { useButlerProvider } from './butler.ts';

// A small workspace and a scripted fake model for butler tests. Nothing leaves the process.

let seq = 0;
export const use = (name: string, input: Record<string, unknown> = {}) => ({ type: 'tool_use', id: `tu_${++seq}`, name, input });
export const tools = (...uses: ReturnType<typeof use>[]): ModelResponse => ({ content: uses, stopReason: 'tool_use' });
export const say = (text: string): ModelResponse => ({ content: [{ type: 'text', text }], stopReason: 'end_turn' });
const parse = (text: string) => {
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
};
export const results = (req: ModelRequest) => {
  const last = req.messages.at(-1)!;
  return (Array.isArray(last.content) ? last.content : []).filter((b): b is ToolResultBlock => b.type === 'tool_result').map((r) => ({ ...r, json: parse(r.content) }));
};
export const later = () => localTime('UTC', Math.floor(Date.now() / 1000) + 3600);
export async function world(config: Record<string, unknown> = {}) {
  const t = makeApiApp({ anthropicApiKey: 'test-key', ...config });
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com');
  const random = (await admin.post(`/workspaces/${ws}/channels`, { name: 'random', userIds: [bob.user.id] })).json.channel.id as number;
  const lounge = (await admin.post(`/workspaces/${ws}/channels`, { name: 'lounge' })).json.channel.id as number;
  const thread = await newThread(admin, random, { title: 'Standup notes' });
  const dm = (await admin.post(`/workspaces/${ws}/conversations`, { userIds: [bob.user.id], content: 'Hello' })).json.conversation.id as number;
  const seen: ModelRequest[] = [];
  const model = (turns: (ModelResponse | ((req: ModelRequest) => ModelResponse | Promise<ModelResponse>))[]) => {
    let i = 0;
    useButlerProvider(t.deps, {
      async send(req) {
        seen.push(JSON.parse(JSON.stringify({ ...req, signal: undefined })));
        const turn = turns[Math.min(i++, turns.length - 1)]!;
        return typeof turn === 'function' ? turn(req) : turn;
      },
    });
  };
  const execute = (client: Client, plan: string) => client.post(`/workspaces/${ws}/butler/plans/execute`, { plan });
  const ask = (client: Client, messages: { role: string; content: string }[] | string, wsId = ws) =>
    client.post(`/workspaces/${wsId}/butler`, { messages: typeof messages === 'string' ? [{ role: 'user', content: messages }] : messages });
  // Bob looks everything up, then makes one change.
  const lookups = () => tools(use('list_channels'), use('list_threads', { where: 'channel', channelId: random }), use('list_conversations'));
  return { t, execute, admin, adminId: user.id as number, bob: bob.client, bobId: bob.user.id as number, ws, random, lounge, thread, dm, seen, model, ask, lookups };
}

