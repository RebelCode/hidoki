import { z } from 'zod';
import { noteAudit, tagAuditPlan } from '../api/audit.ts';
import { syntheticOperation, type Target } from '../api/boundary.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { converse, data, newDataNonce, nowText, zoneOf } from '../butler/agent.ts';
import { actionSchema, runAction, runActions, undoFor, type ActionName } from '../butler/actions.ts';
import { ModelError, providerFor, type ModelProvider } from '../butler/model.ts';
import { aiEnabled, AiOffError, gated } from '../butler/workspace-ai.ts';
import { openPlan, signPlan, type SignedPlan } from '../butler/plans.ts';
import { one, run, tx } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import type { Api, Auth, Deps } from '../http.ts';
import { dispatcher } from '../mcp/server.ts';
import { canSeeThread, requireRole } from '../permissions.ts';
import { writeSummary } from '../butler/summary.ts';
import { MAX_POLISH_CHARS, polishText } from '../butler/polish.ts';
import { pollSummaryLines, refuseArchived, requireScope, requireThread, threadTarget, type ThreadRow } from './threads.ts';
import { suggestFollowUps, type Place } from '../butler/follow-ups.ts';
import { requireConversation } from '../services/conversations.ts';
import { notFound } from '../errors.ts';
import { RateLimiter } from '../ratelimit.ts';

// The butler (BUTLER.md): a person asks in plain language for changes to their own experience.
// It holds no privilege of its own: every lookup and change re-enters the REST API with the
// person's credential, marked as coming through the butler, so the routes decide and audit.

const MAX_TOTAL_CHARS = 24_000;
const ASKS_PER_WINDOW = 20;
const WINDOW_MS = 10 * 60 * 1000;

// model: the server's own, read only by butlerProvider(), which puts the workspace's AI switch in front.
// inFlight: people with an ask running; one at a time each.
type Runtime = { api: Api; model: ModelProvider | null; limiter: RateLimiter; inFlight: Set<number> };
const runtimes = new WeakMap<Deps, Runtime>();

export function installButler(deps: Deps, api: Api): void {
  runtimes.set(deps, {
    api,
    model: providerFor(deps.config),
    limiter: new RateLimiter(ASKS_PER_WINDOW, WINDOW_MS),
    inFlight: new Set(),
  });
}

const modelSet = (deps: Deps): boolean => !!runtimes.get(deps)?.model;

// The only way to the server's model, for every feature that uses it: null when the server has none or
// the workspace's AI switch is off, and the switch is checked again on each request.
export function butlerProvider(deps: Deps, workspaceId: number): ModelProvider | null {
  const model = runtimes.get(deps)?.model;
  return model && aiEnabled(deps.db, workspaceId) ? gated(model, deps.db, workspaceId) : null;
}

// Its own code, so an app can tell "an admin can turn this on" from a missing or forbidden object.
export const aiOffProblem = () => problem('forbidden', { code: 'ai_off', detail: 'AI is off for this workspace. An admin can turn it on in the workspace settings.' });

// Asked after the caller's membership and role, so only members learn how the switch is set.
function requireAi(deps: Deps, workspaceId: number): ModelProvider {
  const provider = butlerProvider(deps, workspaceId);
  if (!provider) throw aiOffProblem();
  return provider;
}

// Tests drive the butler with a fake model.
export function useButlerProvider(deps: Deps, provider: ModelProvider): void {
  runtimes.get(deps)!.model = provider;
}

const human = (u: UserRow) => ((u as { kind?: string }).kind ?? (u.bot ? 'integration' : 'human')) === 'human';

// A person signed in, or their own access token, by any surface (REST, MCP, a butler plan).
export const byPerson = (auth: Auth | null) => !!auth && (auth.credential.kind === 'session' || auth.credential.kind === 'pat') && human(auth.user);

// The same, called directly. Agent keys and OAuth apps don't drive the butler.
export const personal = (auth: Auth) => byPerson(auth) && !auth.credential.surface;

