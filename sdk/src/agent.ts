import type { Hidoki, ResponseOf } from './client.ts';
import { HidokiError } from './errors.ts';

type Run = ResponseOf<'getAgentInbox'> extends { runs: (infer R)[] } ? R : never;
type Plan = { title: string; status: 'pending' | 'in_progress' | 'done' | 'failed' }[];

// What a run handler works with: the run, and the writes that belong to it, each carrying the
// Hidoki-Run header so the server knows whom the agent is answering.
export type RunContext = {
  run: Run;
  generation: number;
  hidoki: Hidoki;
  // Tells people what the agent is doing; also extends the 60-second lease.
  progress(statusText: string, plan?: Plan | null): Promise<void>;
  // Posts the reply where the run came from: a comment on its thread or a message in its conversation.
  reply(content: string): Promise<unknown>;
  // A writer for a reply produced in pieces. write() collects chunks; finish() posts them as one
  // reply, once. (Streaming edits into the live post are Phase 3 on the server; this keeps the call
  // shape.)
  stream(): PostStream;
  // The scoped transcript of what the run is about.
  transcript(): Promise<unknown>;
};

export type PostStream = { write(chunk: string): void; finish(): Promise<unknown>; readonly text: string };

export type OnRunOptions = {
  signal?: AbortSignal;
  intervalMs?: number;
  // Called when a handler throws; the run is finished as failed either way.
  onError?: (err: unknown, run: Run) => void;
  // Opt in to showing something about a failure in the workspace. By default the run's status text
  // is a fixed "Handler failed", because error text can carry stack details, URLs with tokens or
  // internal hostnames.
  formatErrorStatus?: (err: unknown) => string;
  sleep?: (ms: number) => Promise<void>;
};

function failureStatus(err: unknown, format?: (err: unknown) => string): string {
  if (!format) return 'Handler failed';
  try {
    return format(err).slice(0, 200);
  } catch {
    return 'Handler failed';
  }
}

export function agentHelpers(hidoki: Hidoki) {
  // held collects the approvals a policy turned the handler's replies into.
  const context = (run: Run, generation: number, held: number[] = []): RunContext => {
    const linked = { headers: { 'Hidoki-Run': `${run.id};gen=${generation}` } };
    const reply = async (content: string) => {
      const out: unknown = await (run.threadId
        ? hidoki.call('createComment', { params: { id: run.threadId }, body: { content } }, linked)
        : hidoki.call('createMessage', { params: { id: run.conversationId! }, body: { content } }, linked));
      const approval = out as { object?: string; id?: number };
      if (approval?.object === 'approval' && typeof approval.id === 'number') held.push(approval.id);
      return out;
    };
    return {
      run, generation, hidoki,
      progress: async (statusText, plan) => void await hidoki.call('reportRunProgress', { params: { id: run.id }, body: { generation, statusText, ...(plan !== undefined ? { plan } : {}) } }),
      reply,
      stream() {
        let text = '';
        let done: Promise<unknown> | null = null;
        return {
          get text() { return text; },
          write(chunk) {
            if (done) throw new Error('The stream is finished');
            text += chunk;
          },
          finish: () => (done ??= reply(text)),
        };
      },
      transcript: () => run.threadId
        ? hidoki.tool('read_thread', { threadId: run.threadId })
        : hidoki.tool('read_conversation', { conversationId: run.conversationId }),
    };
  };

  // The generation this worker now holds, or null when another worker claimed the run first.
  const claim = async (id: number): Promise<number | null> => {
    try {
      const { generation } = await hidoki.call('claimRun', { params: { id }, body: {} });
      if (generation == null) throw new Error(`claimRun returned no generation for run ${id}`);
      return generation;
    } catch (err) {
      if (err instanceof HidokiError && err.status === 409) return null;
      throw err;
    }
  };

  // One pass over the inbox: claim each pending run, hand it to the handler, finish it as
  // completed when the handler returns and as failed when it throws. A reply a policy held waits
  // for the person's decision, which hands the run back to be claimed again and finished.
  async function processInbox(handler: (ctx: RunContext) => Promise<void>, onError?: OnRunOptions['onError'], formatErrorStatus?: OnRunOptions['formatErrorStatus']): Promise<number> {
    const inbox = await hidoki.call('getAgentInbox');
    let handled = 0;
    for (const run of inbox.runs) {
      if (run.status !== 'pending') continue;
      const generation = await claim(run.id);
      if (generation === null) continue;
      handled++;
      const held: number[] = [];
      try {
        await handler(context(run, generation, held));
        if (held.length) {
          const decided = await Promise.all(held.map((id) => hidoki.waitForApproval(id)));
          const next = await claim(run.id);
          const missed = decided.find((a) => (a as { status: string }).status !== 'executed') as { status: string } | undefined;
          if (next !== null) {
            await hidoki.call('finishRun', { params: { id: run.id }, body: { generation: next, status: missed ? 'failed' : 'completed', ...(missed ? { statusText: `Reply ${missed.status}` } : {}) } });
          }
          continue;
        }
        await hidoki.call('finishRun', { params: { id: run.id }, body: { generation, status: 'completed' } });
      } catch (err) {
        onError?.(err, run);
        await hidoki.call('finishRun', { params: { id: run.id }, body: { generation, status: 'failed', statusText: failureStatus(err, formatErrorStatus) } }).catch(() => {});
      }
    }
    return handled;
  }

  return {
    processInbox,
    // Runs the handler for every run that arrives, until the signal aborts.
    async onRun(handler: (ctx: RunContext) => Promise<void>, opts: OnRunOptions = {}): Promise<void> {
      const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      while (!opts.signal?.aborted) {
        const n = await processInbox(handler, opts.onError, opts.formatErrorStatus);
        if (!n) await sleep(opts.intervalMs ?? 2000);
      }
    },
  };
}

export type ApprovalRequest = {
  approval: ResponseOf<'createApproval'>;
  // Resolves when a person decides (or it expires or is withdrawn); the SDK polls getApproval.
  wait(opts?: { intervalMs?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<ResponseOf<'getApproval'>>;
};

export function approvalHelpers(hidoki: Hidoki) {
  return {
    // Asks people to approve a command. The command is stored exactly as sent and hashed; the
    // person decides against that hash.
    async request(workspaceId: number, body: { title: string; command: unknown; body?: string; expiresIn?: number; threadId?: number; conversationId?: number }, options?: { idempotencyKey?: string; headers?: Record<string, string> }): Promise<ApprovalRequest> {
      const approval = await hidoki.call('createApproval', { params: { ws: workspaceId }, body: body as never }, options);
      return { approval, wait: (opts) => hidoki.waitForApproval((approval as { id: number }).id, opts) };
    },
  };
}
