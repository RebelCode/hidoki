import { Hidoki, HidokiError, type ResponseOf } from '@hidoki/sdk';

type Run = ResponseOf<'getAgentInbox'>['runs'][number];
type Answer = (transcript: unknown) => Promise<string>;

// Answers the pending runs in the agent's inbox, one at a time, then returns. Call it from a webhook
// handler or on a timer. Two callers at once are fine: only one wins each claim.
export async function answerRuns(hidoki: Hidoki, answer: Answer) {
  const inbox = await hidoki.call('getAgentInbox');
  const failed: unknown[] = [];
  for (const run of inbox.runs) {
    // Only a pending run can be claimed. A working one is another worker's, and comes back as
    // pending if that worker dies and its lease lapses; an awaiting_input one waits for a person.
    if (run.status !== 'pending') continue;
    const generation = await claim(hidoki, run.id);
    if (generation === null) continue;
    await answerRun(hidoki, run, generation, answer).catch((err) => failed.push(err));
  }
  if (failed.length) throw new AggregateError(failed, `${failed.length} of the runs failed`);
}

// The generation this caller now holds, or null when another worker claimed the run first.
async function claim(hidoki: Hidoki, id: number): Promise<number | null> {
  try {
    const { generation } = await hidoki.call('claimRun', { params: { id }, body: {} });
    if (generation == null) throw new Error(`claimRun returned no generation for run ${id}`);
    return generation;
  } catch (err) {
    if (err instanceof HidokiError && err.status === 409) return null;
    throw err;
  }
}

async function answerRun(hidoki: Hidoki, run: Run, generation: number, answer: Answer) {
  const finish = (gen: number, status: 'completed' | 'failed', statusText?: string) =>
    hidoki.call('finishRun', { params: { id: run.id }, body: { generation: gen, status, ...(statusText ? { statusText } : {}) } });
  // The claim's lease lasts 60 seconds; progress renews it while the answer is being written.
  const renew = setInterval(() => void hidoki.call('reportRunProgress', { params: { id: run.id }, body: { generation } }).catch(() => {}), 20_000);
  let reply: unknown;
  try {
    await hidoki.call('reportRunProgress', { params: { id: run.id }, body: { generation, statusText: 'Reading' } });
    const content = await answer(run.threadId
      ? await hidoki.tool('read_thread', { threadId: run.threadId })
      : await hidoki.tool('read_conversation', { conversationId: run.conversationId }));
    // The Hidoki-Run header tells the server which run the write answers. The idempotency key gives
    // the run one reply: a second worker that claims it after a crash can't post another.
    const options = { idempotencyKey: `run-${run.id}-reply`, headers: { 'Hidoki-Run': `${run.id};gen=${generation}` } };
    reply = run.threadId
      ? await hidoki.call('createComment', { params: { id: run.threadId }, body: { content } }, options)
      : await hidoki.call('createMessage', { params: { id: run.conversationId! }, body: { content } }, options);
  } catch (err) {
    if (err instanceof HidokiError && err.code === 'idempotency_key_reused') return void await finish(generation, 'completed', 'Answered earlier');
    // A run someone stopped answers stale_run, and finishing it acknowledges the stop. A run whose
    // lease lapsed belongs to another worker now and refuses the finish, which is fine.
    await finish(generation, 'failed', 'Could not answer').catch(() => {});
    if (err instanceof HidokiError && err.code === 'stale_run') return;
    throw err;
  } finally {
    clearInterval(renew);
  }
  const held = reply as { object?: string; id: number };
  if (held.object !== 'approval') return void await finish(generation, 'completed');
  // A policy holds the reply for a person, and the run waits. The server posts it if they approve.
  // Their decision hands the run back as pending, so claim it again to close it.
  const decided = await hidoki.waitForApproval(held.id);
  const next = await claim(hidoki, run.id);
  if (next === null) return;
  await finish(next, decided.status === 'executed' ? 'completed' : 'failed', decided.status === 'executed' ? undefined : `Reply ${decided.status}`);
}