export const butlerAvailable = (deps: Pick<Deps, 'config'>, auth: Auth | null) =>
  !!(deps.config.anthropicApiKey || deps.config.butlerBaseUrl) && !!auth && personal(auth);

// Closing a thread can offer a summary wherever a model is set up, to people and agents alike.
export const summariesAvailable = (deps: Pick<Deps, 'config'>) => !!(deps.config.anthropicApiKey || deps.config.butlerBaseUrl);

// What may run without a confirm: marking one thread or conversation read, or saving one thread.
// Titles and names reach the model from other people and can steer it, so the only changes that run
// on their own are ones that hide nothing and are undone in a click. Mute, done and unread take
// something out of the person's sight, so they wait for a confirm like everything else.
const AUTO_RUN = new Set<ActionName>(['mark_thread_read', 'mark_conversation_read', 'save_thread']);

const DEFAULT_DEADLINE_MS = 60_000;

// Asks today (UTC) per person in the workspace, per person anywhere, on the whole server and per
// workspace, counted in the database so a restart doesn't reset them. The person's caps are checked
// first, so one member can't spend the whole workspace's budget, nor buy more by making workspaces.
export type Spent = { day: string; scopes: string[] };
type Cap = 'person' | 'account' | 'server' | 'workspace';

// One model call made for another feature counts as one ask against the same daily caps.
export function spendButlerAsk(deps: Deps, workspaceId: number, userId: number): Spent | Cap {
  const c = deps.config;
  return spendDailyAsk(deps.db, workspaceId, userId, {
    person: c.butlerDailyAsksPerPerson, account: c.butlerDailyAsksPerAccount, server: c.butlerDailyAsksServer, workspace: c.butlerDailyAsks,
  });
}
export function spendDailyAsk(db: Deps['db'], workspaceId: number, userId: number, limits: Record<Cap, number>): Spent | Cap {
  const day = new Date().toISOString().slice(0, 10);
  const scopes: Record<Cap, string> = { person: `u:${workspaceId}:${userId}`, account: `u:${userId}`, server: 's:all', workspace: `w:${workspaceId}` };
  return tx(db, () => {
    run(db, "DELETE FROM butler_ask_counts WHERE day < date('now', '-7 days')");
    const used = (scope: string) => one<{ asks: number }>(db, 'SELECT asks FROM butler_ask_counts WHERE scope = ? AND day = ?', scope, day)?.asks ?? 0;
    const full = (Object.keys(scopes) as Cap[]).find((cap) => used(scopes[cap]) >= limits[cap]);
    if (full) return full;
    for (const scope of Object.values(scopes)) {
      run(db, 'INSERT INTO butler_ask_counts (scope, day, asks) VALUES (?, ?, 1) ON CONFLICT(scope, day) DO UPDATE SET asks = asks + 1', scope, day);
    }
    return { day, scopes: Object.values(scopes) };
  });
}

// An ask that failed before the model answered at all (unreachable, an error status, a timeout)
// cost nothing, so it doesn't count.
export function refundDailyAsk(db: Deps['db'], spent: Spent): void {
  for (const scope of spent.scopes) run(db, 'UPDATE butler_ask_counts SET asks = max(asks - 1, 0) WHERE scope = ? AND day = ?', scope, spent.day);
}

const wsParams = z.object({ ws: z.coerce.number().int().positive() });

// The person's own credential marked as coming through the butler. No model needed: a stored
// routine replays its steps through this without one, whatever the workspace's AI switch says.
export function butlerDispatch(ctx: HandlerContext<any, any, any>, workspaceId: number) {
  const rt = runtimes.get(ctx.deps);
  if (!rt) throw problem('not-found', { detail: 'The butler is off on this server' });
  const auth = ctx.c.get('auth')!;
  if (!personal(auth)) throw problem('forbidden', { detail: "The butler works only for a signed-in person or that person's own access token" });
  ctx.authorize({ workspaceId });
  requireRole(ctx.deps.db, workspaceId, auth.user.id);
  const dispatch = dispatcher(rt.api, { auth: { ...auth, credential: { ...auth.credential, surface: 'butler' } }, env: ctx.c.env });
  return { rt, auth, dispatch };
}

