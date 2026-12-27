import { afterEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { Run } from '../api/types.ts';
import { applyRunEvent, canStop, runChipText, stopRun } from './RunChip.tsx';
import { systemMessageText } from './SystemMessage.tsx';

const base: Run = {
  object: 'run', id: 7, agentId: 42, workspaceId: 1, trigger: 'mention', source: { type: 'comment', id: 9 }, threadId: 3, conversationId: null,
  channelId: 2, status: 'working', statusText: 'Reading the docs', plan: null, cancelRequested: false, chainDepth: 0, createdAt: 1000, claimedAt: 1001, finishedAt: null, updatedAt: 1001,
};

describe('runChipText', () => {
  it('says what the agent is doing', () => {
    expect(runChipText(base, 'Docs Bot', 1002)).toBe('Docs Bot is working: Reading the docs');
    expect(runChipText({ ...base, statusText: '' }, 'Docs Bot', 1002)).toBe('Docs Bot is working');
  });
  it("says when the agent hasn't picked the run up", () => {
    expect(runChipText({ ...base, status: 'pending', claimedAt: null }, 'Docs Bot', 1005)).toBe('Waiting for Docs Bot');
    expect(runChipText({ ...base, status: 'pending', claimedAt: null }, 'Docs Bot', 1011)).toBe("Docs Bot isn't responding");
  });
  it('shows stopping and waiting states', () => {
    expect(runChipText({ ...base, cancelRequested: true }, 'Docs Bot', 1002)).toBe('Stopping Docs Bot');
    expect(runChipText({ ...base, status: 'awaiting_input' }, 'Docs Bot', 1002)).toBe('Docs Bot is waiting for a reply');
  });
});

describe('canStop', () => {
  it('offers Stop only while the run is active and not already stopping', () => {
    expect(canStop(base)).toBe(true);
    expect(canStop({ ...base, status: 'pending' })).toBe(true);
    expect(canStop({ ...base, cancelRequested: true })).toBe(false);
    expect(canStop({ ...base, status: 'completed' })).toBe(false);
  });
});

describe('applyRunEvent', () => {
  it('adds, updates and drops runs as events arrive', () => {
    let runs = applyRunEvent([], { type: 'run.created', data: base });
    expect(runs.map((r) => r.id)).toEqual([7]);
    runs = applyRunEvent(runs, { type: 'run.updated', data: { ...base, statusText: 'Writing' } });
    expect(runs[0]!.statusText).toBe('Writing');
    runs = applyRunEvent(runs, { type: 'run.updated', data: { ...base, status: 'completed' } });
    expect(runs).toEqual([]);
    expect(applyRunEvent(runs, { type: 'comment.created', data: {} })).toEqual([]);
  });
});

describe('stopRun', () => {
  afterEach(() => setTransport({ fetch: (input, init) => globalThis.fetch(input, init) }));
  it('asks the server to stop the run', async () => {
    const calls: { url: string; method?: string }[] = [];
    setTransport({
      fetch: async (url, init) => {
        calls.push({ url, method: init.method });
        return new Response(JSON.stringify({ ...base, cancelRequested: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const run = await stopRun(7);
    expect(calls).toEqual([{ url: '/api/v1/runs/7/cancel', method: 'POST' }]);
    expect(run.cancelRequested).toBe(true);
  });
});

describe('the dispatch note', () => {
  it('says why dispatch stopped an agent', () => {
    expect(systemMessageText({ type: 'AGENT_DISPATCH_STOPPED', agentName: 'Dee Bot', reason: 'depth' })).toBe("Dee Bot wasn't started: too many agents were already handing work to each other here.");
    expect(systemMessageText({ type: 'AGENT_DISPATCH_STOPPED', agentName: 'Dee Bot', reason: 'rate' })).toBe("Dee Bot wasn't started: agents already ran too often in this thread in the last hour.");
  });
});
