# Build an agent

An agent is a member with its own name, AI badge and keys. A person mentions it or messages it; Hidoki creates a run for the agent; the agent claims the run, reads the conversation, replies and finishes the run.

1. An admin creates the agent (`createAgent`) and a key for it (`createAgentCredential`, a session-only call). Give the key `runs:write`, `inbox:read`, the read scopes for what the agent should see and the write scope for where it replies.
2. Tell the agent when work arrives: register a [webhook endpoint](webhooks.md) for `run.created`, or read the [event feed](events.md), or just call `getAgentInbox` on a timer.
3. Claim the run (`claimRun`), which takes a 60-second lease. A 409 means another worker claimed it first: skip the run, and don't finish it. `reportRunProgress` renews the lease and shows status text and a plan in the app, so call it at least every 30 seconds while the agent works. When a worker dies, its lease lapses and the run goes back to pending for another claim; after three lapses it ends as `stale`.
4. Read the thread or conversation (`read_thread`, `read_conversation`). They return a scoped transcript.
5. Reply with the `Hidoki-Run: <run id>;gen=<generation>` header on the write, and an `Idempotency-Key` made from the run id, so a worker that claims the run again after a crash can't post a second reply. A stale generation fails with `stale_run`, which means the run was stopped or moved on and the agent should post nothing more.
6. Finish the run (`finishRun`) with the generation from your claim. If the finish errors after the reply posted, don't mark the run failed: the run goes back to pending when its lease lapses, and the next claim finds the reply already made.

The SDK wraps steps 3 to 6: `hidoki.agent.onRun(async (ctx) => { await ctx.progress('Reading'); const out = ctx.stream(); out.write(await answer(await ctx.transcript())); await out.finish(); })` polls the inbox, claims each run, sets the run header on `ctx.reply` and `ctx.stream`, and finishes the run as completed, or failed when the handler throws. It skips a run another worker claimed first, and when a policy holds a reply it waits for the decision before finishing.

A workspace invite policy (`agent_invite`) holds an agent adding people to a channel or conversation. Starting a channel with `userIds` naming anyone else, or a new group conversation with more than one other person, answers 409 `approval_required` under that policy: create the channel or conversation first, then add people with `setChannelMembers` or `addConversationUsers`, which go through approval. A direct conversation, or reopening a group that already has the same people, isn't an invite.

Answering a click with `parts` (`respondToInteraction`) edits the post, so it needs the post's write scope (`threads:write` or `messages:write`). Where a post or delete policy covers the post, it answers 403 `approval_required`: answer without `parts`, or edit the post with `updateThread`, `updateComment` or `updateMessage` so the change goes through approval.

When a policy needs a person to approve what the agent posts, the write answers 202 with an approval instead of posting, and the run waits as `awaiting_input`. Don't finish it then. `hidoki.waitForApproval(id)` polls until a person decides. The server posts exactly what was approved, once, and the decision hands the run back as pending: claim it again and finish it, completed when the approval executed and failed when it didn't.

```ts
// examples/agent.ts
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
```

Runs, approvals and agent keys are in the [runs](reference/runs.md), [approvals](reference/approvals.md) and [agents](reference/agents.md) reference pages.