function caller(ctx: HandlerContext<any, any, any>) {
  const rt = runtimes.get(ctx.deps);
  if (!rt?.model) throw problem('not-found', { detail: 'The butler is off on this server' });
  const workspaceId = ctx.input.params.ws as number;
  const { auth, dispatch } = butlerDispatch(ctx, workspaceId);
  return { rt, auth, workspaceId, dispatch, provider: requireAi(ctx.deps, workspaceId) };
}

const stepSchema = z.object({ action: actionSchema, description: z.string() });
const planSchema = z.object({ id: z.string(), token: z.string(), expiresAt: z.number(), steps: z.array(stepSchema) });
const resultFields = { ok: z.boolean(), status: z.number(), error: z.object({ code: z.string(), message: z.string() }).optional() };
const planOut = (p: SignedPlan) => ({ id: p.id, token: p.token, expiresAt: p.expiresAt, steps: p.steps });

// One audit row per ask that reached the model: who, where, which backend, how many rounds and tool
// calls, and how it ended. Never the text of the conversation.
function auditAsk(ctx: HandlerContext<any, any, any>, workspaceId: number, status: string, detail: Record<string, unknown>) {
  const { config } = ctx.deps;
  noteAudit(ctx.requestId, {
    status, workspaceId, targetType: 'workspace', targetId: workspaceId,
    detail: { backend: config.butlerBaseUrl ? 'openai-compatible' : 'anthropic', model: config.butlerModel, ...detail },
  });
  ctx.deps.boundary.mutate({
    operation: syntheticOperation('askButler'), credential: ctx.credential && { ...ctx.credential, surface: 'butler' }, user: ctx.user,
    target: { type: 'workspace', id: workspaceId, workspaceId }, delegation: null, requestId: ctx.requestId,
  }, () => undefined);
}

const ask = defineRoute({
  operationId: 'askButler',
  method: 'POST',
  path: '/workspaces/:ws/butler',
  summary: 'Ask the butler to change your own experience in plain language',
  tags: ['butler'],
  stability: 'beta',
  mutating: false,
  // The closest scope to what the butler does: it changes the person's read, inbox and mute state.
  scopes: ['inbox:write'],
  params: wsParams,
  body: z.object({
    messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(4000) })).min(1).max(40),
    // The thread the person has open, so "this thread" means it.
    threadId: z.number().int().positive().optional(),
  }),
  responses: {
    200: z.object({
      object: z.literal('butler_reply'),
      reply: z.string(),
      executed: z.array(stepSchema.extend(resultFields)),
      undo: planSchema.nullable(),
      plan: planSchema.nullable(),
    }),
  },
  problems: ['not-found', 'forbidden', 'rate-limited', 'too-large', 'busy'],
  handler: async (ctx) => {
    const { auth, workspaceId, dispatch, provider, rt } = caller(ctx);
    const { db } = ctx.deps;
    const messages = ctx.input.body.messages;
    if (messages[0]!.role !== 'user' || messages.at(-1)!.role !== 'user') {
      throw problem('bad-request', { detail: 'The conversation starts and ends with a message from the person' });
    }
    if (messages.reduce((n, m) => n + m.content.length, 0) > MAX_TOTAL_CHARS) {
      throw problem('too-large', { detail: 'The conversation is too long; start a new one' });
    }
    const user = auth.user;
    if (rt.inFlight.has(user.id)) {
      throw problem('rate-limited', { detail: 'The butler is still working on your last request', headers: { 'retry-after': '5' } });
    }
    if (!rt.limiter.hit('butler', String(user.id))) {
      throw problem('rate-limited', { detail: 'You have asked the butler a lot just now; try again in a few minutes', headers: { 'retry-after': '60' } });
    }
    const { butlerDailyAsks, butlerDailyAsksPerPerson, butlerDailyAsksPerAccount, butlerDailyAsksServer } = ctx.deps.config;
    const spent = spendDailyAsk(db, workspaceId, user.id, {
      person: butlerDailyAsksPerPerson, account: butlerDailyAsksPerAccount, server: butlerDailyAsksServer, workspace: butlerDailyAsks,
    });
    if (spent === 'person') throw problem('rate-limited', { detail: `You've used your ${butlerDailyAsksPerPerson} butler requests for today; try again tomorrow` });
    if (spent === 'account') throw problem('rate-limited', { detail: `You've used your ${butlerDailyAsksPerAccount} butler requests for today across all your workspaces; try again tomorrow` });
    if (spent === 'server') throw problem('rate-limited', { detail: 'The butler has used all its requests for today on this server; try again tomorrow' });
    if (spent === 'workspace') throw problem('rate-limited', { detail: `This workspace has used its ${butlerDailyAsks} butler requests for today; try again tomorrow` });
    const budget: Spent = spent;
    rt.inFlight.add(user.id);
    try {
      return await answer();
    } finally {
      rt.inFlight.delete(user.id);
    }

    async function answer() {
    const timezone = zoneOf(user.timezone || 'UTC');
    const workspace = one<{ name: string }>(db, 'SELECT name FROM workspaces WHERE id = ?', workspaceId)!;
    const nonce = newDataNonce();
    const open = ctx.input.body.threadId === undefined ? undefined
      : one<{ id: number; title: string }>(db, 'SELECT id, title FROM threads WHERE id = ? AND workspace_id = ? AND deleted = 0', ctx.input.body.threadId, workspaceId);
    const openThread = open && canSeeThread(db, user.id, open.id) ? open : undefined;
    const context = `The person: ${data(nonce, user.name)} (user id ${user.id}), timezone ${timezone}. Workspace: ${data(nonce, workspace.name)} (id ${workspaceId}). Now: ${nowText(timezone)}.`
      + (openThread ? ` The person has this thread open: ${data(nonce, openThread.title)} (thread id ${openThread.id}).` : '');
    // One deadline for the whole ask, every model round and lookup included.
    const deadline = AbortSignal.timeout(provider.deadlineMs ?? DEFAULT_DEADLINE_MS);
    const signal = AbortSignal.any([ctx.c.req.raw.signal, deadline]);
    let answered = 0;
    const counting = { ...provider, send: async (req: Parameters<ModelProvider['send']>[0]) => {
      const res = await provider.send(req);
      answered++;
      return res;
    } };
    let outcome;
    try {
      outcome = await converse({ provider: counting, dispatch, workspaceId, userId: user.id, timezone, nonce, context, messages, signal, openThreadId: openThread?.id });
    } catch (err) {
      // Only a request that provably never reached the model gives its count back.
      if (!answered && err instanceof ModelError && err.unreached) refundDailyAsk(db, budget);
      const outcome = deadline.aborted ? 'timeout' : 'error';
      auditAsk(ctx, workspaceId, outcome, { outcome });
      if (err instanceof AiOffError) throw aiOffProblem();
      if (deadline.aborted) throw problem('busy', { detail: 'The butler took too long; try a narrower request' });
      if (err instanceof ModelError) throw problem('busy', { detail: "The butler couldn't get an answer just now; try again" });
      throw err;
    }
    const counts = { rounds: outcome.rounds, toolCalls: outcome.toolCalls };
    const body = { object: 'butler_reply' as const, reply: outcome.reply, executed: [] as unknown[], undo: null as unknown, plan: null as unknown };
    const steps = outcome.proposals.map(({ action, description }) => ({ action, description }));
    if (!steps.length) {
      auditAsk(ctx, workspaceId, 'ok', { ...counts, outcome: 'reply', steps: 0 });
      return { body };
    }
    // One change to one thread or conversation runs now with an undo; anything else waits for a confirm.
    if (outcome.finished && steps.length === 1 && AUTO_RUN.has(steps[0]!.action.tool) && !outcome.proposals[0]!.confirm) {
      const step = steps[0]!;
      const undo = await undoFor(dispatch, step.action);
      // The step's audit row names this ask's request id as its plan.
      tagAuditPlan(ctx.requestId);
      const result = await runAction(dispatch, step.action);
      tagAuditPlan(null);
      auditAsk(ctx, workspaceId, 'ok', { ...counts, outcome: 'executed', steps: 1 });
      body.executed = [{ ...step, ...result }];
      if (result.ok && undo) body.undo = planOut(signPlan(db, { userId: user.id, workspaceId, steps: [{ action: undo, description: `Undo: ${step.description}` }] }));
      return { body };
    }
    const plan = signPlan(db, { userId: user.id, workspaceId, steps });
    body.plan = planOut(plan);
    auditAsk(ctx, workspaceId, 'ok', { ...counts, outcome: 'plan', steps: steps.length, planId: plan.id });
    return { body };
    }
  },
});

const REFUSED = {
  invalid: ['bad-request', "This plan isn't valid here"],
  expired: ['conflict', 'This plan has expired; ask the butler again'],
  spent: ['conflict', 'This plan has already run'],
} as const;

const execute = defineRoute({
  operationId: 'executeButlerPlan',
  method: 'POST',
  path: '/workspaces/:ws/butler/plans/execute',
  summary: 'Run a plan or an undo the butler signed, step by step',
  tags: ['butler'],
  stability: 'beta',
  mutating: false,
  scopes: ['inbox:write'],
  params: wsParams,
  body: z.object({ plan: z.string().min(1).max(500_000) }),
  responses: {
    200: z.object({ object: z.literal('butler_plan_result'), results: z.array(stepSchema.extend(resultFields)) }),
  },
  problems: ['not-found', 'forbidden', 'bad-request', 'conflict'],
  handler: async (ctx) => {
    const { auth, workspaceId, dispatch } = caller(ctx);
    const opened = openPlan(ctx.deps.db, ctx.input.body.plan, { userId: auth.user.id, workspaceId });
    if (!opened.ok) {
      const [slug, detail] = REFUSED[opened.reason];
      throw problem(slug, { detail });
    }
    tagAuditPlan(opened.id);
    const results = await runActions(dispatch, opened.steps.map((s) => s.action));
    tagAuditPlan(null);
    return { body: { object: 'butler_plan_result', results: opened.steps.map((s, i) => ({ ...s, ...results[i]! })) } };
  },
});

// The model drafts a thread's closing summary. It spends the same budgets as an ask (one at a time per
// person, the rate window, the daily caps) and counts as one ask. The caller has already checked the
// person may close this thread; this only checks that a model is there and the budgets allow it.
type CallFailure = 'no-model' | 'ai-off' | 'busy' | 'limit' | 'failed';
export type CallOutcome<T> = { ok: true; value: T } | { ok: false; reason: CallFailure };
export type SummaryOutcome = { ok: true; text: string } | { ok: false; reason: CallFailure };

export async function draftSummary(ctx: HandlerContext<any, any, any>, thread: ThreadRow): Promise<SummaryOutcome> {
  const out = await oneCall(ctx, thread.workspace_id, 'The person closing the thread', (provider, context, nonce, signal) =>
    writeSummary(provider, { db: ctx.deps.db, thread, context, nonce, signal }));
  return out.ok ? { ok: true, text: out.value } : out;
}

// One model call (a summary, a polish, suggested follow-ups), on the butler's budgets and counted as
// one ask. write answers null or an empty string when the model's answer can't be used.
async function oneCall<T>(ctx: HandlerContext<any, any, any>, workspaceId: number, who: string,
  write: (provider: ModelProvider, context: string, nonce: string, signal: AbortSignal) => Promise<T | null>): Promise<CallOutcome<T>> {
  const rt = runtimes.get(ctx.deps);
  if (!rt?.model) return { ok: false, reason: 'no-model' };
  const provider = butlerProvider(ctx.deps, workspaceId);
  if (!provider) return { ok: false, reason: 'ai-off' };
  const { db, config } = ctx.deps;
  const user = ctx.user!;
  if (rt.inFlight.has(user.id) || !rt.limiter.hit('butler', String(user.id))) return { ok: false, reason: 'busy' };
  const spent = spendDailyAsk(db, workspaceId, user.id, {
    person: config.butlerDailyAsksPerPerson, account: config.butlerDailyAsksPerAccount, server: config.butlerDailyAsksServer, workspace: config.butlerDailyAsks,
  });
  if (typeof spent === 'string') return { ok: false, reason: 'limit' };
  rt.inFlight.add(user.id);
  try {
    const nonce = newDataNonce();
    const workspace = one<{ name: string }>(db, 'SELECT name FROM workspaces WHERE id = ?', workspaceId)!;
    const timezone = zoneOf(user.timezone || 'UTC');
    const context = `${who}: ${data(nonce, user.name)}. Workspace: ${data(nonce, workspace.name)}. Now: ${nowText(timezone)}.`;
    const deadline = AbortSignal.timeout(provider.deadlineMs ?? DEFAULT_DEADLINE_MS);
    let answered = false;
    try {
      const counting = { ...provider, send: async (req: Parameters<ModelProvider['send']>[0]) => {
        const res = await provider.send(req);
        answered = true;
        return res;
      } };
      const value = await write(counting, context, nonce, AbortSignal.any([ctx.c.req.raw.signal, deadline]));
      return value === null || value === '' ? { ok: false, reason: 'failed' } : { ok: true, value };
    } catch (err) {
      if (!answered && err instanceof ModelError && err.unreached) refundDailyAsk(db, spent);
      return { ok: false, reason: err instanceof AiOffError ? 'ai-off' : 'failed' };
    }
  } finally {
    rt.inFlight.delete(user.id);
  }
}

export const summaryProblem = (reason: CallFailure) =>
  reason === 'no-model' ? problem('not-found', { detail: 'No model is set up on this server to write summaries' })
    : reason === 'ai-off' ? aiOffProblem()
    : reason === 'failed' ? problem('busy', { detail: "The summary couldn't be written just now; try again" })
      : problem('rate-limited', {
        detail: reason === 'limit' ? "You've used your butler requests for today; try again tomorrow" : 'A summary or butler request is still running; try again in a few seconds',
        headers: { 'retry-after': '5' },
        // reason tells the daily cap (try tomorrow) from a busy moment (try in a few seconds).
        extra: { reason: reason === 'limit' ? 'daily_limit' : 'busy' },
      });

const summarise = defineRoute({
  operationId: 'draftThreadSummary',
  method: 'POST',
  path: '/threads/:id/summary',
  summary: "Have the model draft a summary of a thread, for the comment that closes it",
  tags: ['threads'],
  stability: 'beta',
  mutating: false,
  mcp: true,
  scopes: ['threads:write'],
  params: z.object({ id: z.coerce.number().int().positive() }),
  responses: { 200: z.object({ object: z.literal('thread_summary'), summary: z.string() }) },
  problems: ['not-found', 'forbidden', 'rate-limited', 'busy'],
  handler: async (ctx) => {
    const { db } = ctx.deps;
    const user = ctx.user!;
    const thread = requireThread(db, user.id, ctx.input.params.id);
    ctx.authorize(threadTarget(thread));
    // The same bar as closing the thread: guests can't, and an archived channel is read-only.
    requireRole(db, thread.workspace_id, user.id, 'USER');
    refuseArchived(db, thread.channel_id);
    const out = await draftSummary(ctx, thread);
    if (!out.ok && (out.reason === 'no-model' || out.reason === 'ai-off')) throw summaryProblem(out.reason);
    ctx.deps.boundary.mutate({
      operation: syntheticOperation('draftThreadSummary'), credential: ctx.credential, user, target: threadTarget(thread), delegation: null, requestId: ctx.requestId,
    }, () => noteAudit(ctx.requestId, { status: out.ok ? 'ok' : out.reason, detail: { kind: 'summary', model: ctx.deps.config.butlerModel } }));
    if (!out.ok) throw summaryProblem(out.reason);
    // The polls' results go at the end, whatever the model wrote. The poll closes when the thread does.
    const summary = [out.text, ...pollSummaryLines(db, thread.id)].join('\n\n');
    return { body: { object: 'thread_summary' as const, summary } };
  },
});

// The person's own draft, rewritten for them to read in the composer before they post it. Only a person
// signed in (or their own token) and only where a model is set up: with none, nothing is sent anywhere.
const polish = defineRoute({
  operationId: 'polishDraft',
  method: 'POST',
  path: '/workspaces/:ws/polish',
  summary: 'Have the model rewrite your draft concisely, keeping its meaning, language, links and mentions',
  tags: ['butler'],
  stability: 'beta',
  mutating: false,
  scopes: ['inbox:write'],
  params: wsParams,
  body: z.object({ text: z.string().trim().min(1).max(MAX_POLISH_CHARS) }),
  responses: { 200: z.object({ object: z.literal('polished_draft'), text: z.string() }) },
  problems: ['not-found', 'forbidden', 'rate-limited', 'busy'],
  handler: async (ctx) => {
    const workspaceId = ctx.input.params.ws as number;
    if (!modelSet(ctx.deps)) throw problem('not-found', { detail: 'No model is set up on this server to polish drafts' });
    const auth = ctx.c.get('auth')!;
    if (!personal(auth)) throw problem('forbidden', { detail: "Polishing works only for a signed-in person or that person's own access token" });
    ctx.authorize({ workspaceId });
    requireRole(ctx.deps.db, workspaceId, auth.user.id);
    requireAi(ctx.deps, workspaceId);
    const out = await oneCall(ctx, workspaceId, 'The person writing the draft', (provider, context, nonce, signal) =>
      polishText(provider, { text: ctx.input.body.text, context, nonce, signal }));
    // Like a summary, a polish is one audit row (never the text): noteAudit alone only lands inside a boundary write.
    ctx.deps.boundary.mutate({
      operation: syntheticOperation('polishDraft'), credential: ctx.credential, user: ctx.user, target: { type: 'workspace', id: workspaceId, workspaceId }, delegation: null, requestId: ctx.requestId,
    }, () => noteAudit(ctx.requestId, { status: out.ok ? 'ok' : out.reason, workspaceId, targetType: 'workspace', targetId: workspaceId, detail: { kind: 'polish', model: ctx.deps.config.butlerModel } }));
    if (!out.ok) {
      throw out.reason === 'failed' ? problem('busy', { detail: "The draft couldn't be polished just now; try again" })
        : summaryProblem(out.reason);
    }
    return { body: { object: 'polished_draft' as const, text: out.value } };
  },
});

// Suggested follow-ups (butler/follow-ups.ts): the model reads a thread or a conversation and proposes
// follow-ups for the person who asked to review. Nothing is stored or created here; each one a person
// chooses to create goes through createFollowUp like one made by hand. People only, like polish:
// agents create follow-ups directly and must not spend people's daily asks.
const suggestionSchema = z.object({
  text: z.string(),
  assigneeId: z.number().int().nullable(),
  dueDate: z.string().nullable(),
  source: z.object({ type: z.enum(['thread', 'comment', 'message']), id: z.number().int() }),
  quote: z.string(),
}).meta({ id: 'FollowUpSuggestion' });

const suggestBody = z.object({
  threadId: z.number().int().positive().optional(),
  conversationId: z.number().int().positive().optional(),
  fromCommentId: z.number().int().positive().optional(),
  fromMessageId: z.number().int().positive().optional(),
}).refine((b) => (b.threadId === undefined) !== (b.conversationId === undefined), { message: 'Give threadId or conversationId, not both', path: ['threadId'] })
  .refine((b) => b.fromCommentId === undefined || b.threadId !== undefined, { message: 'fromCommentId goes with threadId', path: ['fromCommentId'] })
  .refine((b) => b.fromMessageId === undefined || b.conversationId !== undefined, { message: 'fromMessageId goes with conversationId', path: ['fromMessageId'] });

const suggest = defineRoute({
  operationId: 'suggestFollowUps',
  method: 'POST',
  path: '/follow-up-suggestions',
  summary: 'Have the model suggest follow-ups from a thread or a conversation, for you to review. Nothing is created',
  tags: ['butler'],
  stability: 'beta',
  mutating: false,
  scopes: ['threads:write'],
  body: suggestBody,
  responses: { 200: z.object({ object: z.literal('follow_up_suggestions'), suggestions: z.array(suggestionSchema) }) },
  problems: ['validation', 'not-found', 'forbidden', 'rate-limited', 'busy'],
  handler: async (ctx) => {
    const { db } = ctx.deps;
    const b = ctx.input.body;
    if (!modelSet(ctx.deps)) throw problem('not-found', { detail: 'No model is set up on this server to suggest follow-ups' });
    const auth = ctx.c.get('auth')!;
    if (!personal(auth)) throw problem('forbidden', { detail: "Suggestions work only for a signed-in person or that person's own access token" });
    const user = ctx.user!;
    let place: Place;
    let target: Target;
    if (b.threadId !== undefined) {
      const thread = requireThread(db, user.id, b.threadId);
      target = threadTarget(thread);
      ctx.authorize(target);
      // The bar for creating a follow-up by hand, and no guests: they can't spend the AI budget.
      requireRole(db, thread.workspace_id, user.id, 'USER');
      refuseArchived(db, thread.channel_id);
      if (b.fromCommentId !== undefined && !one(db, 'SELECT 1 FROM comments WHERE id = ? AND thread_id = ? AND deleted = 0 AND system_message IS NULL', b.fromCommentId, thread.id)) {
        throw notFound('Comment not found');
      }
      place = { kind: 'thread', thread, fromCommentId: b.fromCommentId };
    } else {
      requireScope(ctx.credential, 'messages:read');
      const conv = requireConversation(db, user.id, b.conversationId!);
      target = { type: 'conversation', id: conv.id, workspaceId: conv.workspace_id, conversationId: conv.id };
      ctx.authorize(target);
      requireRole(db, conv.workspace_id, user.id, 'USER');
      if (b.fromMessageId !== undefined && !one(db, 'SELECT 1 FROM conversation_messages WHERE id = ? AND conversation_id = ? AND deleted = 0 AND system_message IS NULL', b.fromMessageId, conv.id)) {
        throw notFound('Message not found');
      }
      place = { kind: 'conversation', conversationId: conv.id, workspaceId: conv.workspace_id, fromMessageId: b.fromMessageId };
    }
    const workspaceId = target.workspaceId!;
    requireAi(ctx.deps, workspaceId);
    const timezone = zoneOf(user.timezone || 'UTC');
    const out = await oneCall(ctx, workspaceId, 'The person asking for suggestions', (provider, context, nonce, signal) =>
      suggestFollowUps(provider, { db, place, askerId: user.id, timezone, context, nonce, signal }));
    // One audit row with the model and the count, never the text.
    ctx.deps.boundary.mutate({
      operation: syntheticOperation('suggestFollowUps'), credential: ctx.credential, user, target, delegation: null, requestId: ctx.requestId,
    }, () => noteAudit(ctx.requestId, { status: out.ok ? 'ok' : out.reason, detail: { kind: 'follow_up_suggestions', model: ctx.deps.config.butlerModel, count: out.ok ? out.value.length : 0 } }));
    if (!out.ok) {
      throw out.reason === 'failed' ? problem('busy', { detail: "Follow-ups couldn't be suggested just now; try again" })
        : summaryProblem(out.reason);
    }
    return { body: { object: 'follow_up_suggestions' as const, suggestions: out.value } };
  },
});

const butler: RouteEntry[] = [ask, execute, summarise, polish, suggest];
export default butler;
